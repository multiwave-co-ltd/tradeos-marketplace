// key-providers.js — legacy and OIDC key providers + the single place where
// MCP-401 policy is decided (D-7 compare-and-clear for OIDC, plain
// clear-then-reissue for legacy).
//
// See .steering/2026-09-09_mcp-client-tradeos-oidc-auth/impl-blueprint.md §2.8
// / §3.1 for the export face and file contract, and
// docs/proposals/mcp-client-tradeos-oidc-auth-spec.md §4.4 for the
// legacy/OIDC symmetry table. Do not change the export names.
//
// 🔴 Never write an api_key / access_token into an Error message, stderr, or
// anything JSON.stringify-able.
//
// env: none — this module never reads process.env (D-10 / A-64 / W-A28).
// It never imports login-flow.js (that would be a circular dependency —
// blueprint §1.2 / W-A57): the login entry point is login-flow.js's enter(),
// not a provider method.

import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  chmodSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  renameSync,
} from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

class KeyProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'KeyProviderError';
    this.code = code;
  }
}

// --- shared file helpers ----------------------------------------------------

function readTrimmed(path) {
  try {
    const s = readFileSync(path, 'utf8').trim();
    return s || null;
  } catch {
    return null;
  }
}

function ensureParentDir(path) {
  // 🔴 See token-store.js ensureDir() — no chmod-back-to-0700 here either;
  // mkdirSync's `mode` only ever applies when it actually creates the
  // directory, never resetting an existing (possibly deliberately
  // restricted) one.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
}

// tmp + rename inside the same directory as `path`; throws on any failure
// (callers that need this to be fatal rely on that — A-52).
function writeAtomic(path, content) {
  ensureParentDir(path);
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best-effort
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // best-effort cleanup only
    }
    throw err;
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort
  }
}

// Best-effort write that never throws (legacy behaviour, unchanged — §2.8
// writeCached(): "legacy = 現行どおり（best-effort）").
function writeBestEffort(path, content, label) {
  try {
    ensureParentDir(path);
    writeFileSync(path, content, { mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      // best-effort
    }
  } catch (err) {
    process.stderr.write(`[tradeos-mcp-client] warning: failed to cache ${label} key locally: ${err.message}\n`);
  }
}

// clear({expect?}) shared by both providers and the standalone
// clearOidcCache() export — never throws, always returns the 3-value shape
// (§2.8: "🔴 throw しない（W47 / W-A32）").
function clearWithCas(path, expect) {
  if (expect !== undefined) {
    let current;
    try {
      current = readFileSync(path, 'utf8').trim();
    } catch (err) {
      // Missing / unreadable: nothing of ours is there to clear — treat as
      // already-satisfied rather than risk touching data we cannot verify.
      // 🔴 `skipped` distinguishes "we removed it" from "we deliberately did
      // not touch it" (G5 reconciliation): logout ⑮ and the D-7 compare-and-
      // clear both need to tell those apart, and a bare {ok:true} cannot.
      if (err.code === 'ENOENT') return { ok: true };
      return { ok: true, skipped: true };
    }
    if (current !== String(expect).trim()) {
      // 🔴 CAS mismatch: someone else's (newer) data is on disk. Do NOT
      // unlink it (K-2 / W87) — treat as a satisfied no-op, not a failure,
      // but mark it `skipped` so the caller knows the file is still there.
      return { ok: true, skipped: true };
    }
  }

  try {
    unlinkSync(path);
    return { ok: true };
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true };
    // fall through to one retry below
  }

  try {
    unlinkSync(path);
    return { ok: true };
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true };
    // fall through to blanking the file
  }

  try {
    writeAtomic(path, '');
    return { ok: false, blanked: true };
  } catch (error) {
    return { ok: false, blanked: false, error };
  }
}

export function clearOidcCache({ cacheFile, expect } = {}) {
  return clearWithCas(cacheFile, expect);
}

// --- default HTTP transport (legacy issue() only; injectable for tests) ----

function defaultRequest({ url, method, headers, body, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = u.protocol === 'https:';
    const doRequest = isHttps ? httpsRequest : httpRequest;
    const req = doRequest(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
        // 🔴 secure default. A caller (index.js, which is the only module
        // allowed to read env) that needs to allow self-signed certs must
        // inject its own `request` function with rejectUnauthorized already
        // baked in — this module never reads TRADEOS_ALLOW_SELF_SIGNED.
        rejectUnauthorized: true,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => {
          raw += c;
        });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: raw }));
        res.on('error', (e) => reject(e));
      },
    );
    req.setTimeout(timeoutMs);
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', (err) => reject(err));
    if (body != null) req.write(body);
    req.end();
  });
}

// --- legacy provider ---------------------------------------------------------

export function createLegacyProvider({
  id,
  up,
  keyUrl,
  keyBody,
  credentialsPresent,
  cacheFile,
  rtGate,
  request = defaultRequest,
}) {
  let issuingPromise = null;

  function readCached() {
    return readTrimmed(cacheFile);
  }

  function writeCached(key) {
    writeBestEffort(cacheFile, key, id);
  }

  function clear({ expect } = {}) {
    return clearWithCas(cacheFile, expect);
  }

  function applyKey(key) {
    up.apiKey = key;
  }

  function resetKey() {
    up.apiKey = null;
    up.initialized = false;
    up.sessionId = null;
  }

  function hasKey() {
    return up.apiKey != null;
  }

  function keymetaExists() {
    return false;
  }

  function readKeymeta() {
    return null;
  }

  function pendingGate() {
    return null;
  }

  function setPendingGate() {
    // Unreachable in practice — legacy has no identity-mismatch detector.
    throw new KeyProviderError('UNSUPPORTED', 'setPendingGate is not supported by the legacy provider');
  }

  function clearPendingGate() {
    return { ok: true }; // no-op
  }

  async function issue() {
    if (up.apiKey) return up.apiKey;
    if (!credentialsPresent) {
      throw new KeyProviderError('AUTH_REQUIRED', `no legacy credentials configured for ${id}`);
    }
    if (rtGate && !rtGate.shouldAttemptIssue(up)) {
      throw new KeyProviderError(
        up.keyIssue?.kind || 'KEY_AUTH',
        `${id} key issuance suppressed (recent authoritative failure)`,
      );
    }
    if (issuingPromise) return issuingPromise;

    issuingPromise = (async () => {
      const body = JSON.stringify(keyBody());
      let res;
      try {
        res = await request({
          url: keyUrl,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Accept: 'application/json',
          },
          body,
        });
      } catch (err) {
        rtGate?.noteFailure(up, 'TRANSPORT');
        throw new KeyProviderError('TRANSPORT', `${id} key issuance transport error: ${err.message}`);
      }

      if (res.statusCode !== 200) {
        const kind = res.statusCode === 403 ? 'KEY_BAD_TIER' : 'KEY_AUTH';
        rtGate?.noteFailure(up, kind);
        throw new KeyProviderError(kind, `${id} key issuance failed (HTTP ${res.statusCode})`);
      }

      let parsed;
      try {
        parsed = JSON.parse(res.body);
      } catch (err) {
        rtGate?.noteFailure(up, 'KEY_AUTH');
        throw new KeyProviderError('KEY_AUTH', `${id} key issuance response was not valid JSON: ${err.message}`);
      }
      if (!parsed.api_key) {
        rtGate?.noteFailure(up, 'KEY_AUTH');
        throw new KeyProviderError('KEY_AUTH', `${id} key issuance response missing api_key`);
      }

      writeCached(parsed.api_key);
      applyKey(parsed.api_key);
      rtGate?.noteSuccess(up);
      return parsed.api_key;
    })().finally(() => {
      issuingPromise = null;
    });

    return issuingPromise;
  }

  function on401() {
    // D-1 (ii) / R-W91: legacy-cache (no credentials) never deletes — only
    // an explicit user re-auth can replace it.
    if (!credentialsPresent) return 'keep';
    return 'retry';
  }

  return {
    readCached,
    writeCached,
    clear,
    issue,
    applyKey,
    resetKey,
    hasKey,
    keymetaExists,
    readKeymeta,
    pendingGate,
    setPendingGate,
    clearPendingGate,
    on401,
  };
}

// --- OIDC provider -----------------------------------------------------------

// 🔴 X-H10 / spec D-7 "発行直後の猶予": the McpAuthFilter cache / engine tx
// that has to see a just-minted key can lag behind the moment login-flow.js
// writes it to disk. The eager `ensureUpstreamInit(bd)` that fires right
// after a successful login/rotate (login-flow.js's fireReadyEffects()) can
// hit that gap and get a 401 for a key that is perfectly valid — this is the
// upper bound on how long that lag is allowed to persist before a 401 is
// trusted at face value.
const ON401_GRACE_MS = 60_000;

export function createOidcProvider({ id, up, cacheFile, keymetaFile, gateFile, now = Date.now }) {
  function readCached() {
    return readTrimmed(cacheFile);
  }

  function writeCached(key) {
    // 🔴 A-52: unlike legacy, failure here is fatal — the caller (login-flow)
    // must catch and unwind (resetKey() + ④').
    writeAtomic(cacheFile, key);
  }

  function clear({ expect } = {}) {
    return clearWithCas(cacheFile, expect);
  }

  function applyKey(key) {
    up.apiKey = key;
  }

  function resetKey() {
    up.apiKey = null;
    up.initialized = false;
    up.sessionId = null;
  }

  function hasKey() {
    return up.apiKey != null;
  }

  function keymetaExists() {
    try {
      readFileSync(keymetaFile);
      return true;
    } catch {
      return false;
    }
  }

  function readKeymeta() {
    try {
      const raw = readFileSync(keymetaFile, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function pendingGate() {
    let raw;
    try {
      raw = readFileSync(gateFile, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      return { reason: 'unreadable' };
    }
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : { reason: 'unreadable' };
    } catch {
      return { reason: 'unreadable' }; // fail-safe (P-67 territory)
    }
  }

  function setPendingGate({ reason, expected, seen } = {}) {
    // 🔴 P-67: atomic write, failure is thrown (caller treats as fatal ->
    // gate_persist_failed).
    const payload = JSON.stringify({
      at: new Date().toISOString(),
      reason,
      expected: expected ?? null,
      seen: seen ?? null,
    });
    try {
      writeAtomic(gateFile, payload);
    } catch (err) {
      throw new KeyProviderError('GATE_PERSIST_FAILED', `cannot persist pending gate: ${err.message}`);
    }
  }

  function clearPendingGate() {
    try {
      unlinkSync(gateFile);
      return { ok: true };
    } catch (err) {
      if (err.code === 'ENOENT') return { ok: true };
      return { ok: false, error: err };
    }
  }

  async function issue() {
    // D-7: OIDC never issues non-interactively — the browser/device flow
    // lives in login-flow.js, reached only through enter().
    throw new KeyProviderError('AUTH_REQUIRED', `${id} requires an interactive TradeOS login`);
  }

  // D-7 compare-and-clear. 🔴 This is the single policy decision point for a
  // 401 (A-101 / A-104 / P-43) — the caller (index.js `sendTo`) only executes
  // the verdict, and for 'clear' it must gate on `up.apiKey === sentKey`
  // before calling clear({expect: sentKey}) + resetKey() itself (§2.8).
  function on401({ sentKey }) {
    const onDisk = readCached(); // already trimmed
    if (onDisk && onDisk !== sentKey) {
      // Someone else (another process) already rotated to a newer key.
      applyKey(onDisk); // 🔴 sessionId / initialized untouched (A-103 / W88)
      return 'retry';
    }
    // 🔴 X-H10: onDisk === sentKey (the 401 is for the key we are CURRENTLY
    // applying — there is nothing newer on disk to retry with) AND that key
    // was issued within the last ON401_GRACE_MS: this is very likely the
    // eager post-login init racing the server's own cache/tx, not a real
    // failure. `clear` here would orphan a freshly-minted key — the response
    // would say `done` while the client is actually back to NEEDS_LOGIN.
    if (onDisk && onDisk === sentKey) {
      const km = readKeymeta();
      const issuedAt = km && typeof km.issued_at === 'number' ? km.issued_at : null;
      if (issuedAt != null && now() - issuedAt < ON401_GRACE_MS) {
        return 'keep';
      }
    }
    // onDisk empty, or equal to the (now-stale) key we sent past the grace
    // window: nothing to retry with — surface NEEDS_LOGIN. 🔴 P-41: the
    // empty-disk case must still return 'clear', not silently keep resending
    // a dead key.
    return 'clear';
  }

  return {
    readCached,
    writeCached,
    clear,
    issue,
    applyKey,
    resetKey,
    hasKey,
    keymetaExists,
    readKeymeta,
    pendingGate,
    setPendingGate,
    clearPendingGate,
    on401,
  };
}
