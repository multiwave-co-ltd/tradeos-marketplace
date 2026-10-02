import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createTradeosApi,
  normalizeLabel,
  initialLabel,
  reissueLabel,
} from '../tradeos-api.js';

/**
 * Starts a tiny local HTTP mock server (node:http) driven by a handler
 * function. Never touches the network beyond 127.0.0.1 — no external calls.
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, body: any) => void} handler
 */
function withMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, apiBase: `http://127.0.0.1:${port}/api/v1`, close: () => new Promise((r) => server.close(r)) });
    });
    server.on('error', reject);
  });
}

// ---- T-1..T-4: label normalization -----------------------------------

// 🔴【2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §1.3 / §5 #2a】上限を 64→52
// へ改訂（#54 D-12）。
test('T-1: hostname 60 chars -> #5 label <= 52 chars and keeps " - initial"', () => {
  const hostname = 'h'.repeat(60);
  const label = initialLabel(hostname);
  assert.ok(label.length <= 52, `label length ${label.length} must be <= 52`);
  assert.ok(label.endsWith(' - initial'));
});

test('T-2: non-ASCII hostname characters are replaced with _', () => {
  const hostname = 'ホスト名123';
  const normalized = normalizeLabel(hostname);
  assert.doesNotMatch(normalized, /[^\x00-\x7f]/);
  assert.ok(normalized.includes('_'));
});

test('T-3: hostname empty after normalization -> unknown-host (with - initial for #5)', () => {
  const hostname = '\x01\x02\x03'; // all control chars, strips to ''
  assert.equal(reissueLabel(hostname), 'unknown-host');
  assert.equal(initialLabel(hostname), 'unknown-host - initial');
});

// 🔴【2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §1.3 / §5 #2a】上限を 64→52
// へ改訂（#54 D-12・ApiKeyService.MAX_REQUESTED_LABEL_CODE_POINTS）。
test('T-4: control characters removed and truncated to 52 code points for #7b label', () => {
  const hostname = '\x00\x01' + 'a'.repeat(100);
  const label = reissueLabel(hostname);
  assert.doesNotMatch(label, /[\x00-\x1f\x7f]/);
  assert.equal(Array.from(label).length, 52);
});

// ---- boundary: label length ceilings (spec v0.55 §1.3 / §5 #2a・台帳 #61) --

test('boundary: reissueLabel at exactly 52 chars passes through untruncated', () => {
  const hostname = 'h'.repeat(52);
  const label = reissueLabel(hostname);
  assert.equal(label, hostname);
  assert.equal(Array.from(label).length, 52);
});

test('boundary: reissueLabel at 53 chars is truncated to 52', () => {
  const hostname = 'h'.repeat(53);
  const label = reissueLabel(hostname);
  assert.equal(Array.from(label).length, 52);
  assert.equal(label, 'h'.repeat(52));
});

test('boundary: initialLabel hostname truncates at 42 + " - initial" (10) = 52 exactly', () => {
  const hostname = 'h'.repeat(42);
  const label = initialLabel(hostname);
  assert.equal(label, `${hostname} - initial`);
  assert.equal(Array.from(label).length, 52);
});

test('boundary: initialLabel with a 43-char hostname still truncates the hostname portion to 42 before appending the suffix (composed label stays 52)', () => {
  const hostname = 'h'.repeat(43);
  const label = initialLabel(hostname);
  assert.equal(label, `${'h'.repeat(42)} - initial`);
  assert.equal(Array.from(label).length, 52);
});

// ---- T-5/T-6: serverDate from #5 --------------------------------------

// 🔴【2026-09-23 訂正・台帳 #61 / R3・2026-09-22 に復元した §9 G-12 の回答
// （spec v0.55）に合わせる】旧記述は 201 応答が `{key_id}` を返す前提だった
// が、実サーバーは 201 / 200 とも `backend` / `tradingaccount` /
// `already_provisioned` の 3 項目のみを返し、`key_id` も鍵の配列も含まない。
test('T-5: #5 201 with a Date header -> serverDate is parsed (no key_id in response, spec v0.55 G-12)', async () => {
  const mock = await withMockServer((req, res, body) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/me/provision-bt');
    assert.equal(req.headers.authorization, 'Bearer tok-1');
    assert.equal(body.label, 'my-host - initial');
    res.writeHead(201, { 'Content-Type': 'application/json', Date: 'Wed, 09 Sep 2026 12:00:00 GMT' });
    res.end(JSON.stringify({ backend: 'tradeos-bt', tradingaccount: 'TMP00001', already_provisioned: false }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'my-host - initial' });
    assert.equal(r.status, 201);
    assert.deepEqual(Object.keys(r).sort(), ['serverDate', 'status'], 'response must carry ONLY status/serverDate — no key_id, no keys array');
    assert.ok(r.serverDate instanceof Date);
    assert.equal(r.serverDate.toISOString(), new Date('Wed, 09 Sep 2026 12:00:00 GMT').toISOString());
  } finally {
    await mock.close();
  }
});

test('T-6: #5 response with no Date header (or unparsable) -> serverDate is null', async () => {
  const mock = await withMockServer((req, res) => {
    // node:http auto-adds a Date header unless removed BEFORE headers flush.
    res.removeHeader('Date');
    res.setHeader('Content-Type', 'application/json');
    res.writeHead(200);
    res.end(JSON.stringify({ backend: 'tradeos-bt', tradingaccount: 'TMP00001', already_provisioned: true }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'x - initial' });
    assert.equal(r.status, 200);
    assert.equal(r.serverDate, null);
  } finally {
    await mock.close();
  }
});

// ---- T-7: GET #7 field allowlist ---------------------------------------

test('T-7: listKeys extracts only key_id/label/created_at/last_used_at, drops extra fields', async () => {
  const mock = await withMockServer((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/api/v1/me/bt-apikey');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify([
        {
          key_id: 'k-1',
          label: 'laptop',
          created_at: '2026-09-01T00:00:00.000000Z',
          last_used_at: null,
          scope: 'bt-full',
          enabled: true,
          raw_secret_should_never_appear: 'sk_live_should_not_leak',
        },
      ])
    );
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const keys = await api.listKeys('tok-1');
    assert.equal(keys.length, 1);
    const k = keys[0];
    assert.deepEqual(Object.keys(k).sort(), ['created_at', 'key_id', 'label', 'last_used_at'].sort());
    assert.equal(k.key_id, 'k-1');
    assert.equal(k.label, 'laptop');
  } finally {
    await mock.close();
  }
});

// ---- T-8: error code extraction ----------------------------------------

test('T-8: 403 email_not_verified is surfaced via err.code, never raw message text leaks path', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'email_not_verified', message: 'server internal detail' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(
      () => api.provisionBt('tok-1', { label: 'x - initial' }),
      (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.code, 'email_not_verified');
        return true;
      }
    );
  } finally {
    await mock.close();
  }
});

test('T-8b: 409 link_required is surfaced via err.code', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'link_required', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'x - initial' }), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'link_required');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('T-8c: #7b 400 key_id_required is surfaced via err.code', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'key_id_required', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'key_id_required');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('T-8d: #7b 404 key_not_found is surfaced via err.code', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'key_not_found', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { key_id: 'bogus', label: 'x' }), (err) => {
      assert.equal(err.status, 404);
      assert.equal(err.code, 'key_not_found');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('T-8e: GET #7 404 not_provisioned is surfaced via err.code', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_provisioned', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.listKeys('tok-1'), (err) => {
      assert.equal(err.status, 404);
      assert.equal(err.code, 'not_provisioned');
      return true;
    });
  } finally {
    await mock.close();
  }
});

// 🔴 X-H9 / spec §5 #2a: extractErrorCode() must normalize any `error.code`
// NOT in the documented §17.3 set (+ rekeying) to 'unknown_error' — it rides
// all the way to `structuredContent.code` in the MCP tool response via
// login-flow.js's provisionFailure()/reissueFailure(), which pass through
// any code they don't explicitly branch on.
test('T-8f: an UNKNOWN error.code from the server is normalized to unknown_error, never surfaced verbatim', async () => {
  const SECRET_CODE = 'Authorization: Bearer LEAKED-UPSTREAM-VALUE';
  const mock = await withMockServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: SECRET_CODE, message: 'server internal detail' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(
      () => api.provisionBt('tok-1', { label: 'x - initial' }),
      (err) => {
        assert.equal(err.code, 'unknown_error', 'an unrecognized server error.code must be normalized, not passed through');
        assert.ok(!String(err.message).includes(SECRET_CODE), 'the raw code string must never reach the thrown error message');
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});

test('T-8g: a body with NO error.code at all still resolves to code:undefined (not promoted to unknown_error)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'no code field here' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'x - initial' }), (err) => {
      assert.equal(err.code, undefined);
      return true;
    });
  } finally {
    await mock.close();
  }
});

// ---- T-9: total timeout always settles ----------------------------------

test('T-9: a server that never responds settles via the total timeout', async () => {
  const server = http.createServer(() => {
    /* never call res.end() */
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const api = createTradeosApi({
      apiBase: `http://127.0.0.1:${port}/api/v1`,
      userAgent: 'test-ua',
      connectMs: 500,
      totalMs: 500,
    });
    const start = Date.now();
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'x - initial' }));
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 5000, `must settle well before an unbounded hang (elapsed=${elapsed}ms)`);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---- token / Authorization / response body never leak into thrown errors --

test('token and response body text never appear in a thrown error message', async () => {
  const secretToken = 'super-secret-access-token-xyz';
  const secretRaw = 'sk_live_should_never_leak_into_errors';
  const mock = await withMockServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'internal', message: secretRaw } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt(secretToken, { label: 'x - initial' }), (err) => {
      const serialized = `${err.message} ${JSON.stringify(err)}`;
      assert.doesNotMatch(serialized, new RegExp(secretToken));
      assert.doesNotMatch(serialized, new RegExp(secretRaw));
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('#7b reissueKey requires a label (throws before any network call)', async () => {
  const api = createTradeosApi({ apiBase: 'http://127.0.0.1:1/api/v1', userAgent: 'test-ua' });
  await assert.rejects(() => api.reissueKey('tok-1', {}), /label/);
});

test('#7b empty/whitespace key_id is treated as omitted, not sent literally', async () => {
  const newKeyId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const mock = await withMockServer((req, res, body) => {
    assert.ok(!('key_id' in body), 'whitespace-only key_id must not be forwarded');
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ api_key: 'new-key', key_id: newKeyId }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.reissueKey('tok-1', { key_id: '   ', label: 'host' });
    assert.equal(r.status, 201);
    assert.equal(r.api_key, 'new-key');
    assert.equal(r.key_id, newKeyId);
  } finally {
    await mock.close();
  }
});

// ---- W6: 200/201 response-shape validation -----------------------------

test('W6: #7b 201 with a missing api_key throws MALFORMED (never resolves with an unusable key)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ key_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.code, 'MALFORMED');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('W6: #7b 201 with a non-hex32 key_id throws MALFORMED', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ api_key: 'shiny', key_id: 'not-a-hex-key-id' }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.code, 'MALFORMED');
      return true;
    });
  } finally {
    await mock.close();
  }
});

// ---- W10 (2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §9 G-12): #5 201/200
// no longer carries key_id — response-shape validation for it was removed,
// so these are now regression guards proving odd/legacy-shaped bodies never
// throw MALFORMED (there is nothing left in the body to validate). ---------

test('W10: #5 201 with an empty body ({}) succeeds — no key_id to validate', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'x - initial' });
    assert.equal(r.status, 201);
    assert.deepEqual(Object.keys(r).sort(), ['serverDate', 'status']);
  } finally {
    await mock.close();
  }
});

test('W10: #5 201 with a stray non-hex "key_id" field in the body succeeds — the field is ignored, not validated', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ key_id: 'not-a-hex-key-id' }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'x - initial' });
    assert.equal(r.status, 201);
    assert.deepEqual(Object.keys(r).sort(), ['serverDate', 'status'], 'stray key_id in the body must not leak into the return value');
  } finally {
    await mock.close();
  }
});

// ---- G-12 (2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §9 G-12): #5 200 no
// longer carries a keys array either — 旧 D2 v2.2 の「200 は GET #7 と同じ
// 一覧形状を返す」は撤回された。実サーバーは 201 / 200 とも `backend` /
// `tradingaccount` / `already_provisioned` の 3 項目のみを返す。以下は
// 旧・新いずれの形状の body が来ても `{status, serverDate}` だけを返し、
// `keys` を一切抽出しない（extractKeysArray を呼ばない）ことの回帰防止。 --

test('G-12-1: #5 200 with a legacy bare-array body (old D2 v2.2 shape) succeeds without extracting a keys array', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      {
        key_id: 'aaaa1111aaaa1111aaaa1111aaaa1111',
        label: 'laptop',
        created_at: '2026-09-01T00:00:00Z',
        last_used_at: null,
      },
    ]));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'my-host - initial' });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r).sort(), ['serverDate', 'status'], 'no `keys` field must ever appear on the return value');
  } finally {
    await mock.close();
  }
});

test('G-12-2: #5 200 with the real server shape ({backend, tradingaccount, already_provisioned}) succeeds', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ backend: 'tradeos-bt', tradingaccount: 'TMP00001', already_provisioned: true }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'my-host - initial' });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r).sort(), ['serverDate', 'status']);
  } finally {
    await mock.close();
  }
});

test('G-12-3: #5 200 with an empty body ({}) never throws MALFORMED (before-fix regression guard)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'x - initial' });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r).sort(), ['serverDate', 'status']);
  } finally {
    await mock.close();
  }
});

// ---- D2 v2.2: label value-domain — ' - initial' + ASCII-only normalizeLabel

test('D2-4: normalizeLabel replaces symbols (parens etc.) with _, not pass-through', () => {
  assert.equal(normalizeLabel('my(office)-laptop'), 'my_office_-laptop');
  assert.equal(normalizeLabel('a<b>c&d"e'), 'a_b_c_d_e');
});

test('D2-5: normalizeLabel keeps the ASCII allow-list (letters/digits/space/._-) untouched', () => {
  assert.equal(normalizeLabel('My Host_01.local-x'), 'My Host_01.local-x');
});

// 🔴【2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §1.3 / §5 #2a・#54 D-12】
// サーバーの実際の label 上限は 52（ApiKeyService.MAX_REQUESTED_LABEL_CODE_POINTS
// / BtApiKeyController.LABEL_PATTERN {1,52}）。旧記述の {1,64} 近似は撤回。
test('D2-6: initialLabel() output validates against the server label regex (52-char ceiling, parens no longer present)', () => {
  // Approximation of the server's Java regex
  // \A[\p{IsAlphabetic}\p{IsDigit}　 ._-]{1,52}\z using JS \p{L}/\p{N}.
  const SERVER_LABEL_REGEX = /^[\p{L}\p{N}　 ._-]{1,52}$/u;
  assert.ok(SERVER_LABEL_REGEX.test(initialLabel('my-laptop')));
  assert.ok(SERVER_LABEL_REGEX.test(initialLabel('h'.repeat(60))));
  assert.ok(SERVER_LABEL_REGEX.test(initialLabel('')));
});

// ---- D2 v2.2: defensive invalid_label one-shot retry (§3) ---------------

test('D2-7: #5 400 invalid_label retries once with label omitted, then succeeds', async () => {
  let callCount = 0;
  const mock = await withMockServer((req, res, body) => {
    callCount += 1;
    if (callCount === 1) {
      assert.equal(body.label, 'bad(label)');
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'invalid_label', message: 'x' } }));
      return;
    }
    assert.equal(callCount, 2);
    assert.ok(!('label' in body), 'retry must omit label entirely');
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ backend: 'tradeos-bt', tradingaccount: 'TMP00001', already_provisioned: false }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'bad(label)' });
    assert.equal(r.status, 201);
    assert.equal(callCount, 2, 'exactly one retry — no more');
  } finally {
    await mock.close();
  }
});

test('D2-8: #5 400 invalid_label twice terminates with err.code=invalid_label after exactly 2 calls (no infinite retry)', async () => {
  let callCount = 0;
  const mock = await withMockServer((req, res) => {
    callCount += 1;
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'invalid_label', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'bad(label)' }), (err) => {
      assert.equal(err.code, 'invalid_label');
      return true;
    });
    assert.equal(callCount, 2, 'must stop after exactly 2 attempts, never a 3rd');
  } finally {
    await mock.close();
  }
});

test('D2-9: #7b 400 invalid_label retries once with label omitted (key_id preserved), then succeeds', async () => {
  let callCount = 0;
  const mock = await withMockServer((req, res, body) => {
    callCount += 1;
    if (callCount === 1) {
      assert.equal(body.key_id, 'dddd4444dddd4444dddd4444dddd4444');
      assert.equal(body.label, 'bad(label)');
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'invalid_label', message: 'x' } }));
      return;
    }
    assert.equal(body.key_id, 'dddd4444dddd4444dddd4444dddd4444', 'key_id must be preserved across the retry');
    assert.ok(!('label' in body), 'retry must omit label entirely');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ api_key: 'new-key', key_id: 'dddd4444dddd4444dddd4444dddd4444' }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.reissueKey('tok-1', { key_id: 'dddd4444dddd4444dddd4444dddd4444', label: 'bad(label)' });
    assert.equal(r.api_key, 'new-key');
    assert.equal(callCount, 2);
  } finally {
    await mock.close();
  }
});

test('D2-10: #7b 400 invalid_label twice terminates with err.code=invalid_label after exactly 2 calls', async () => {
  let callCount = 0;
  const mock = await withMockServer((req, res) => {
    callCount += 1;
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'invalid_label', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'bad(label)' }), (err) => {
      assert.equal(err.code, 'invalid_label');
      return true;
    });
    assert.equal(callCount, 2);
  } finally {
    await mock.close();
  }
});

// ---- D2 v2.2: new GET #7 error codes (not_linked / rekeying) ------------

test('D2-11: GET #7 404 not_linked is surfaced via err.code (distinct from not_provisioned)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_linked', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.listKeys('tok-1'), (err) => {
      assert.equal(err.status, 404);
      assert.equal(err.code, 'not_linked');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('D2-12: GET #7 409 rekeying is surfaced via err.code', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'rekeying', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.listKeys('tok-1'), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'rekeying');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('D2-13: 503 engine_unavailable is surfaced via err.code on #5 / GET #7 / #7b (no MALFORMED)', async () => {
  async function mockWith503(handlerBody) {
    return withMockServer((req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'engine_unavailable', message: handlerBody } }));
    });
  }

  const m1 = await mockWith503('a');
  try {
    const api = createTradeosApi({ apiBase: m1.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'x - initial' }), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, 'engine_unavailable');
      return true;
    });
  } finally {
    await m1.close();
  }

  const m2 = await mockWith503('b');
  try {
    const api = createTradeosApi({ apiBase: m2.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.listKeys('tok-1'), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, 'engine_unavailable');
      return true;
    });
  } finally {
    await m2.close();
  }

  const m3 = await mockWith503('c');
  try {
    const api = createTradeosApi({ apiBase: m3.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, 'engine_unavailable');
      return true;
    });
  } finally {
    await m3.close();
  }
});

// ---- 2026-09-26 (R3 レビュー①): #7b の 403 email_not_verified / 409 rekeying
// — provisionBt() / listKeys() と同じ書き方で揃える（旧実装は無く汎用の失敗
// に落ちていた） ----

test('R5-1: #7b 403 email_not_verified is surfaced via err.code, same wording as #5 (provisionBt)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'email_not_verified', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.code, 'email_not_verified');
      assert.match(err.message, /メール確認が済むまで利用できません/);
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('R5-2: #7b 409 rekeying is surfaced via err.code, same wording as GET #7 (listKeys)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'rekeying', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'rekeying');
      assert.match(err.message, /鍵の差し替え手続き中です/);
      return true;
    });
  } finally {
    await mock.close();
  }
});

// ---- 2026-09-26: #7b の新エラー2種（409 account_disabled / 429 rate_limited） ----

test('R4-1: #7b 409 account_disabled is surfaced via err.code (distinct from rekeying)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'account_disabled', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'account_disabled');
      assert.equal(err.retryAfterSec, undefined, 'account_disabled must never carry a retryAfterSec');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('R4-2: #7b 429 rate_limited surfaces err.code + retryAfterSec parsed from Retry-After', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '300' });
    res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.code, 'rate_limited');
      assert.equal(err.retryAfterSec, 300);
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('R4-3: #7b 429 rate_limited with NO Retry-After header -> retryAfterSec undefined', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.code, 'rate_limited');
      assert.equal(err.retryAfterSec, undefined);
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('R4-4: #7b 429 rate_limited with a MALFORMED Retry-After (non-integer, negative, huge) -> normalized/clamped/undefined', async () => {
  const cases = [
    { header: '5.5', expected: undefined }, // non-integer -> undefined
    { header: '-3', expected: undefined }, // non-positive -> undefined
    { header: 'not-a-number', expected: undefined }, // non-numeric -> undefined
    { header: '0', expected: undefined }, // zero -> undefined
    { header: '999999999', expected: 86_400 }, // clamped to RETRY_AFTER_MAX_SEC
  ];
  for (const { header, expected } of cases) {
    const mock = await withMockServer((req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': header });
      res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'x' } }));
    });
    try {
      const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
      await assert.rejects(() => api.reissueKey('tok-1', { label: 'x' }), (err) => {
        assert.equal(err.retryAfterSec, expected, `header=${header} must normalize to ${expected}`);
        return true;
      });
    } finally {
      await mock.close();
    }
  }
});

test('R4-5: account_disabled / rate_limited are NOT returned from #5 provision-bt or GET #7 (server contract: #7b-only, no dedicated branch elsewhere) — unmatched code falls to unknown_error via extractErrorCode, generic path still throws with the raw status', async () => {
  // #7b-only per spec — #5 / GET #7 have no dedicated account_disabled/rate_limited
  // branch. A server that (incorrectly) returned either code there would still be
  // normalized to 'unknown_error' by extractErrorCode's allowlist... except these
  // two codes ARE in KNOWN_API_ERROR_CODES now, so they pass through verbatim but
  // hit the generic catch-all throw (no dedicated message) on #5 / GET #7.
  const mock5 = await withMockServer((req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'account_disabled', message: 'x' } }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock5.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'x - initial' }), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'account_disabled');
      assert.match(err.message, /provision-bt が失敗しました/);
      return true;
    });
  } finally {
    await mock5.close();
  }
});

// ---- 0.7.0: /me/rt-apikey (spec §1.5 — confirmed 2026-10-02) -----------------

function rtApi(apiBase) {
  return createTradeosApi({ apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 4000 });
}

test('RT GET /me/rt-apikey: 200 -> metadata only (unknown fields dropped), Bearer sent', async () => {
  let seen = null;
  const m = await withMockServer((req, res) => {
    seen = { method: req.method, url: req.url, auth: req.headers.authorization };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([{ key_id: 'a'.repeat(32), label: 'pc', created_at: 'x', last_used_at: null, api_key: 'LEAK' }]));
  });
  try {
    const list = await rtApi(m.apiBase).listRtKeys('tok');
    assert.deepEqual(seen, { method: 'GET', url: '/api/v1/me/rt-apikey', auth: 'Bearer tok' });
    assert.deepEqual(list, [{ key_id: 'a'.repeat(32), label: 'pc', created_at: 'x', last_used_at: null }]);
  } finally {
    await m.close();
  }
});

for (const [label, status, code, expectCode] of [
  ['404 not_linked', 404, 'not_linked', 'not_linked'],
  ['404 without a code defaults to not_linked', 404, undefined, 'not_linked'],
  ['503 backend_not_linkable', 503, 'backend_not_linkable', 'backend_not_linkable'],
  ['403 entitlement_inactive', 403, 'entitlement_inactive', 'entitlement_inactive'],
  ['409 rekeying', 409, 'rekeying', 'rekeying'],
  ['an unknown code is normalized', 500, 'something_new', 'unknown_error'],
]) {
  test(`RT GET ${label}`, async () => {
    const m = await withMockServer((req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(code ? { error: { code, message: 'SERVER-TEXT' } } : {}));
    });
    try {
      await assert.rejects(rtApi(m.apiBase).listRtKeys('tok'), (e) => {
        assert.equal(e.status, status);
        assert.equal(e.code, expectCode);
        assert.doesNotMatch(e.message, /SERVER-TEXT/);
        return true;
      });
    } finally {
      await m.close();
    }
  });
}

test('RT POST /me/rt-apikey: label required, key_id optional, 201 returns the raw key once', async () => {
  const bodies = [];
  const m = await withMockServer((req, res, body) => {
    bodies.push({ method: req.method, url: req.url, body });
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ api_key: 'raw-rt', key_id: 'b'.repeat(32) }));
  });
  try {
    const api = rtApi(m.apiBase);
    await assert.rejects(api.reissueRtKey('tok', { label: '' }), /label is required/);
    const r = await api.reissueRtKey('tok', { label: 'pc' });
    assert.deepEqual(r, { status: 201, api_key: 'raw-rt', key_id: 'b'.repeat(32) });
    await api.reissueRtKey('tok', { key_id: ' ' + 'c'.repeat(32) + ' ', label: 'pc' });
    assert.deepEqual(bodies[0], { method: 'POST', url: '/api/v1/me/rt-apikey', body: { label: 'pc' } });
    assert.deepEqual(bodies[1].body, { key_id: 'c'.repeat(32), label: 'pc' });
  } finally {
    await m.close();
  }
});

for (const [label, status, code, headers, check] of [
  ['400 key_id_required', 400, 'key_id_required', {}, (e) => e.code === 'key_id_required'],
  ['404 key_not_found', 404, 'key_not_found', {}, (e) => e.code === 'key_not_found'],
  ['403 entitlement_inactive', 403, 'entitlement_inactive', {}, (e) => e.code === 'entitlement_inactive'],
  ['409 account_disabled', 409, 'account_disabled', {}, (e) => e.code === 'account_disabled'],
  ['429 rate_limited with Retry-After', 429, 'rate_limited', { 'Retry-After': '90' }, (e) => e.code === 'rate_limited' && e.retryAfterSec === 90],
  ['503 backend_not_linkable', 503, 'backend_not_linkable', {}, (e) => e.code === 'backend_not_linkable'],
]) {
  test(`RT POST ${label}`, async () => {
    const m = await withMockServer((req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify({ error: { code, message: 'SERVER-TEXT' } }));
    });
    try {
      await assert.rejects(rtApi(m.apiBase).reissueRtKey('tok', { label: 'pc' }), (e) => {
        assert.equal(e.status, status);
        assert.ok(check(e), `unexpected ${e.code}/${e.retryAfterSec}`);
        assert.doesNotMatch(e.message, /SERVER-TEXT/);
        return true;
      });
    } finally {
      await m.close();
    }
  });
}

test('RT DELETE /me/rt-apikey/{key_id}: 204 ok, 404 key_not_found, malformed key_id never reaches the path', async () => {
  const urls = [];
  const m = await withMockServer((req, res) => {
    urls.push(`${req.method} ${req.url}`);
    if (req.url.endsWith('e'.repeat(32))) { res.writeHead(204); res.end(); return; }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'key_not_found' } }));
  });
  try {
    const api = rtApi(m.apiBase);
    assert.deepEqual(await api.revokeRtKey('tok', 'e'.repeat(32)), { status: 204 });
    await assert.rejects(api.revokeRtKey('tok', 'f'.repeat(32)), (e) => e.status === 404 && e.code === 'key_not_found');
    await assert.rejects(api.revokeRtKey('tok', '../../admin'), (e) => e.code === 'MALFORMED');
    assert.deepEqual(urls, [`DELETE /api/v1/me/rt-apikey/${'e'.repeat(32)}`, `DELETE /api/v1/me/rt-apikey/${'f'.repeat(32)}`]);
  } finally {
    await m.close();
  }
});

test('W6: entitlement_inactive and backend_not_linkable are known codes (not normalized to unknown_error) on the BT endpoint too', async () => {
  const m = await withMockServer((req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'entitlement_inactive' } }));
  });
  try {
    await assert.rejects(rtApi(m.apiBase).reissueKey('tok', { label: 'pc' }), (e) => e.code === 'entitlement_inactive');
  } finally {
    await m.close();
  }
});
