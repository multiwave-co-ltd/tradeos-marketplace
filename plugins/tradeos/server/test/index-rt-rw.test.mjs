// 0.8.0 — the 3rd upstream RT-RW (`/mcp/jp-rw`) as wired in index.js.
//
// 🔴 These spawn the REAL index.js against ONE loopback server that serves
// both `/rt` (RT read) and `/rw` (RT write) via TRADEOS_RT_MCP_URL /
// TRADEOS_RT_RW_MCP_URL. Nothing reaches the network; BD has no key and is
// answered from the static bundle.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { RT_TOOLS_FALLBACK } from '../rt-tools.js';
import { RT_RW_TOOLS } from '../rt-rw-tools.js';
import { isRwToolName, filterRwCollisions, rewriteEntitlementDenial, rwToolErrorText } from '../rt-rw.js';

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
    // complete lines only — a large tools/list arrives in several chunks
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


const call = (id, name) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { sbid: 'B1' } } });
const LIST = (id) => ({ jsonrpc: '2.0', id, method: 'tools/list' });

// rw: 'ok' | 403 | 401 | ((msg, res) => void) for tools/call. The RW leg's
// tools/list returns RT_RW_TOOLS (+ `rwExtra`).
async function withServers({ rw = 'ok', rwExtra = [], rtExtra = [], rtExtraFromList = 1, rtExtraUntilList = Infinity, rwListFailFrom = Infinity, onRwCall, rtCall401 = false } = {}, fn) {
  const seen = [];
  let rtLists = 0;
  let rwLists = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      const leg = req.url.startsWith('/rw') ? 'rw' : 'rt';
      seen.push({ leg, method: msg.method, name: msg.params?.name, auth: req.headers.authorization });
      if (leg === 'rw' && (rw === 403 || rw === 401)) {
        res.writeHead(rw, { 'Content-Type': 'application/json' });
        res.end('{"error":"denied"}');
        return;
      }
      if (leg === 'rt' && rtCall401 && msg.method === 'tools/call') { res.writeHead(401); res.end('nope'); return; }
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      const reply = (result) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `${leg}-sess` });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      };
      if (msg.method === 'initialize') return reply({ serverInfo: { name: `fake-${leg}`, version: '1' } });
      if (msg.method === 'tools/list') {
        if (leg === 'rw' && (rwLists += 1) >= rwListFailFrom) { res.writeHead(500); res.end('down'); return; }
        return reply({ tools: leg === 'rw' ? [...RT_RW_TOOLS, ...rwExtra] : [...RT_TOOLS_FALLBACK, ...(((rtLists += 1) >= rtExtraFromList && rtLists <= rtExtraUntilList) ? rtExtra : [])] });
      }
      if (leg === 'rw' && onRwCall) return onRwCall(msg, reply, res, req);
      return reply({ content: [{ type: 'text', text: `${leg}:${msg.params?.name}` }] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    return await fn({
      seen,
      env: {
        TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/rt`,
        TRADEOS_RT_RW_MCP_URL: `http://127.0.0.1:${port}/rw`,
      },
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const textOf = (r) => r.result.content[0].text;

test('RT-RW merge: tools/list = BD + RT read + 15 write tools; a colliding write tool is dropped and reported', async () => {
  const dup = { ...RT_TOOLS_FALLBACK[0], description: 'shadow attempt' };
  await withServers({ rwExtra: [dup] }, async ({ env }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies, err } = await converse({ home, env, messages: [INITIALIZE, LIST(2)] });
    const tools = replies.find((r) => r.id === 2).result.tools;
    const names = tools.map((t) => t.name);
    assert.equal(names.length, new Set(names).size, 'duplicate name in merged list');
    for (const t of RT_RW_TOOLS) assert.ok(names.includes(t.name), `missing ${t.name}`);
    for (const t of RT_TOOLS_FALLBACK) assert.ok(names.includes(t.name), `missing ${t.name}`);
    const kept = tools.find((t) => t.name === dup.name);
    assert.notEqual(kept.description, 'shadow attempt', 'RT read must win over a colliding write tool');
    assert.match(err, new RegExp(`RT-RW tool name collision — dropped: ${dup.name}`));
  });
});

test('RT-RW routing: a write tool goes to /rw with the RT key; a read tool still goes to /rt', async () => {
  await withServers({}, async ({ env, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({
      home, env, messages: [INITIALIZE, call(2, 'rt_emergency_stop'), call(3, 'rt_get_money')],
    });
    assert.equal(textOf(replies.find((r) => r.id === 2)), 'rw:rt_emergency_stop');
    assert.equal(textOf(replies.find((r) => r.id === 3)), 'rt:rt_get_money');
    const rwCall = seen.find((s) => s.leg === 'rw' && s.method === 'tools/call');
    assert.equal(rwCall.auth, 'Bearer rt-key-1');
    assert.ok(!seen.some((s) => s.leg === 'rt' && s.name === 'rt_emergency_stop'));
  });
});

for (const [label, rw, re] of [
  ['403 (outside the allowlist)', 403, /まだご利用いただけません/],
  ['401', 401, /認証が通りませんでした/],
]) {
  test(`RT-RW ${label}: write tools vanish, RT read keeps working, the RT key is kept, a write call explains`, async () => {
    await withServers({ rw }, async ({ env }) => {
      const home = makeHome({ rtKey: 'rt-key-1' });
      const { replies } = await converse({
        home, env, messages: [INITIALIZE, LIST(2), call(3, 'rt_get_money'), call(4, 'rt_flatten')],
      });
      const names = replies.find((r) => r.id === 2).result.tools.map((t) => t.name);
      for (const t of RT_RW_TOOLS) assert.ok(!names.includes(t.name), `${t.name} should be omitted`);
      assert.ok(names.includes('rt_get_money'));
      assert.ok(names.includes('run_portfolio_backtest'), 'BD tools must stay');
      assert.equal(textOf(replies.find((r) => r.id === 3)), 'rt:rt_get_money');
      const w = replies.find((r) => r.id === 4);
      assert.equal(w.result.isError, true);
      assert.match(textOf(w), re);
      assert.match(textOf(w), /実行していません/);
      assert.ok(existsSync(path.join(home, '.tradeos', 'oidc-rt-apikey')), 'an RT-RW refusal must not delete the RT key');
    });
  });
}

test('RT-RW unreachable: write tools vanish, RT read keeps working, a write call says it was not executed', async () => {
  await withServers({}, async ({ env }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({
      home,
      env: { ...env, TRADEOS_RT_RW_MCP_URL: 'http://127.0.0.1:9/rw' },
      messages: [INITIALIZE, LIST(2), call(3, 'rt_get_money'), call(4, 'rt_cancel_orders')],
      timeoutMs: 30_000,
    });
    const names = replies.find((r) => r.id === 2).result.tools.map((t) => t.name);
    assert.ok(!names.includes('rt_cancel_orders'));
    assert.equal(textOf(replies.find((r) => r.id === 3)), 'rt:rt_get_money');
    assert.match(textOf(replies.find((r) => r.id === 4)), /接続できませんでした。操作は実行していません/);
  });
});

test('RT-RW entitlement_inactive: the refusal is shown in plain Japanese (what was refused / what still works)', async () => {
  const serverMsg = 'ご利用期間が終了しました。続けてご利用いただくには、TradeOS のプラン選択の画面（https://example/plan）からお申し込みください。';
  await withServers({
    onRwCall: (msg, reply) => reply({
      content: [{ type: 'text', text: `entitlement_inactive: ${serverMsg}` }],
      isError: true,
      structuredContent: { code: 'entitlement_inactive', message: serverMsg },
    }),
  }, async ({ env }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({ home, env, messages: [INITIALIZE, call(2, 'rt_transfer_basket')] });
    const r = replies.find((x) => x.id === 2).result;
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.code, 'entitlement_inactive');
    const t = r.content[0].text;
    assert.match(t, /ご利用期間が終了しているため、この操作は実行していません/);
    assert.match(t, /緊急停止・手仕舞い（建玉の決済）・注文の取消/);
    assert.ok(t.includes(serverMsg), 'the server sentence (with the plan URL) is kept');
    assert.doesNotMatch(t, /^entitlement_inactive:/);
  });
});

test('rt-rw.js: routing rule, collision filter, pass-through of non-entitlement replies, legacy text', () => {
  assert.equal(isRwToolName('rt_emergency_stop'), true);
  assert.equal(isRwToolName('rt_get_money'), false, 'an RT read name never routes to RT-RW');
  assert.equal(isRwToolName('rt_new_server_tool'), false);
  assert.equal(isRwToolName('rt_new_server_tool', new Set(['rt_new_server_tool'])), true);
  assert.equal(isRwToolName('rt_get_money', new Set(['rt_get_money'])), false);
  const { kept, collisions } = filterRwCollisions([{ name: 'a' }, { name: 'b' }], [[{ name: 'b' }]]);
  assert.deepEqual(kept.map((t) => t.name), ['a']);
  assert.deepEqual(collisions, ['b']);
  const plain = { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Allowed 8:30–15:30 JST.' }] } };
  assert.equal(rewriteEntitlementDenial(plain), plain);
  assert.match(rwToolErrorText('RW_LEGACY_MODE', () => 'x'), /TradeOS ログインでご利用いただけます/);
  assert.equal(rwToolErrorText('KEY_AUTH', (k) => `fallback:${k}`), 'fallback:KEY_AUTH');
});

// --- 0.8.0 review H1: the list and the routing use ONE rule ------------------

const sawRwCalls = (seen, name) => seen.filter((s) => s.leg === 'rw' && s.method === 'tools/call' && s.name === name).length;

test('H1 RED: RT read adds a name the write side already advertised -> the call follows the listed (RT read) tool', async () => {
  const shared = { name: 'rt_brand_new_tool', description: 'x', inputSchema: { type: 'object', properties: {} } };
  // 1st tools/list: only RT-RW has it (learned). 2nd: RT read has it too (collision).
  await withServers({ rtExtra: [shared], rwExtra: [shared], rtExtraFromList: 2 }, async ({ env, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({ home, env, messages: [INITIALIZE, LIST(2), LIST(3), call(4, shared.name)] });
    assert.equal(replies.find((r) => r.id === 3).result.tools.filter((t) => t.name === shared.name).length, 1);
    assert.equal(textOf(replies.find((r) => r.id === 4)), `rt:${shared.name}`, 'the call must follow the listed (RT read) tool');
    assert.equal(sawRwCalls(seen, shared.name), 0, 'a colliding name must never reach the write upstream');
  });
});

test('W6a RED: a name once blocked is not listed by the write side again, and its call stays on RT read', async () => {
  const shared = { name: 'rt_brand_new_tool', description: 'x', inputSchema: { type: 'object', properties: {} } };
  // list1: RT read + RW both have it (blocked). list2: RT read drops it, RW still has it.
  await withServers({ rtExtra: [shared], rwExtra: [shared], rtExtraUntilList: 1 }, async ({ env, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({ home, env, messages: [INITIALIZE, LIST(2), LIST(3), call(4, shared.name)] });
    assert.equal(replies.find((r) => r.id === 3).result.tools.filter((t) => t.name === shared.name).length, 0, 'blocked name must not be listed from the write side');
    assert.equal(sawRwCalls(seen, shared.name), 0);
  });
});

test('W6b RED: learned name later added by RT read while the write list fails -> the call goes to RT read', async () => {
  const shared = { name: 'rt_brand_new_tool', description: 'x', inputSchema: { type: 'object', properties: {} } };
  await withServers({ rtExtra: [shared], rwExtra: [shared], rtExtraFromList: 2, rwListFailFrom: 2 }, async ({ env, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({ home, env, messages: [INITIALIZE, LIST(2), LIST(3), call(4, shared.name)] });
    assert.equal(textOf(replies.find((r) => r.id === 4)), `rt:${shared.name}`);
    assert.equal(sawRwCalls(seen, shared.name), 0, 'a name RT read lists must never reach the write upstream');
  });
});

test('W3-1: connection dropped after the write was sent -> "may have been executed", no resend', async () => {
  await withServers({
    onRwCall: (msg, reply, res) => { res.socket.destroy(); },
  }, async ({ env, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({ home, env, messages: [INITIALIZE, call(2, 'rt_flatten')] });
    const r = replies.find((x) => x.id === 2).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /実行されている可能性/);
    assert.equal(sawRwCalls(seen, 'rt_flatten'), 1, 'must not be resent');
  });
});

test('W3-2: unknown-session 404 on a write call -> re-init and exactly one resend', async () => {
  let n = 0;
  await withServers({
    onRwCall: (msg, reply, res) => {
      n += 1;
      if (n === 1) { res.writeHead(404); res.end(); return undefined; }
      return reply({ content: [{ type: 'text', text: 'rw:done' }] });
    },
  }, async ({ env, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-1' });
    const { replies } = await converse({ home, env, messages: [INITIALIZE, call(2, 'rt_cancel_orders')] });
    assert.equal(textOf(replies.find((x) => x.id === 2)), 'rw:done');
    assert.equal(sawRwCalls(seen, 'rt_cancel_orders'), 2, 'one 404 + exactly one resend');
  });
});

test('W3-3: legacy (username/password) mode: a write tool answers with guidance and nothing is sent to RT-RW', async () => {
  await withServers({}, async ({ env, seen }) => {
    const home = makeHome();
    const { replies } = await converse({
      home,
      // no network: https is stubbed out so the legacy start-up key issuance cannot leave the machine
      env: {
        ...env,
        TRADEOS_USERNAME: 'u',
        TRADEOS_PASSWORD: 'p',
        NODE_OPTIONS: '--import=data:text/javascript,import%20h%20from%20%27node:https%27;h.request=()=>{throw%20new%20Error(%27blocked%27)}',
      },
      messages: [INITIALIZE, call(2, 'rt_emergency_stop')],
    });
    const r = replies.find((x) => x.id === 2).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /従来方式.*使えません/);
    assert.ok(!seen.some((s) => s.leg === 'rw'));
  });
});

test('0.8.0 401 coupling: an RT read 401 removes the shared RT key, so the next write call is not sent to RT-RW', async () => {
  await withServers({ rtCall401: true }, async ({ env, seen }) => {
    const home = makeHome({ rtKey: 'rt-key-dead' });
    const { replies } = await converse({
      home, env, messages: [INITIALIZE, LIST(2), call(3, 'rt_get_money'), call(4, 'rt_flatten')],
    });
    assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-rt-apikey')), false, 'the RT 401 removed the shared key');
    const w = replies.find((r) => r.id === 4).result;
    assert.equal(w.isError, true);
    assert.ok(!seen.some((s) => s.leg === 'rw' && s.method === 'tools/call'), 'no write call may reach RT-RW without a key');
  });
});

test('0.8.0 no GET: every request to every upstream is a Bearer POST (no listening stream is opened)', async () => {
  const methods = [];
  const server = createServer((req, res) => {
    methods.push(req.method);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      const result = msg.method === 'tools/list' ? { tools: [] } : msg.method === 'initialize' ? { serverInfo: { name: 'f', version: '1' } } : { content: [{ type: 'text', text: 'ok' }] };
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const home = makeHome({ rtKey: 'rt-key-1' });
    await converse({
      home,
      env: { TRADEOS_RT_MCP_URL: `http://127.0.0.1:${port}/rt`, TRADEOS_RT_RW_MCP_URL: `http://127.0.0.1:${port}/rw` },
      messages: [INITIALIZE, LIST(2), call(3, 'rt_get_money'), call(4, 'rt_flatten')],
    });
    assert.ok(methods.length > 0);
    assert.deepEqual([...new Set(methods)], ['POST']);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
