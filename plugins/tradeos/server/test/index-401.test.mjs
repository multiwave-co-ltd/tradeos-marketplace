// The 401 verdict EXECUTION in index.js (spec §5 #1 / blueprint §8 `:422-433`).
//
// The policy itself is unit-tested in key-providers.test.mjs. What is only
// testable here is whether `sendTo` executes the verdict correctly against a
// real socket:
//   'retry' — resend with the newer on-disk key, 🔴 keeping `Mcp-Session-Id`
//             (A-103 / W88: the SDK rejects a non-initialize POST without it,
//             so dropping the session turns a recoverable 401 into a hard
//             failure that no unit test would notice)
//   'clear' — delete the key file exactly once and surface AUTH_REQUIRED
//             instead of looping
//
// 🔴 The traffic is pointed at a loopback server via TRADEOS_BD_MCP_URL, which
// is OIDC-only by design (W37), so these run in OIDC mode. Nothing here
// reaches BD01.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.resolve(__dirname, '..', 'index.js');

const CLEAN_ENV = (() => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('TRADEOS_')) delete e[k];
  return e;
})();

const INITIALIZE = `${JSON.stringify({
  jsonrpc: '2.0',
  id: 7,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
})}\n`;

function makeHome(oidcKey) {
  const home = mkdtempSync(path.join(tmpdir(), 'tradeos-401-'));
  mkdirSync(path.join(home, '.tradeos'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(home, '.tradeos', 'oidc-apikey'), oidcKey, { mode: 0o600 });
  return home;
}

function drive({ home, port, until, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX], {
      env: { ...CLEAN_ENV, HOME: home, TRADEOS_BD_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      child.kill('SIGTERM');
      resolve({ out, err });
    };
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out\nstdout: ${out}\nstderr: ${err}`));
    }, timeoutMs);
    const poll = setInterval(() => { if (until({ out, err })) done(); }, 20);
    child.on('error', (e) => { clearTimeout(timer); clearInterval(poll); reject(e); });
    // 🔴 stdin stays open: EOF makes `rl.on('close')` exit(0) mid-flight.
    child.stdin.write(INITIALIZE);
  });
}

test("'retry': the newer on-disk key is resent and Mcp-Session-Id survives (A-103 / W88)", async () => {
  const home = makeHome('old-key');
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({
        auth: req.headers.authorization,
        session: req.headers['mcp-session-id'] || null,
      });
      if (seen.length === 1) {
        // Simulate another process having rotated the key while we were out.
        writeFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'new-key', { mode: 0o600 });
        res.writeHead(401, { 'Mcp-Session-Id': 'sess-A' });
        res.end('unauthorized');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-A' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { serverInfo: { name: 'fake', version: '1' } } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out, err } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"id":7'),
    });
    assert.equal(seen.length, 2, `expected exactly one retry\nstderr: ${err}`);
    assert.equal(seen[0].auth, 'Bearer old-key');
    assert.equal(seen[1].auth, 'Bearer new-key', 'the retry used the newer on-disk key');
    assert.equal(seen[1].session, 'sess-A', '🔴 sessionId must NOT be dropped on retry');
    const reply = JSON.parse(out.trim().split('\n').pop());
    assert.equal(reply.id, 7);
    assert.ok(reply.result, 'the retried request produced the real reply');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("'clear': the stale key file is removed once and AUTH_REQUIRED is surfaced", async () => {
  const home = makeHome('stale-key');
  const keyFile = path.join(home, '.tradeos', 'oidc-apikey');
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(req.headers.authorization);
      res.writeHead(401, {});
      res.end('unauthorized');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out, err } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"error"'),
    });
    assert.equal(seen.length, 1, `no retry loop: exactly one request\nstderr: ${err}`);
    assert.equal(seen[0], 'Bearer stale-key');
    assert.equal(existsSync(keyFile), false, 'the dead key file is gone');
    const reply = JSON.parse(out.trim().split('\n').pop());
    assert.equal(reply.id, 7);
    assert.equal(reply.error.code, -32603);
    assert.match(reply.error.message, /tradeos_login/, 'the client is told how to recover (D-11 ①)');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('a 401 never echoes the key or the response body to stderr (R-W23)', async () => {
  const home = makeHome('secret-key-value');
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('token=secret-key-value is invalid');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out, err } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"error"'),
    });
    assert.doesNotMatch(err, /secret-key-value/, 'the api_key must never reach stderr');
    assert.doesNotMatch(out, /secret-key-value/, 'the api_key must never reach stdout');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// 🔴 X-H10 / spec D-7: a 401 for the CURRENTLY-APPLIED key, within 60s of its
// keymeta issued_at, must be routed to the 'keep' verdict WITHOUT resetKey()
// — otherwise the freshly-minted key file survives on disk but the running
// process's `up.apiKey`/`initialized` get nulled out, so the very next tool
// call sees NEEDS_LOGIN for a key that was never actually revoked.
test("X-H10: a 401 within the just-issued grace window keeps the key file and does not force NEEDS_LOGIN", async () => {
  const home = makeHome('fresh-key');
  writeFileSync(
    path.join(home, '.tradeos', 'oidc-keymeta.json'),
    JSON.stringify({ key_id: 'K1', issued_at: Date.now(), email: 'a@b.c' }),
    { mode: 0o600 },
  );
  const keyFile = path.join(home, '.tradeos', 'oidc-apikey');
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(req.headers.authorization);
      res.writeHead(401, {});
      res.end('unauthorized');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out, err } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"error"'),
    });
    assert.equal(seen.length, 1, `expected exactly one request (no retry)\nstderr: ${err}`);
    assert.equal(seen[0], 'Bearer fresh-key');
    assert.equal(existsSync(keyFile), true, 'X-H10: a grace-window 401 must NOT delete the just-issued key file');
    assert.equal(readFileSync(keyFile, 'utf8'), 'fresh-key', 'the key file content must be untouched');
    const reply = JSON.parse(out.trim().split('\n').pop());
    assert.equal(reply.id, 7);
    assert.ok(reply.error, 'the initialize call itself still surfaces as a failure this one time');
    // W-N7 / W-R3 / X-W35: the tool call rejected by the grace window must
    // get its own "retry shortly" wording (aux.grace401Retry), NOT the
    // re-login instruction (case.1) and NOT the done-warning wording
    // (aux.readyInitFailed) that fireReadyEffects() appends elsewhere for a
    // different situation (eager init failing right after a successful
    // login). Collapsing either pair together was never decided.
    assert.match(reply.error.message, /接続確認中です/, 'must use the grace-401-specific wording');
    assert.doesNotMatch(reply.error.message, /tradeos_login/, 'must not tell an already-logged-in user to log in again');
    assert.doesNotMatch(reply.error.message, /接続確認に失敗しました/, 'must not be confused with the aux.readyInitFailed done-warning wording');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('X-H10: a 401 more than 60s after issued_at falls back to the normal clear rule (key file removed)', async () => {
  const home = makeHome('stale-key');
  writeFileSync(
    path.join(home, '.tradeos', 'oidc-keymeta.json'),
    JSON.stringify({ key_id: 'K1', issued_at: Date.now() - 120_000, email: 'a@b.c' }),
    { mode: 0o600 },
  );
  const keyFile = path.join(home, '.tradeos', 'oidc-apikey');
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(401, {});
      res.end('unauthorized');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"error"'),
    });
    assert.equal(existsSync(keyFile), false, 'past the 60s grace window, a 401 for the applied key must still clear it (normal rule)');
    const reply = JSON.parse(out.trim().split('\n').pop());
    assert.ok(reply.error);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// 🔴 X-W35: the X-H10 test above only ever sends ONE `initialize` and reads
// the 401 off THAT request. It never proves anything about
// `ensureUpstreamInit()` itself — the function `fireReadyEffects()`
// (login-flow.js, after `tradeos_login` -> `done`) and every BD tool call's
// pre-await (index.js `:1133-1139`) actually go through. That function's own
// contract (X-H11, `index.js:594-610`) is: on a grace-401 'keep' verdict it
// must throw and leave `up.initialized` false — NOT resolve as if the replay
// had succeeded — so the very next request is forced to retry the handshake
// instead of being sent over a session that was never actually established.
// Reverting that throw (setting `up.initialized = true` unconditionally) is a
// textbook false green for the X-H10 test: it never calls
// `ensureUpstreamInit()` at all, so it cannot see the regression.
//
// This drives the real multi-request path with an actual spawned process and
// a mock BD that first grace-401s then succeeds, and inspects the ORDER of
// requests BD actually received — not just index.js's source — to prove
// `up.initialized` genuinely stayed false across the failed attempt. A
// mocked `tradeos_login` (IdP + TradeOS API) would reach the exact same
// `ensureUpstreamInit()` call fireReadyEffects() makes, but the pre-provisioned-key
// route below reaches the identical function body (index.js:582-618) through
// a BD tool call's own pre-await instead, which is the fallback the review
// explicitly allows when standing up the full login mocks is not warranted.
test('X-W35: a grace-401 hit via ensureUpstreamInit() on a BD tool call keeps the key, answers with grace401Retry (not case.1), and forces a real initialize retry before the next tool call — proving up.initialized stayed false', async () => {
  const home = makeHome('fresh-key');
  writeFileSync(
    path.join(home, '.tradeos', 'oidc-keymeta.json'),
    JSON.stringify({ key_id: 'K1', issued_at: Date.now(), email: 'a@b.c' }),
    { mode: 0o600 },
  );
  const keyFile = path.join(home, '.tradeos', 'oidc-apikey');

  let mode = 'fail'; // 'fail' -> grace-401 on every request; 'ok' -> 200
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* malformed body is not this test's concern */ }
      seen.push({ method: body.method, id: body.id });
      if (mode === 'fail') {
        res.writeHead(401, {});
        res.end('unauthorized');
        return;
      }
      const replyId = body.method === 'initialize' ? body.id : body.id;
      const result = body.method === 'initialize'
        ? { serverInfo: { name: 'fake', version: '1' } }
        : { content: [{ type: 'text', text: 'ok' }], isError: false };
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-ok' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: replyId, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  const child = spawn(process.execPath, [INDEX], {
    env: { ...CLEAN_ENV, HOME: home, TRADEOS_BD_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });

  function replyFor(id) {
    return out.trim().split('\n')
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((m) => m && m.id === id)
      .pop();
  }
  function waitFor(pred, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        if (pred()) { clearInterval(iv); resolve(); return; }
        if (Date.now() - t0 > timeoutMs) {
          clearInterval(iv);
          reject(new Error(`timed out waiting\nstdout: ${out}\nstderr: ${err}`));
        }
      }, 20);
    });
  }
  const send = (msg) => { child.stdin.write(`${JSON.stringify(msg)}\n`); };

  try {
    // 1) The client's own `initialize` (id 7) — grace-401'd, same as the
    // X-H10 test. This is what seeds SHARED.lastInitialize for step 2's
    // ensureUpstreamInit() replay; `up.initialized` stays false.
    send({
      jsonrpc: '2.0',
      id: 7,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    await waitFor(() => replyFor(7) != null);
    assert.ok(replyFor(7).error, 'the grace-401 must surface as a failure on the initialize call itself');

    // 2) A BD tool call (id 20). Its pre-await is the FIRST real call to
    // ensureUpstreamInit() in this run: it replays `initialize`, gets
    // grace-401'd again, and (X-H11) must throw rather than mark
    // `initialized = true`. The actual tools/call that follows is then also
    // grace-401'd (BD is still in 'fail' mode).
    send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'list_baskets', arguments: {} } });
    await waitFor(() => replyFor(20) != null);
    const call1 = replyFor(20);
    assert.ok(call1.error, 'the first tool call must also fail while the grace window is active');
    assert.match(call1.error.message, /接続確認中です/, 'X-W35 (b): must use the grace-401-specific wording (aux.grace401Retry)');
    assert.doesNotMatch(call1.error.message, /tradeos_login/, 'X-W35 (b): must NOT tell an already-logged-in user to log in again (case.1)');
    assert.doesNotMatch(call1.error.message, /接続確認に失敗しました/, 'must not be confused with aux.readyInitFailed either');
    assert.equal(existsSync(keyFile), true, 'X-W35 (a): a grace-401 reached via ensureUpstreamInit() must not delete the key file (on401=keep)');
    assert.equal(readFileSync(keyFile, 'utf8'), 'fresh-key', 'the key file content must be untouched');

    // 3) BD stops 401ing. Send a second BD tool call (id 21) and watch what
    // BD actually receives, in order.
    mode = 'ok';
    const seenBefore = seen.length;
    send({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'list_baskets', arguments: {} } });
    await waitFor(() => replyFor(21) != null);
    const call2 = replyFor(21);
    assert.ok(call2.result, 'once BD stops 401ing, the retried tool call must succeed');
    assert.ok(!call2.error, 'a successful retry must not also carry an error');

    // X-W35 (c): the false-green check. If `ensureUpstreamInit()` had wrongly
    // set `up.initialized = true` despite step 2's failure, this 2nd tools/call
    // would skip straight to `tools/call` with no preceding `initialize` --
    // BD would see only 1 request instead of 2, and never see `initialize`
    // again. This is the assertion the X-H10-only test structurally cannot
    // make (it never issues a 2nd request at all).
    const afterFlip = seen.slice(seenBefore);
    assert.equal(
      afterFlip.length,
      2,
      `expected exactly [initialize, tools/call] on the wire after BD started answering 200\nseen: ${JSON.stringify(afterFlip)}`,
    );
    assert.equal(afterFlip[0].method, 'initialize', 'X-W35 (c): ensureUpstreamInit() must resend `initialize` before the retried tool call -- proof `up.initialized` had genuinely stayed false');
    assert.equal(afterFlip[1].method, 'tools/call', 'the actual tool call follows only after the replayed initialize succeeded');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => server.close(r));
  }
});

// 🔴 N-W5: a known, safe-to-echo `code` inside a JSON upstream body (the same
// allowlist X-H9 already vets for oidc.js / tradeos-api.js) is worth
// recovering into `detail` — X-H8 stopped forwarding the body at all, which
// also hid this. An UNKNOWN code (or a non-JSON / bodyless response) must
// still show only status + byte count, same as X-H8 left it.
test('N-W5: a known error code in a JSON 4xx body is appended to detail (status + bytes are still all that is shown otherwise)', async () => {
  const home = makeHome('unrelated-key');
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      // 0.8.2: 503 on `initialize` now means "unreachable" (answered from the
      // local copy), so the detail-echo check uses 500, which still errors.
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'engine_unavailable', message: 'internal engine detail should not leak' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out, err } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"error"'),
    });
    assert.doesNotMatch(out, /internal engine detail/, 'the error `message` field must never leak, only the known `code`');
    assert.doesNotMatch(err, /internal engine detail/);
    const reply = JSON.parse(out.trim().split('\n').pop());
    assert.match(reply.error.message, /code=engine_unavailable/, 'a known, safe code should be recoverable for diagnosis');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// 🔴 W-N8: the test above only ever exercises `engine_unavailable`, which is
// one of tradeos-api.js's KNOWN_API_ERROR_CODES. `KNOWN_UPSTREAM_ERROR_CODES`
// is supposed to be the UNION of that set with oidc.js's
// KNOWN_OIDC_ERROR_CODES (index.js now imports+spreads both instead of hand-
// copying a 3rd literal list) — prove the OIDC-only half of the union is
// actually reachable too, not just asserted by reading the source.
// `access_denied` is in KNOWN_OIDC_ERROR_CODES and NOT in
// KNOWN_API_ERROR_CODES, so this can only pass if the spread actually pulled
// oidc.js's set in.
test('W-N8: an OIDC-only known error code (access_denied) in a JSON 4xx body is also appended to detail (proves the union, not just the API half)', async () => {
  const home = makeHome('unrelated-key');
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'access_denied', message: 'internal engine detail should not leak' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out, err } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"error"'),
    });
    assert.doesNotMatch(out, /internal engine detail/, 'the error `message` field must never leak, only the known `code`');
    assert.doesNotMatch(err, /internal engine detail/);
    const reply = JSON.parse(out.trim().split('\n').pop());
    assert.match(reply.error.message, /code=access_denied/, 'an OIDC-only known code should be recoverable for diagnosis too');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('N-W5: an UNKNOWN error code in a JSON 4xx body is never appended to detail', async () => {
  const home = makeHome('unrelated-key');
  const secret = 'api_key=SHOULD-NOT-LEAK-EVEN-AS-A-CODE';
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: secret } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { out, err } = await drive({
      home,
      port: server.address().port,
      until: ({ out: o }) => o.includes('"error"'),
    });
    assert.doesNotMatch(out, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'an unrecognized code must never reach the client verbatim');
    assert.doesNotMatch(err, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// 🔴 X-H8: a 401 is handled by the OIDC-verdict branch above (fixed
// strings like 'login required'), which never exercised the generic
// `status >= 400` branch's old raw-body-copy (first 200 chars). 403 and 500
// both fall into that generic branch (kind MCP_DENIED / TRANSPORT
// respectively) and `detail` from there rides into BOTH the JSON-RPC error
// message sent to the client AND stderr (fallbackToolsFor / emitToolError).
for (const status of [403, 500]) {
  test(`a ${status} upstream body never reaches stdout or stderr verbatim (X-H8)`, async () => {
    const home = makeHome('unrelated-key');
    const secret = `super-secret-detail-${status}`;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(status, { 'Content-Type': 'text/plain' });
        res.end(`internal failure: ${secret} at /some/internal/path.js:42`);
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { out, err } = await drive({
        home,
        port: server.address().port,
        until: ({ out: o }) => o.includes('"error"'),
      });
      assert.doesNotMatch(out, new RegExp(secret), `the ${status} response body must never reach stdout`);
      assert.doesNotMatch(err, new RegExp(secret), `the ${status} response body must never reach stderr`);
      assert.doesNotMatch(out, /internal failure/, `the ${status} response body text must never reach stdout`);
      assert.doesNotMatch(err, /internal failure/, `the ${status} response body text must never reach stderr`);
      const reply = JSON.parse(out.trim().split('\n').pop());
      assert.equal(reply.id, 7);
      assert.ok(reply.error, `expected a JSON-RPC error for a ${status} upstream response`);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
}
