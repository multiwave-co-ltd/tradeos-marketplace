// test/oidc.test.mjs — node --test coverage for oidc.js (G1 / S-1, blueprint §7.1 O-1..O-12).
//
// No network egress: every IdP interaction here is served by a local mock
// server bound to 127.0.0.1. Discovery requires https (R-M1), so a throwaway
// self-signed certificate is generated once (via the system `openssl` binary
// — not an npm dependency, only a local test fixture) and reused across
// tests; the client is created with rejectUnauthorized:false to accept it,
// mirroring how a developer would run against a local Keycloak with
// TRADEOS_OIDC_ALLOW_SELF_SIGNED=true.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpsServer } from 'node:https';
import { request as httpRequest } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { createOidcClient } from '../oidc.js';

let TLS_KEY;
let TLS_CERT;
let TMP_DIR;

before(() => {
  TMP_DIR = mkdtempSync(join(tmpdir(), 'oidc-test-'));
  const keyPath = join(TMP_DIR, 'key.pem');
  const certPath = join(TMP_DIR, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'pipe' });
  TLS_KEY = readFileSync(keyPath);
  TLS_CERT = readFileSync(certPath);
});

after(() => {
  try { rmSync(TMP_DIR, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});

// --- mock IdP helpers --------------------------------------------------------

function startMockIdp(handler) {
  return new Promise((resolve, reject) => {
    const server = createHttpsServer({ key: TLS_KEY, cert: TLS_CERT }, handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        port,
        issuer: `https://127.0.0.1:${port}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => resolve(raw));
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function newClient(issuer, extra = {}) {
  return createOidcClient({ issuer, rejectUnauthorized: false, userAgent: 'oidc-test/1.0', ...extra });
}

// A single-server-per-test router covering the three IdP endpoints most tests
// need: discovery / device / token. `overrides` lets a test customize what
// each route returns; defaults are a happy-path IdP.
async function startRouterIdp({ discoveryIssuer, onDevice, onToken } = {}) {
  const state = { deviceCalls: 0, tokenCalls: 0 };
  const { server, port, issuer, close } = await startMockIdp(async (req, res) => {
    const u = new URL(req.url, 'https://127.0.0.1');
    if (u.pathname === '/.well-known/openid-configuration') {
      sendJson(res, 200, {
        issuer: discoveryIssuer !== undefined ? discoveryIssuer : issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        device_authorization_endpoint: `${issuer}/device`,
      });
      return;
    }
    if (u.pathname === '/device') {
      state.deviceCalls += 1;
      const body = await readBody(req);
      if (onDevice) { onDevice(res, { body, count: state.deviceCalls, issuer }); return; }
      sendJson(res, 200, {
        device_code: 'DC-1', user_code: 'ABCD-EFGH',
        verification_uri: `${issuer}/device/verify`,
        expires_in: 600, interval: 1,
      });
      return;
    }
    if (u.pathname === '/token') {
      state.tokenCalls += 1;
      const body = await readBody(req);
      if (onToken) { onToken(res, { body, count: state.tokenCalls, issuer }); return; }
      sendJson(res, 200, fakeTokenResponse());
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  return { server, port, issuer, close, state };
}

function fakeTokenResponse(claims = { sub: 'user-1', email: 'a@example.com', email_verified: true }) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return { access_token: 'AT-1', expires_in: 300, id_token: `${header}.${payload}.` };
}

function httpGet(urlStr) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(urlStr, { method: 'GET' }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: raw }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ------------------------------------------------------------------ O-1 ----

test('O-1: PKCE — code_challenge = BASE64URL(SHA256(verifier)), verifier 43-128 chars', async () => {
  let capturedVerifier = null;
  const idp = await startRouterIdp({
    onToken: (res, { body }) => {
      const params = new URLSearchParams(body);
      capturedVerifier = params.get('code_verifier');
      sendJson(res, 200, fakeTokenResponse());
    },
  });
  try {
    const client = newClient(idp.issuer);
    const browser = await client.startBrowser();
    const authUrl = new URL(browser.authUrl);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    const challenge = authUrl.searchParams.get('code_challenge');
    assert.ok(challenge, 'code_challenge must be present in authUrl');

    const waitPromise = browser.waitForToken({ timeoutMs: 5000 });
    const cb = await httpGet(`http://127.0.0.1:${browser.port}/callback?state=${encodeURIComponent(browser.state)}&code=abc123`);
    assert.equal(cb.status, 200);
    const result = await waitPromise;
    assert.equal(result.access_token, 'AT-1');

    assert.ok(capturedVerifier, 'token endpoint must have received code_verifier');
    assert.ok(capturedVerifier.length >= 43 && capturedVerifier.length <= 128, `verifier length ${capturedVerifier.length} out of RFC 7636 bounds`);
    const expected = createHash('sha256').update(capturedVerifier).digest('base64url');
    assert.equal(challenge, expected);
    browser.close();
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-2 ----

test('O-2: discovery issuer mismatch aborts with ISSUER_MISMATCH', async () => {
  const idp = await startRouterIdp({ discoveryIssuer: 'https://not-the-configured-issuer.example' });
  try {
    const client = newClient(idp.issuer);
    await assert.rejects(client.discover(), (err) => {
      assert.equal(err.code, 'ISSUER_MISMATCH');
      return true;
    });
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-3 ----

test('O-3: non-https issuer aborts before any request', async () => {
  const client = newClient('http://insecure.example/realms/tradeos');
  await assert.rejects(client.discover(), (err) => {
    assert.equal(err.code, 'ISSUER_MISMATCH');
    return true;
  });
});

// ------------------------------------------------------------------ O-4 ----

test('O-4: device polling slow_down adds +5s to the poll interval', async () => {
  const idp = await startRouterIdp({
    onToken: (res, { count }) => {
      if (count === 1) { sendJson(res, 400, { error: 'slow_down' }); return; }
      sendJson(res, 200, fakeTokenResponse());
    },
  });
  try {
    const client = newClient(idp.issuer);
    const observed = [];
    const fakeSleep = (ms) => { observed.push(ms); return Promise.resolve(); };
    const result = await client.pollDevice({ device_code: 'DC-1', interval: 1, sleep: fakeSleep });
    assert.equal(result.access_token, 'AT-1');
    assert.equal(observed[0], 1000, 'first wait should honor the starting interval');
    assert.equal(observed[1], 6000, 'wait after slow_down should be interval+5s');
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-5 ----

test('O-5: authorization_pending keeps polling at the same interval', async () => {
  const idp = await startRouterIdp({
    onToken: (res, { count }) => {
      if (count === 1) { sendJson(res, 400, { error: 'authorization_pending' }); return; }
      sendJson(res, 200, fakeTokenResponse());
    },
  });
  try {
    const client = newClient(idp.issuer);
    const observed = [];
    const fakeSleep = (ms) => { observed.push(ms); return Promise.resolve(); };
    const result = await client.pollDevice({ device_code: 'DC-1', interval: 2, sleep: fakeSleep });
    assert.equal(result.access_token, 'AT-1');
    assert.equal(observed[0], 2000);
    assert.equal(observed[1], 2000, 'authorization_pending must not change the interval');
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-6 ----

test('O-6: verification_uri with a host that does not match the issuer is not shown', async () => {
  const idp = await startRouterIdp({
    onDevice: (res, { issuer }) => {
      sendJson(res, 200, {
        device_code: 'DC-1', user_code: 'ABCD-EFGH',
        verification_uri: 'https://evil.example/device/verify',
        verification_uri_complete: `${issuer}/device/verify?user_code=ABCD-EFGH`,
        expires_in: 600, interval: 1,
      });
    },
  });
  try {
    const client = newClient(idp.issuer);
    const started = await client.startDevice();
    assert.equal(started.verification_uri, undefined, 'off-issuer-host verification_uri must be suppressed');
    assert.ok(started.verification_uri_complete, 'same-host verification_uri_complete should still be returned');
  } finally {
    await idp.close();
  }
});

// ---------------------------------------------------------------- O-6b ----

test('O-6b: device flow sends PKCE S256 challenge and polls with the matching verifier (Keycloak 26 enforces PKCE on the device endpoint)', async () => {
  let deviceBody = null;
  let tokenBody = null;
  const idp = await startRouterIdp({
    onDevice: (res, { body, issuer }) => {
      deviceBody = new URLSearchParams(body);
      sendJson(res, 200, { device_code: 'DC-1', user_code: 'ABCD-EFGH', verification_uri: `${issuer}/device/verify`, expires_in: 600, interval: 1 });
    },
    onToken: (res, { body }) => { tokenBody = new URLSearchParams(body); sendJson(res, 200, fakeTokenResponse()); },
  });
  try {
    const client = newClient(idp.issuer);
    const started = await client.startDevice();
    assert.equal(deviceBody.get('code_challenge_method'), 'S256');
    assert.ok(deviceBody.get('code_challenge'));
    assert.ok(started.code_verifier, 'verifier must be returned to the caller');
    await client.pollDevice({ device_code: started.device_code, code_verifier: started.code_verifier, interval: 1, sleep: () => Promise.resolve() });
    assert.equal(tokenBody.get('code_verifier'), started.code_verifier);
    assert.equal(deviceBody.get('code_challenge'), createHash('sha256').update(tokenBody.get('code_verifier')).digest('base64url'));
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-7 ----

test('O-7: browser-flow listener binds literal 127.0.0.1, not the IPv6 loopback', async () => {
  const idp = await startRouterIdp();
  try {
    const client = newClient(idp.issuer);
    const browser = await client.startBrowser();
    try {
      assert.match(browser.authUrl, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A/);

      const ok = await httpGet(`http://127.0.0.1:${browser.port}/callback?state=wrong`);
      assert.equal(ok.status, 404); // reachable — listener is up on 127.0.0.1

      await assert.rejects(
        httpGet(`http://[::1]:${browser.port}/callback?state=wrong`),
        /ECONNREFUSED/,
        'listener must not be reachable via the IPv6 loopback',
      );
    } finally {
      browser.close();
    }
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-8 ----

test('O-8: state mismatch on /callback returns 404 and does not consume the one-shot', async () => {
  const idp = await startRouterIdp();
  try {
    const client = newClient(idp.issuer);
    const browser = await client.startBrowser();
    try {
      const waitPromise = browser.waitForToken({ timeoutMs: 5000 });

      const mismatched = await httpGet(`http://127.0.0.1:${browser.port}/callback?state=not-the-real-state&code=xyz`);
      assert.equal(mismatched.status, 404);

      const correct = await httpGet(`http://127.0.0.1:${browser.port}/callback?state=${encodeURIComponent(browser.state)}&code=xyz`);
      assert.equal(correct.status, 200);

      const result = await waitPromise;
      assert.equal(result.access_token, 'AT-1');
    } finally {
      browser.close();
    }
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-9 ----

test('O-9: /favicon.ico returns 404 and does not consume the one-shot', async () => {
  const idp = await startRouterIdp();
  try {
    const client = newClient(idp.issuer);
    const browser = await client.startBrowser();
    try {
      const waitPromise = browser.waitForToken({ timeoutMs: 5000 });

      const fav = await httpGet(`http://127.0.0.1:${browser.port}/favicon.ico?state=${encodeURIComponent(browser.state)}`);
      assert.equal(fav.status, 404);

      const correct = await httpGet(`http://127.0.0.1:${browser.port}/callback?state=${encodeURIComponent(browser.state)}&code=xyz`);
      assert.equal(correct.status, 200);

      const result = await waitPromise;
      assert.equal(result.access_token, 'AT-1');
    } finally {
      browser.close();
    }
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-10 ---

test('O-10: callback HTML is fixed text and never reflects query values', async () => {
  const idp = await startRouterIdp();
  try {
    const client = newClient(idp.issuer);
    const browser = await client.startBrowser();
    try {
      const marker = 'XSS-MARKER-<script>evil()</script>-SECRETCODE123';
      const resp = await httpGet(`http://127.0.0.1:${browser.port}/callback?state=${encodeURIComponent(browser.state)}&code=${encodeURIComponent(marker)}&extra=${encodeURIComponent(marker)}`);
      assert.equal(resp.status, 200);
      assert.ok(!resp.body.includes('SECRETCODE123'), 'response must not reflect the code query value');
      assert.ok(!resp.body.includes('script'), 'response must not reflect arbitrary query content');
      assert.ok(!resp.body.includes('XSS-MARKER'), 'response must not reflect arbitrary query content');

      // Drain waitForToken so the mock IdP's /token call does not leak into the next test.
      await browser.waitForToken({ timeoutMs: 5000 }).catch(() => {});
    } finally {
      browser.close();
    }
  } finally {
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-11 ---

test('O-11: launchBrowser uses child_process.spawn with an argv array, not a shell', async () => {
  const calls = [];
  class FakeChild {
    on() { return this; }
    unref() {}
  }
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return new FakeChild();
  };
  const client = createOidcClient({
    issuer: 'https://auth.example/realms/tradeos',
    rejectUnauthorized: true,
    userAgent: 'oidc-test/1.0',
    spawnImpl,
  });

  const url = 'https://auth.example/authorize?state=abc&x=y';
  const ok = client.launchBrowser(url);
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(Array.isArray(call.args), 'spawn must receive an argv array, not a single command string');
  assert.ok(call.args.includes(url), 'the URL must be passed as a discrete argv element');
  assert.equal(call.opts.shell, false, 'spawn must not go through a shell (argv injection surface)');

  if (process.platform === 'win32') {
    assert.equal(call.cmd, 'rundll32');
    assert.deepEqual(call.args, ['url.dll,FileProtocolHandler', url]);
  } else if (process.platform === 'darwin') {
    assert.equal(call.cmd, 'open');
  } else {
    assert.equal(call.cmd, 'xdg-open');
  }
});

// ------------------------------------------------------------------ O-12 ---

test('O-12: token/Authorization/response body never leak into thrown errors or stderr', async () => {
  const SECRET = 'DO-NOT-LEAK-THIS-SECRET-TOKEN-VALUE';
  const idp = await startRouterIdp({
    onToken: (res) => {
      sendJson(res, 400, { error: 'invalid_grant', error_description: SECRET, access_token: SECRET });
    },
  });
  const stderrCalls = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (...args) => { stderrCalls.push(args[0]); return true; };
  try {
    const client = newClient(idp.issuer);
    await assert.rejects(
      client.pollDevice({ device_code: 'DC-1', interval: 1, sleep: () => Promise.resolve() }),
      (err) => {
        const serialized = `${err.message} ${JSON.stringify(err)}`;
        assert.ok(!serialized.includes(SECRET), 'thrown error must not contain response body / token contents');
        return true;
      },
    );
    for (const chunk of stderrCalls) {
      assert.ok(!String(chunk).includes(SECRET), 'oidc.js must never write token/response contents to stderr');
    }
  } finally {
    process.stderr.write = originalWrite;
    await idp.close();
  }
});

// ------------------------------------------------------------------ O-13 ---
// 🔴 X-H9 / spec D-5: an IdP `error` value outside the RFC 6749 §5.2 / RFC
// 8628 §3.5 known set must not reach err.code verbatim — it rides all the way
// to `structuredContent.code` in the MCP tool response (login-flow.js's
// mapOidcError() -> local-tools.js's toToolResult()). Before this fix,
// oidc.js's `oidcError('OIDC_ERROR', msg, { code })` Object.assign'd the RAW
// `res.json.error` string onto `err.code` (overwriting the 'OIDC_ERROR'
// literal), so a malicious/misconfigured IdP putting a secret in `error`
// would leak it through every layer above this module.

test('O-13: an unknown IdP `error` value (device polling) is normalized to unknown_error, never surfaced verbatim', async () => {
  const SECRET_CODE = 'api_key=DO-NOT-LEAK-SECRET';
  const idp = await startRouterIdp({
    onToken: (res) => { sendJson(res, 400, { error: SECRET_CODE }); },
  });
  try {
    const client = newClient(idp.issuer);
    await assert.rejects(
      client.pollDevice({ device_code: 'DC-1', interval: 1, sleep: () => Promise.resolve() }),
      (err) => {
        assert.equal(err.code, 'unknown_error', 'an unrecognized IdP error code must be normalized, not passed through');
        const serialized = `${err.message} ${JSON.stringify(err)}`;
        assert.ok(!serialized.includes(SECRET_CODE), 'the raw IdP error string must never reach err.code / err.message');
        return true;
      },
    );
  } finally {
    await idp.close();
  }
});

test('O-13b: an unknown IdP `error` value (device authorization / startDevice) is normalized to unknown_error', async () => {
  const SECRET_CODE = 'Authorization: Bearer LEAKED-UPSTREAM-TOKEN';
  const idp = await startRouterIdp({
    onDevice: (res) => { sendJson(res, 400, { error: SECRET_CODE }); },
  });
  try {
    const client = newClient(idp.issuer);
    await assert.rejects(
      client.startDevice(),
      (err) => {
        assert.equal(err.code, 'unknown_error');
        assert.ok(!`${err.message} ${JSON.stringify(err)}`.includes(SECRET_CODE));
        return true;
      },
    );
  } finally {
    await idp.close();
  }
});

test('O-13c: a KNOWN RFC code (invalid_grant) still passes through err.code unchanged', async () => {
  const idp = await startRouterIdp({
    onToken: (res) => { sendJson(res, 400, { error: 'invalid_grant' }); },
  });
  try {
    const client = newClient(idp.issuer);
    await assert.rejects(
      client.pollDevice({ device_code: 'DC-1', interval: 1, sleep: () => Promise.resolve() }),
      (err) => {
        assert.equal(err.code, 'invalid_grant', 'known RFC codes must still be usable for branching (e.g. D-11 mapping)');
        return true;
      },
    );
  } finally {
    await idp.close();
  }
});
