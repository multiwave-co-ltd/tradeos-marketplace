// oidc.js — TradeOS OIDC identity provider client (G1).
//
// Node.js built-ins only. No npm dependencies. This module is a LEAF: it does
// not read process.env, does not import any other module in this package, and
// does not know about login-flow.js / token-store.js / key-providers.js (see
// impl-blueprint.md §1.2 — importing login-flow.js here would create a cycle).
//
// Scope: discovery (RFC 8414), PKCE (RFC 7636, S256), Device Authorization
// Grant polling (RFC 8628), and the Authorization Code + PKCE "browser flow"
// loopback listener. See docs/proposals/mcp-client-tradeos-oidc-auth-spec.md
// D-5 / D-6 / D-10 and .steering/2026-09-09_mcp-client-tradeos-oidc-auth/
// impl-blueprint.md §2.1 for the contract this file implements verbatim.
//
// 🔴 Security invariants (do not weaken without re-reading the spec):
//   - issuer MUST be an https:// URL, and the discovery document's `issuer`
//     field MUST match it byte-for-byte (RFC 8414 §3.3 / spec R-M1).
//   - The browser-flow loopback listener binds the LITERAL string '127.0.0.1'
//     — never 'localhost' / '[::1]' / '0.0.0.0' (Keycloak's registered
//     redirect_uri only matches the literal IPv4 loopback address).
//   - Exactly one request — "/callback" with a `state` that matches the
//     one issued for this flow — may consume the listener's one-shot. Every
//     other request (wrong path, wrong/missing state, a browser's incidental
//     /favicon.ico) gets a 404 and the listener keeps waiting.
//   - The HTML pages served by the loopback listener are fixed strings. They
//     never interpolate any part of the request (query string, path, etc.).
//   - Nothing derived from the token endpoint response (access_token,
//     id_token, raw response body) or from any Authorization header is ever
//     placed into a thrown error's message/fields or written to stderr by
//     this module.
//   - Browser launch uses child_process.spawn with an argv array — never a
//     shell string — so a URL containing shell metacharacters cannot inject
//     a second command.

import { randomBytes, createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpServer } from 'node:http';
import { spawn as nodeSpawn } from 'node:child_process';

// --- Fixed contract values (spec §1.3) --------------------------------------

const CLIENT_ID = 'tradeos-mcp';
const SCOPE = 'openid email';
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_BROWSER_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes (spec D-6)
const CALLBACK_POLL_MS = 250;

// 🔴 X-H9 / spec D-5: an IdP response's `error` field is attacker-influenceable
// body content — it rides all the way to `structuredContent.code` in the
// tool response via login-flow.js's mapOidcError(). Only ever attach it to a
// thrown error's `.code` when it is one of the OAuth-standard values defined
// by RFC 6749 §5.2 (token endpoint) or RFC 8628 §3.5 (device flow) / RFC 6749
// §4.1.2.1 (authorization endpoint, for the browser-flow redirect). Anything
// else — a typo, a WAF/error page, `"api_key=SECRET"` — is normalized to
// 'unknown_error' before it ever leaves this module.
export const KNOWN_OIDC_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'authorization_pending',
  'slow_down',
  'access_denied',
  'expired_token',
]);

function knownOidcCode(raw) {
  return typeof raw === 'string' && KNOWN_OIDC_ERROR_CODES.has(raw) ? raw : 'unknown_error';
}

// Fixed, non-interpolated HTML served by the browser-flow loopback listener.
// 🔴 Never insert request-derived data (query string, headers, path) into
// these strings — see R-H6 in the spec.
const CALLBACK_HTML = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>TradeOS ログイン</title></head>
<body><p>ログイン処理を受け付けました。このタブを閉じて、元のアプリケーションに戻ってください。</p></body></html>
`;
const NOT_FOUND_HTML = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>Not Found</title></head>
<body><p>Not Found</p></body></html>
`;

// --- small helpers -----------------------------------------------------------

function oidcError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function base64url(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(bufOrStr);
  return buf.toString('base64url');
}

function genCodeVerifier() {
  // RFC 7636 §4.1: 43-128 chars from the unreserved set. 32 random bytes
  // base64url-encode to exactly 43 chars (no padding), well inside bounds.
  return base64url(randomBytes(32));
}

function codeChallengeS256(verifier) {
  return base64url(createHash('sha256').update(verifier).digest());
}

function decodeJwtPayload(idToken) {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function extractTokenResult(json) {
  const claims = decodeJwtPayload(json && json.id_token) || {};
  return {
    access_token: json && json.access_token,
    expires_in: json && json.expires_in,
    sub: claims.sub,
    email: claims.email,
    email_verified: claims.email_verified,
  };
}

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// --- module factory -----------------------------------------------------------

/**
 * @param {object} opts
 * @param {string} opts.issuer               https:// OIDC issuer URL (R-M1)
 * @param {boolean} opts.rejectUnauthorized  TLS verification (index.js decides
 *                                            this from TRADEOS_OIDC_ALLOW_SELF_SIGNED)
 * @param {string} opts.userAgent            UA string for every HTTP request this
 *                                            client makes (spec D-13)
 * @param {function} [opts.spawnImpl]        Injectable child_process.spawn — defaults
 *                                            to the real one. Test-only affordance;
 *                                            production callers never pass this.
 */
export function createOidcClient({ issuer, rejectUnauthorized = true, userAgent, spawnImpl = nodeSpawn } = {}) {
  let discoveryPromise = null;

  // --- generic HTTP JSON request (protocol chosen from the target URL) -------
  function httpJson(urlStr, { method = 'GET', body, headers = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(urlStr);
      } catch {
        reject(oidcError('TRANSPORT', 'invalid endpoint URL'));
        return;
      }
      const isHttps = u.protocol === 'https:';
      const doRequest = isHttps ? httpsRequest : httpRequest;
      const reqHeaders = { Accept: 'application/json', ...headers };
      if (userAgent) reqHeaders['User-Agent'] = userAgent;
      if (body != null) reqHeaders['Content-Length'] = Buffer.byteLength(body);

      const req = doRequest(
        {
          hostname: u.hostname,
          port: u.port || (isHttps ? 443 : 80),
          path: u.pathname + u.search,
          method,
          headers: reqHeaders,
          rejectUnauthorized,
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            let json = null;
            try { json = raw ? JSON.parse(raw) : null; } catch { /* leave null; caller treats as transport-ish */ }
            resolve({ status: res.statusCode, json });
          });
          res.on('error', () => resolve({ status: res.statusCode, json: null }));
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(oidcError('TRANSPORT', 'request timed out')));
      req.on('error', (err) => reject(err && err.code === 'TRANSPORT' ? err : oidcError('TRANSPORT', 'network error contacting identity provider')));
      if (body != null) req.write(body);
      req.end();
    });
  }

  function postForm(urlStr, bodyStr) {
    return httpJson(urlStr, {
      method: 'POST',
      body: bodyStr,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  }

  // --- discovery ---------------------------------------------------------------

  async function discover() {
    if (typeof issuer !== 'string' || !issuer.startsWith('https://')) {
      throw oidcError('ISSUER_MISMATCH', 'OIDC issuer must be an https:// URL');
    }
    const wellKnownUrl = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const res = await httpJson(wellKnownUrl, { method: 'GET' });
    if (res.status < 200 || res.status >= 300 || !res.json) {
      throw oidcError('TRANSPORT', `discovery request failed (HTTP ${res.status})`);
    }
    if (res.json.issuer !== issuer) {
      throw oidcError('ISSUER_MISMATCH', 'discovery document issuer does not match the configured issuer');
    }
    return {
      issuer: res.json.issuer,
      authorization_endpoint: res.json.authorization_endpoint,
      token_endpoint: res.json.token_endpoint,
      device_authorization_endpoint: res.json.device_authorization_endpoint,
    };
  }

  function ensureDiscovery() {
    if (!discoveryPromise) {
      discoveryPromise = discover().catch((err) => {
        discoveryPromise = null; // allow retry on the next call
        throw err;
      });
    }
    return discoveryPromise;
  }

  // --- device flow (RFC 8628) ---------------------------------------------------

  async function startDevice() {
    const d = await ensureDiscovery();
    if (!d.device_authorization_endpoint) {
      throw oidcError('TRANSPORT', 'issuer does not advertise a device_authorization_endpoint');
    }
    // Keycloak 26 enforces the client's PKCE attribute on the device
    // authorization endpoint too, so send an S256 challenge (RFC 7636) and hand
    // the verifier back for pollDevice(). The verifier is a secret: never log it.
    const code_verifier = genCodeVerifier();
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      scope: SCOPE,
      code_challenge: codeChallengeS256(code_verifier),
      code_challenge_method: 'S256',
    }).toString();
    const res = await postForm(d.device_authorization_endpoint, body);
    if (res.status < 200 || res.status >= 300 || !res.json) {
      const code = res.json && res.json.error;
      throw oidcError(code ? 'OIDC_ERROR' : 'TRANSPORT', 'device authorization request failed', code ? { code: knownOidcCode(code) } : undefined);
    }
    const issuerHost = new URL(d.issuer).host;
    const sameHost = (raw) => {
      if (!raw) return undefined;
      try { return new URL(raw).host === issuerHost ? raw : undefined; } catch { return undefined; }
    };
    return {
      device_code: res.json.device_code,
      user_code: res.json.user_code,
      // R-M1: never surface a verification_uri whose host does not match
      // the (already-verified) issuer host.
      verification_uri: sameHost(res.json.verification_uri),
      verification_uri_complete: sameHost(res.json.verification_uri_complete),
      expires_in: res.json.expires_in,
      interval: res.json.interval,
      code_verifier,
    };
  }

  async function pollDevice({
    device_code, code_verifier, interval, expires_in, shouldContinue, sleep = defaultSleep, now = Date.now,
  } = {}) {
    const d = await ensureDiscovery();
    let currentInterval = Number(interval) > 0 ? Number(interval) : 5;
    // 🔴 RFC 8628 §3.5: the device_code has its OWN absolute lifetime
    // (expires_in, seconds, from the device authorization response) that is
    // independent of `authorization_pending`/`slow_down` looping forever if
    // the IdP were ever to stop returning `expired_token` on time. Tracking it
    // client-side is a defense-in-depth deadline, not a replacement for the
    // server's own `expired_token` response.
    const deadline = Number(expires_in) > 0 ? now() + Number(expires_in) * 1000 : null;
    for (;;) {
      if (shouldContinue && !shouldContinue()) throw oidcError('ABORTED', 'login was aborted');
      if (deadline != null && now() >= deadline) throw oidcError('EXPIRED_TOKEN', 'device code expired');
      await sleep(currentInterval * 1000);
      if (shouldContinue && !shouldContinue()) throw oidcError('ABORTED', 'login was aborted');
      if (deadline != null && now() >= deadline) throw oidcError('EXPIRED_TOKEN', 'device code expired');

      const params = {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code,
        client_id: CLIENT_ID,
      };
      if (code_verifier) params.code_verifier = code_verifier;
      const body = new URLSearchParams(params).toString();
      const res = await postForm(d.token_endpoint, body);

      if (res.status >= 200 && res.status < 300 && res.json) {
        return extractTokenResult(res.json);
      }
      const code = res.json && res.json.error;
      if (code === 'authorization_pending') continue;
      if (code === 'slow_down') { currentInterval += 5; continue; }
      if (code === 'expired_token') throw oidcError('EXPIRED_TOKEN', 'device code expired');
      if (code === 'access_denied') throw oidcError('ACCESS_DENIED', 'user denied the login request');
      throw oidcError('OIDC_ERROR', 'device token polling failed', code ? { code: knownOidcCode(code) } : undefined);
    }
  }

  // --- browser flow (Authorization Code + PKCE S256, loopback) -----------------

  async function startBrowser() {
    const d = await ensureDiscovery();
    if (!d.authorization_endpoint || !d.token_endpoint) {
      throw oidcError('TRANSPORT', 'issuer does not advertise authorization_endpoint/token_endpoint');
    }
    const verifier = genCodeVerifier();
    const challenge = codeChallengeS256(verifier);
    const state = base64url(randomBytes(16));

    let consumed = false;
    let settleCallback; // (err|null, code|null) => void
    const callbackPromise = new Promise((resolve, reject) => {
      settleCallback = (err, code) => (err ? reject(err) : resolve(code));
    });

    const server = createHttpServer((req, res) => {
      let u;
      try {
        u = new URL(req.url, 'http://127.0.0.1');
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(NOT_FOUND_HTML);
        return;
      }

      // 🔴 One-shot: only "/callback" with the matching, not-yet-consumed
      // state may proceed. Everything else — wrong path, wrong/missing
      // state, a second hit after consumption — is a 404 and the listener
      // keeps waiting (A-25 / R-H6).
      const qState = u.searchParams.get('state');
      if (u.pathname !== '/callback' || consumed || qState !== state) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(NOT_FOUND_HTML);
        return;
      }

      consumed = true;
      const code = u.searchParams.get('code');
      const authError = u.searchParams.get('error');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(CALLBACK_HTML);

      if (authError) {
        // 🔴 X-H9 (defense in depth beyond the ledger's cited 217/266/388):
        // `authError` is the redirect's `error` query param — RFC 6749
        // §4.1.2.1 territory, not §5.2/RFC 8628, but the same "attacker/
        // misconfig-influenced body text must not reach err.code verbatim"
        // rule applies (it rides the same path to structuredContent.code).
        settleCallback(authError === 'access_denied'
          ? oidcError('ACCESS_DENIED', 'user denied the login request')
          : oidcError('OIDC_ERROR', 'authorization failed', { code: knownOidcCode(authError) }));
      } else if (!code) {
        settleCallback(oidcError('OIDC_ERROR', 'authorization response missing code'));
      } else {
        settleCallback(null, code);
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', (e) => reject(oidcError('LISTEN_FAILED', e.message || 'failed to bind loopback listener')));
      // 🔴 Literal '127.0.0.1' — never 'localhost' / '::1' / unspecified.
      server.listen(0, '127.0.0.1', () => resolve());
    });

    const port = server.address().port;
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    const authUrl = new URL(d.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', CLIENT_ID);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', SCOPE);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('prompt', 'login');

    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      try { server.close(); } catch { /* already closed */ }
    }

    async function waitForToken({ timeoutMs = DEFAULT_BROWSER_TIMEOUT_MS, shouldContinue } = {}) {
      const code = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, arg) => {
          if (settled) return;
          settled = true;
          clearTimeout(hardTimer);
          if (pollTimer) clearInterval(pollTimer);
          fn(arg);
        };
        const hardTimer = setTimeout(
          () => finish(reject, oidcError('TRANSPORT', 'browser login timed out waiting for the callback')),
          timeoutMs,
        );
        let pollTimer = null;
        if (shouldContinue) {
          pollTimer = setInterval(() => {
            if (!shouldContinue()) finish(reject, oidcError('ABORTED', 'login was aborted'));
          }, CALLBACK_POLL_MS);
        }
        callbackPromise.then((c) => finish(resolve, c), (err) => finish(reject, err));
      });

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: CLIENT_ID,
        code_verifier: verifier,
      }).toString();
      const res = await postForm(d.token_endpoint, body);
      if (res.status < 200 || res.status >= 300 || !res.json) {
        const errCode = res.json && res.json.error;
        throw oidcError(errCode ? 'OIDC_ERROR' : 'TRANSPORT', 'token exchange failed', errCode ? { code: knownOidcCode(errCode) } : undefined);
      }
      // 🔴 W3: token exchange succeeded — always release the loopback listener
      // here too (the caller's fallback path already closes it on failure/timeout;
      // this was the only path that left it listening forever on success).
      close();
      return extractTokenResult(res.json);
    }

    return { authUrl: authUrl.toString(), state, port, waitForToken, close };
  }

  // --- browser launch (no shell) ------------------------------------------------

  function launchBrowser(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    let cmd;
    let args;
    if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (process.platform === 'win32') {
      cmd = 'rundll32';
      args = ['url.dll,FileProtocolHandler', url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    try {
      const child = spawnImpl(cmd, args, { stdio: 'ignore', detached: true, shell: false, windowsHide: true });
      if (child && typeof child.on === 'function') child.on('error', () => { /* best-effort; caller falls back to device flow */ });
      if (child && typeof child.unref === 'function') child.unref();
      return true;
    } catch {
      return false;
    }
  }

  return { discover, startDevice, pollDevice, startBrowser, launchBrowser };
}
