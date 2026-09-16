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

test('T-1: hostname 60 chars -> #5 label <= 64 chars and keeps " - initial"', () => {
  const hostname = 'h'.repeat(60);
  const label = initialLabel(hostname);
  assert.ok(label.length <= 64, `label length ${label.length} must be <= 64`);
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

test('T-4: control characters removed and truncated to 64 code points for #7b label', () => {
  const hostname = '\x00\x01' + 'a'.repeat(100);
  const label = reissueLabel(hostname);
  assert.doesNotMatch(label, /[\x00-\x1f\x7f]/);
  assert.equal(Array.from(label).length, 64);
});

// ---- T-5/T-6: serverDate from #5 --------------------------------------

test('T-5: #5 201 with a Date header -> serverDate is parsed', async () => {
  const mock = await withMockServer((req, res, body) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/me/provision-bt');
    assert.equal(req.headers.authorization, 'Bearer tok-1');
    assert.equal(body.label, 'my-host - initial');
    res.writeHead(201, { 'Content-Type': 'application/json', Date: 'Wed, 09 Sep 2026 12:00:00 GMT' });
    res.end(JSON.stringify({ key_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f91' }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'my-host - initial' });
    assert.equal(r.status, 201);
    assert.equal(r.key_id, 'a1b2c3d4e5f60718293a4b5c6d7e8f91');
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
    res.end(JSON.stringify({ key_id: 'b2c3d4e5f60718293a4b5c6d7e8f90a1' }));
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

// ---- W10: #5 provisionBt 200/201 response-shape validation --------------

test('W10: #5 201 with a missing key_id throws MALFORMED', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'x - initial' }), (err) => {
      assert.equal(err.code, 'MALFORMED');
      return true;
    });
  } finally {
    await mock.close();
  }
});

test('W10: #5 201 with a non-hex32 key_id throws MALFORMED', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ key_id: 'not-a-hex-key-id' }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    await assert.rejects(() => api.provisionBt('tok-1', { label: 'x - initial' }), (err) => {
      assert.equal(err.code, 'MALFORMED');
      return true;
    });
  } finally {
    await mock.close();
  }
});

// ---- D2 v2.2 (2026-09-11): #5 200 no longer carries a bare key_id --------
// ("既に採番済み" now returns the same list shape as GET #7). -------------

test('D2-1: #5 200 with a bare array body succeeds (no key_id required) and normalizes entries like GET #7', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      {
        key_id: 'aaaa1111aaaa1111aaaa1111aaaa1111',
        label: 'laptop',
        created_at: '2026-09-01T00:00:00Z',
        last_used_at: null,
        scope: 'bt-full', // unrecognized field — must be dropped (P-7)
      },
    ]));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'my-host - initial' });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.keys));
    assert.equal(r.keys.length, 1);
    assert.deepEqual(Object.keys(r.keys[0]).sort(), ['created_at', 'key_id', 'label', 'last_used_at'].sort());
    assert.equal(r.keys[0].key_id, 'aaaa1111aaaa1111aaaa1111aaaa1111');
    assert.equal(r.keys[0].label, 'laptop');
  } finally {
    await mock.close();
  }
});

test('D2-2: #5 200 with a {keys:[...]} body succeeds identically to a bare array', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      keys: [{ key_id: 'bbbb2222bbbb2222bbbb2222bbbb2222', label: 'desktop', created_at: '2026-09-02T00:00:00Z', last_used_at: null }],
    }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'my-host - initial' });
    assert.equal(r.status, 200);
    assert.equal(r.keys.length, 1);
    assert.equal(r.keys[0].key_id, 'bbbb2222bbbb2222bbbb2222bbbb2222');
  } finally {
    await mock.close();
  }
});

test('D2-3: #5 200 with an empty array / key_id-less elements never throws MALFORMED (before-fix regression guard)', async () => {
  const mock = await withMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([{ label: 'no-key-id-field', created_at: '2026-09-01T00:00:00Z' }]));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'x - initial' });
    assert.equal(r.status, 200);
    assert.equal(r.keys.length, 1);
    assert.equal(r.keys[0].key_id, undefined);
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

test('D2-6: initialLabel() output validates against the server label regex (parens no longer present)', () => {
  // Approximation of the server's Java regex
  // \A[\p{IsAlphabetic}\p{IsDigit}　 ._-]{1,64}\z using JS \p{L}/\p{N}.
  const SERVER_LABEL_REGEX = /^[\p{L}\p{N}　 ._-]{1,64}$/u;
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
    res.end(JSON.stringify({ key_id: 'cccc3333cccc3333cccc3333cccc3333' }));
  });
  try {
    const api = createTradeosApi({ apiBase: mock.apiBase, userAgent: 'test-ua', connectMs: 2000, totalMs: 2000 });
    const r = await api.provisionBt('tok-1', { label: 'bad(label)' });
    assert.equal(r.status, 201);
    assert.equal(r.key_id, 'cccc3333cccc3333cccc3333cccc3333');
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
