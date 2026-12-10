// 0.7.0 — the OIDC RT upstream as wired in index.js (spec §1.5 / D-9 / D-15 /
// §5 #12 W1 / W-N1 / W-N2).
//
// 🔴 These spawn the REAL index.js. Nothing here reaches the network: the RT
// leg is pointed at a loopback server via TRADEOS_RT_MCP_URL (OIDC-only by
// design), and the BD leg has no key, so it is answered locally (NEEDS_LOGIN)
// and never dials out.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { RT_TOOLS_FALLBACK } from '../rt-tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.resolve(__dirname, '..', 'index.js');

const CLEAN_ENV = (() => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('TRADEOS_')) delete e[k];
  return e;
})();

function makeHome({ rtKey = null, rtKeymeta = null, bdKey = null } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'tradeos-rt-oidc-'));
  mkdirSync(path.join(home, '.tradeos'), { recursive: true, mode: 0o700 });
  if (rtKey) writeFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), rtKey, { mode: 0o600 });
  if (rtKeymeta) writeFileSync(path.join(home, '.tradeos', 'oidc-rt-keymeta.json'), JSON.stringify(rtKeymeta), { mode: 0o600 });
  if (bdKey) writeFileSync(path.join(home, '.tradeos', 'oidc-apikey'), bdKey, { mode: 0o600 });
  return home;
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rt-oidc', version: '1' } },
};

// Sends `messages` one at a time, waiting for each request's reply (by id)
// before sending the next. Returns every stdout JSON line and stderr.
function converse({ home, env = {}, messages, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX], {
      env: { ...CLEAN_ENV, HOME: home, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let idx = 0;
    let waitingFor = null;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out\nstdout: ${out}\nstderr: ${err}`));
    }, timeoutMs);
    // 0.8.2: tools/list is now > 64KB, so stdout can arrive mid-line — only parse complete lines.
    const replies = () => out.split('\n').slice(0, -1).filter(Boolean).map((l) => JSON.parse(l));
    const finish = () => {
      clearTimeout(timer);
      child.kill('SIGTERM');
      resolve({ replies: replies(), err });
    };
    const pump = () => {
      if (waitingFor != null && !replies().some((r) => r.id === waitingFor)) return;
      waitingFor = null;
      while (idx < messages.length) {
        const m = messages[idx];
        idx += 1;
        child.stdin.write(`${JSON.stringify(m)}\n`);
        if (m.id !== undefined) {
          waitingFor = m.id;
          return;
        }
      }
      finish();
    };
    child.stdout.on('data', (d) => { out += d; pump(); });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    pump();
  });
}

function rtCall(id, name = 'rt_get_open_positions') {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } };
}

async function withRtServer(onToolCall, fn) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, auth: req.headers.authorization });
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'rt-sess' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-rt', version: '1' } } }));
        return;
      }
      onToolCall(msg, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn({ port: server.address().port, seen });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('W1 ①②: no RT key yet — tools/list still shows the RT tools; an rt_ call explains how to get the key', async () => {
  const home = makeHome();
  const { replies, err } = await converse({
    home,
    messages: [INITIALIZE, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, rtCall(3)],
  });
  const list = replies.find((r) => r.id === 2);
  const names = list.result.tools.map((t) => t.name);
  for (const t of RT_TOOLS_FALLBACK) assert.ok(names.includes(t.name), `missing ${t.name}`);
  const call = replies.find((r) => r.id === 3);
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /`tradeos_login` を実行すると RT の鍵を取得します/);
  assert.doesNotMatch(call.result.content[0].text, /従来方式/, 'the 0.6.0 "legacy only" text is retired');
  assert.doesNotMatch(err, /AUTH_MODE_OIDC/);
});

test('W1 ②: with an RT key, an rt_ call is forwarded to the RT mcp with the OIDC RT key', async () => {
  await withRtServer((msg, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'positions: 0' }] } }));
  }, async ({ port, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    writeFileSync(path.join(home, '.tradeos', 'rt-apikey'), 'legacy-rt-key', { mode: 0o600 });
    const { replies } = await converse({
      home,
      env: { TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      messages: [INITIALIZE, rtCall(5)],
    });
    const call = replies.find((r) => r.id === 5);
    assert.equal(call.result.content[0].text, 'positions: 0');
    assert.ok(seen.length >= 2);
    for (const s of seen) assert.equal(s.auth, 'Bearer rt-key-1', 'only the OIDC RT key is ever sent (never the legacy rt-apikey)');
  });
});

test('§1.5 / R-4: an HTTP 200 isError result and a JSON-RPC error from the RT mcp are passed through verbatim', async () => {
  let n = 0;
  await withRtServer((msg, res) => {
    n += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (n === 1) {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'code=entitlement_inactive' }], isError: true } }));
    } else {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad params from rt' } }));
    }
  }, async ({ port }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({
      home,
      env: { TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      messages: [INITIALIZE, rtCall(6), rtCall(7)],
    });
    const a = replies.find((r) => r.id === 6);
    assert.equal(a.result.isError, true);
    assert.equal(a.result.content[0].text, 'code=entitlement_inactive');
    const b = replies.find((r) => r.id === 7);
    assert.deepEqual(b.error, { code: -32602, message: 'bad params from rt' });
  });
});

test('W-N2: an HTTP 403 from the RT mcp never forwards its body; the known code goes to stderr only; the key is kept', async () => {
  await withRtServer((msg, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'entitlement_inactive', message: 'SECRET-BODY-TEXT' } }));
  }, async ({ port, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1', bdKey: null });
    const { replies, err } = await converse({
      home,
      env: { TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      messages: [INITIALIZE, rtCall(8)],
    });
    const call = replies.find((r) => r.id === 8);
    const text = call.result.content[0].text;
    assert.equal(call.result.isError, true);
    assert.doesNotMatch(text, /SECRET-BODY-TEXT/);
    assert.doesNotMatch(text, /entitlement_inactive/, 'the code is not shown to the user (W-N2)');
    assert.match(err, /code=entitlement_inactive/, 'the known code is kept for diagnosis in stderr');
    assert.doesNotMatch(err, /SECRET-BODY-TEXT/);
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), 'utf8'), 'rt-key-1', '403 never deletes the key');
    assert.equal(seen.filter((s) => s.method === 'tools/call').length, 1, '403 is not retried / reissued');
  });
});

test('W1: an RT 401 (OIDC) clears only the RT key, is not reissued, and the next call explains re-login', async () => {
  await withRtServer((msg, res) => {
    res.writeHead(401);
    res.end('nope');
  }, async ({ port }) => {
    const home = makeHome({ rtKey: 'rt-key-dead', bdKey: 'bd-key-kept' });
    // BD has a key, so `initialize` would be forwarded to BD — point BD at a
    // loopback that answers too (never BD01).
    const bd = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const msg = JSON.parse(body);
        if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'bd' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-bd', version: '1' } } }));
      });
    });
    await new Promise((r) => bd.listen(0, '127.0.0.1', r));
    try {
      const { replies } = await converse({
        home,
        env: {
          TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/mcp`,
          TRADEOS_BD_MCP_URL: `http://127.0.0.1:${bd.address().port}/mcp`,
        },
        messages: [INITIALIZE, rtCall(9), rtCall(10), { jsonrpc: '2.0', id: 11, method: 'tools/list' }],
      });
      assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-rt-apikey')), false, 'the dead RT key file is gone');
      assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8'), 'bd-key-kept', 'BT is untouched');
      const second = replies.find((r) => r.id === 10);
      assert.match(second.result.content[0].text, /リアルトレードの鍵が無効になりました/);
      const list = replies.find((r) => r.id === 11);
      const names = list.result.tools.map((t) => t.name);
      assert.ok(names.includes('rt_get_open_positions'), 'RT tools stay visible after the key is gone');
    } finally {
      await new Promise((r) => bd.close(r));
    }
  });
});

test('W1: an RT 401 within the grace window of a just-issued RT key keeps the key (BT rule applied to RT)', async () => {
  await withRtServer((msg, res) => {
    res.writeHead(401);
    res.end('nope');
  }, async ({ port }) => {
    const home = makeHome({ rtKey: 'rt-key-fresh', rtKeymeta: { key_id: 'a'.repeat(32), issued_at: Date.now() } });
    const { replies } = await converse({
      home,
      env: { TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      messages: [INITIALIZE, rtCall(12)],
    });
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), 'utf8'), 'rt-key-fresh');
    const call = replies.find((r) => r.id === 12);
    assert.match(call.result.content[0].text, /接続確認中です/);
  });
});

// 残差 W4: two rt_ calls in flight with the same key K. The first 401 finds a
// newer key K2 on disk and retries with it (K2 is now applied in memory). The
// on-disk file is then removed, so the second (late) 401 for K gets 'clear' —
// but CAS sees that K is no longer the applied key and deletes nothing. That
// late 401 must not be recorded as an RT 'unauthorized' failure.
test('残差 W4: a late RT 401 whose CAS clears nothing is not recorded as unauthorized', async () => {
  const home = makeHome({ rtKey: 'rt-key-old' });
  const rtFile = path.join(home, '.tradeos', 'oidc-rt-apikey');
  const held = new Map(); // auth -> res, for the first two calls
  let releaseSecond = null;
  await withRtServer((msg, res) => {
    if (msg.method !== 'tools/call') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })); return; }
    const okReply = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
    };
    if (msg.id === 20 && held.has('first-sent')) {
      // the retry of #20 with the newer key: remove the file, then let #21's 401 go
      writeFileSync(rtFile, '');
      releaseSecond();
      setTimeout(okReply, 150);
      return;
    }
    if (msg.id === 20) { held.set('first-sent', true); held.set(20, res); }
    if (msg.id === 21) { held.set(21, res); releaseSecond = () => { const r = held.get(21); r.writeHead(401); r.end('nope'); }; }
    if (held.has(20) && held.has(21) && !held.has('released-first')) {
      held.set('released-first', true);
      writeFileSync(rtFile, 'rt-key-newer');
      const r = held.get(20);
      r.writeHead(401);
      r.end('nope');
    }
  }, async ({ port }) => {
    const replies = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [INDEX], {
        env: { ...CLEAN_ENV, HOME: home, TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/mcp` },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out\n${out}\n${err}`)); }, 15_000);
      const parsed = () => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      let stage = 0;
      child.stdout.on('data', (d) => {
        out += d;
        const ids = new Set(parsed().map((r) => r.id));
        if (stage === 0 && ids.has(1)) {
          stage = 1;
          child.stdin.write(`${JSON.stringify(rtCall(20))}\n${JSON.stringify(rtCall(21))}\n`);
        } else if (stage === 1 && ids.has(20) && ids.has(21)) {
          stage = 2;
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'tradeos_auth_status', arguments: {} } })}\n`);
        } else if (stage === 2 && ids.has(22)) {
          clearTimeout(timer);
          child.kill('SIGTERM');
          resolve(parsed());
        }
      });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
    });
    const first = replies.find((r) => r.id === 20);
    assert.equal(first.result.content[0].text, 'ok', 'the first call succeeded with the newer key');
    const status = replies.find((r) => r.id === 22).result.content[0].text;
    assert.doesNotMatch(status, /rt_last_failure=/, `no RT failure recorded:\n${status}`);
  });
});
