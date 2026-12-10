// 0.8.2: with a key on disk, an unreachable BD (status 0 / 502 / 503 / 504)
// must not fail `initialize` with -32603 — it is answered from the same local
// copy used when there is no key. 401 and other refusals are unchanged.
// Traffic goes to a loopback server only (TRADEOS_BD_MCP_URL, OIDC mode).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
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
  jsonrpc: '2.0', id: 7, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
})}\n`;

function makeHome() {
  const home = mkdtempSync(path.join(tmpdir(), 'tradeos-initfb-'));
  mkdirSync(path.join(home, '.tradeos'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'k-test', { mode: 0o600 });
  return home;
}

function drive(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX], {
      env: { ...CLEAN_ENV, HOME: makeHome(), TRADEOS_BD_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out: ${out}`)); }, 15_000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('"id":7')) { clearTimeout(timer); child.kill('SIGTERM'); resolve(out); }
    });
    child.stdin.write(INITIALIZE);
  });
}

async function withServer(status, fn) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(status); res.end('x'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { return await fn(server.address().port); } finally { await new Promise((r) => server.close(r)); }
}

const lastReply = (out) => JSON.parse(out.trim().split('\n').filter((l) => l.includes('"id":7')).pop());

for (const status of [502, 503, 504]) {
  test(`initialize is answered from the local copy when BD returns ${status}`, async () => {
    const reply = await withServer(status, (port) => drive(port));
    const r = lastReply(reply);
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(r.result.serverInfo.name, 'tradeos-mcp-client');
    assert.ok(r.result.instructions && r.result.instructions.length > 0);
    assert.ok(r.result.capabilities);
    assert.doesNotMatch(JSON.stringify(r), /VPN/);
  });
}

test('initialize is answered from the local copy when BD is unreachable (status 0)', async () => {
  const port = await new Promise((resolve) => {
    const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const r = lastReply(await drive(port));
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.ok(r.result.instructions);
});

for (const status of [401, 403, 404, 500]) {
  test(`initialize is NOT answered locally when BD returns ${status}`, async () => {
    const r = lastReply(await withServer(status, (port) => drive(port)));
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
    assert.equal(r.result, undefined);
  });
}

// 0.8.2 (W3): after answering locally BD is NOT marked initialized; once BD is
// reachable, the next tools/list replays `initialize` to BD first, then relays.
test('after a local initialize, a later tools/list re-sends initialize to BD before relaying', async () => {
  let up = false;
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (!up) { res.writeHead(503); res.end('x'); return; }
      let m = null;
      try { m = JSON.parse(body); } catch { /* not json */ }
      if (m && m.method) seen.push(m.method);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (m && m.id !== undefined) {
        const result = m.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'dummy-bd', version: '0' } }
          : m.method === 'tools/list' ? { tools: [{ name: 'dummy_bd_tool', description: 'd', inputSchema: { type: 'object' } }] } : {};
        res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
      } else res.end('');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [INDEX], {
    env: { ...CLEAN_ENV, HOME: makeHome(), TRADEOS_BD_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    let out = '';
    const waitFor = (needle) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out waiting for ${needle}: ${out}`)), 20_000);
      const check = () => { if (out.includes(needle)) { clearTimeout(t); resolve(); } };
      child.stdout.on('data', check); check();
    });
    child.stdout.on('data', (d) => { out += d; });
    child.stdin.write(INITIALIZE);
    await waitFor('"id":7');
    const first = lastReply(out);
    assert.equal(first.error, undefined, JSON.stringify(first));
    assert.equal(first.result.serverInfo.name, 'tradeos-mcp-client');
    assert.deepEqual(seen, [], 'BD was unreachable, nothing recorded');
    up = true;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' })}\n`);
    await waitFor('"id":8');
    const i = seen.indexOf('initialize');
    const l = seen.indexOf('tools/list');
    assert.ok(i >= 0, `initialize was re-sent to BD: ${JSON.stringify(seen)}`);
    assert.ok(l > i, `tools/list came after initialize: ${JSON.stringify(seen)}`);
    const reply = JSON.parse(out.trim().split('\n').filter((x) => x.includes('"id":8')).pop());
    assert.ok(JSON.stringify(reply).includes('dummy_bd_tool'), JSON.stringify(reply).slice(0, 300));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => server.close(r));
  }
});
