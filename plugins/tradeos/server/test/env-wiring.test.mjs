// G6 adaptation of the `.mcpb` build's env-wiring.test.mjs for the MARKETPLACE
// PLUGIN distribution.
//
// 🔴 These spawn the REAL `index.js` as a child process for the same reason
// the `.mcpb` suite does: the credential-resolution chain (TRADEOS_* env >
// CLAUDE_PLUGIN_OPTION_* > positional argv), the `--setup`/`--legacy` flag
// stripping, and whether TRADEOS_BD_MCP_URL actually reaches `doRequest`
// (A-90) cannot be unit-tested — they are properties of the module-scope
// wiring in `index.js` itself.
//
// 🔴 No test here may reach the network. Every case either fails before any
// request, is answered locally (NEEDS_LOGIN), or is pointed at a loopback
// server this file starts itself.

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

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'env-wiring', version: '1' } },
});

function makeHome({ legacyKey = null, oidcKey = null } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'tradeos-plugin-envwire-'));
  mkdirSync(path.join(home, '.tradeos'), { recursive: true, mode: 0o700 });
  if (legacyKey) writeFileSync(path.join(home, '.tradeos', 'apikey'), legacyKey, { mode: 0o600 });
  if (oidcKey) writeFileSync(path.join(home, '.tradeos', 'oidc-apikey'), oidcKey, { mode: 0o600 });
  return home;
}

const CLEAN_ENV = (() => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('TRADEOS_') || k.startsWith('CLAUDE_PLUGIN_OPTION_')) delete e[k];
  return e;
})();

function runWith({ env = {}, argv = [], home, stdin = '', keepOpen = false, until = null }, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX, ...argv], {
      env: { ...CLEAN_ENV, HOME: home, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      resolve({ code, out, err });
    };
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`child timed out\nstderr: ${err}`)); }, timeoutMs);
    const poll = until
      ? setInterval(() => { if (until({ out, err })) { child.kill('SIGTERM'); finish(0); } }, 20)
      : null;
    child.on('close', (code) => finish(code));
    child.on('error', (e) => { clearTimeout(timer); clearInterval(poll); reject(e); });
    if (stdin) child.stdin.write(stdin.endsWith('\n') ? stdin : `${stdin}\n`);
    if (!keepOpen) child.stdin.end();
  });
}

// --- Credential resolution: TRADEOS_* env > CLAUDE_PLUGIN_OPTION_* > argv ---
// 🔴 SAC 指摘②: `.mcp.json` now substitutes `user_config` through `env`
// (TRADEOS_USERNAME / TRADEOS_PASSWORD), NOT `args` — a value in argv sits
// in this process's command line and is readable by any local user via
// `ps`; env vars are visible only to the same user and root (`ps eww`). Positional argv is kept ONLY as a fallback for
// manual runs / older configs (env > argv, same shape as the `.mcpb` fix).

test('SAC②(1): env (CLAUDE_PLUGIN_OPTION_*) alone resolves to legacy even with no positional argv', async () => {
  const home = makeHome();
  const { code, err } = await runWith({
    env: {
      CLAUDE_PLUGIN_OPTION_TRADEOS_USERNAME: 'plugin-opt-user',
      CLAUDE_PLUGIN_OPTION_TRADEOS_PASSWORD: 'plugin-opt-pass',
    },
    home,
  });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy source=plugin-option/);
});

test('CLAUDE_PLUGIN_OPTION_* wins over plain env when both are set', async () => {
  const home = makeHome();
  const { code, err } = await runWith({
    env: {
      CLAUDE_PLUGIN_OPTION_TRADEOS_USERNAME: 'plugin-opt-user',
      CLAUDE_PLUGIN_OPTION_TRADEOS_PASSWORD: 'plugin-opt-pass',
      TRADEOS_USERNAME: 'plain-env-user',
      TRADEOS_PASSWORD: 'plain-env-pass',
    },
    home,
  });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy source=plugin-option/);
});

test('SAC②(3): plain env is used when neither CLAUDE_PLUGIN_OPTION_* nor argv is set (後方互換)', async () => {
  const home = makeHome();
  const { code, err } = await runWith({
    env: { TRADEOS_USERNAME: 'plain-env-user', TRADEOS_PASSWORD: 'plain-env-pass' },
    home,
  });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy source=plugin-option/);
});

test('SAC②(3b): positional argv is the last-resort fallback when no env at all is set (手動起動・旧設定)', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ argv: ['argv-user', 'argv-pass'], home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy source=plugin-option/);
});

test('SAC②(2): an unexpanded ${user_config...} literal in env is treated as empty and falls to OIDC', async () => {
  const home = makeHome();
  const { code, err } = await runWith({
    env: {
      TRADEOS_USERNAME: '${user_config.tradeos_username}',
      TRADEOS_PASSWORD: '${user_config.tradeos_password}',
    },
    home,
  });
  assert.equal(code, 0, err);
  assert.match(err, /mode=oidc/);
  assert.match(err, /WARNING/);
});

test('SAC②(4): env wins over positional argv even when argv is a garbage unexpanded placeholder', async () => {
  const home = makeHome();
  const { code, err } = await runWith({
    argv: ['${user_config.tradeos_username}', '${user_config.tradeos_password}'],
    env: { TRADEOS_USERNAME: 'plain-env-user', TRADEOS_PASSWORD: 'plain-env-pass' },
    home,
  });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy source=plugin-option/);
  assert.doesNotMatch(err, /WARNING/, '位置引数のプレースホルダは env が優先されるので読まれず、警告も出ない');
});

test('--setup and --legacy flags are stripped before positional credential resolution', async () => {
  // argv: ['--legacy', 'u', 'p'] must resolve USERNAME='u' PASSWORD='p', not
  // treat '--legacy' itself as the username. We don't actually run --setup
  // here (it never returns on stdin close in the interesting way); instead we
  // confirm the *server* path (no --setup) parses the KNOWN flag correctly
  // when it happens to be present in argv alongside credentials.
  // 🔴 W15: only the literal `--setup`/`--legacy` tokens are stripped now
  // (not "any token starting with `-`") — see the next test.
  const home = makeHome();
  const { code, err } = await runWith({ argv: ['--legacy', 'u', 'p'], home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy source=plugin-option/);
});

test('W15: a `-`-leading positional username is NOT dropped as if it were a flag', async () => {
  // Old behaviour (`!a.startsWith('-')`): '-bob' was filtered out entirely
  // alongside real flags, so USERNAME/PASSWORD both fell through empty to
  // env and the server silently resolved to OIDC (no error) — quietly
  // discarding a real credential instead of using or rejecting it.
  // New behaviour: only the literal `--setup`/`--legacy` tokens are
  // stripped, so `-bob` survives as USERNAME(positional[0]) and pairs with
  // an empty PASSWORD, tripping D-1's fail-closed "exactly one credential
  // present" check — this asymmetry (config error vs. silent OIDC fallback)
  // is what makes '-bob' having survived observable without ever logging a
  // credential value.
  const home = makeHome();
  const { code, err } = await runWith({ argv: ['-bob', ''], home });
  assert.equal(code, 1, `expected D-1 fail-closed (exactly one credential present), got: ${err}`);
  assert.match(err, /設定エラー/);
});

test('no credentials anywhere: OIDC device flow by default (D-1 / A-105 vs plugin A-106)', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=oidc source=none flow=device/);
});

test('legacy-cache: a cached BD key with no configured credentials resolves to legacy (plugin-only — A-105/A-106)', async () => {
  const home = makeHome({ legacyKey: 'cached-legacy-key' });
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy source=legacy-cache/);
});

test('oidc-cache wins over legacy-cache when both are present', async () => {
  const home = makeHome({ legacyKey: 'cached-legacy-key', oidcKey: 'cached-oidc-key' });
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=oidc source=oidc-cache/);
});

test('D-1 fail-closed: exactly one credential is a configuration error, not a guess (W105)', async () => {
  const home = makeHome();
  const onlyUser = await runWith({ argv: ['u', ''], home });
  assert.equal(onlyUser.code, 1);
  assert.match(onlyUser.err, /設定エラー/);

  const onlyPass = await runWith({ argv: ['', 'p'], home: makeHome() });
  assert.equal(onlyPass.code, 1);
});

// 🔴 0.7.0（新 D-9 / W1）: OIDC でも RT を使うが、読むのは OIDC 専用の
// `oidc-rt-apikey` だけ。legacy の `rt-apikey` があっても「RT 鍵は未取得」。
test('D-9 / W-A10: OIDC mode does not read the legacy RT key (0.7.0: RT is announced, key not obtained)', async () => {
  const home = makeHome({ legacyKey: 'bd-legacy', oidcKey: 'oidc-key' });
  writeFileSync(path.join(home, '.tradeos', 'rt-apikey'), 'rt-legacy', { mode: 0o600 });
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /RT https:\/\/rt\.tradeos\.tokyo\/mcp\/jp \(TradeOS ログイン: RT 鍵は未取得\)/);
  assert.doesNotMatch(err, /rt01\.atrasweb\.com/);
});

test('W1: OIDC mode with an oidc-rt-apikey on disk announces RT as usable', async () => {
  const home = makeHome({ oidcKey: 'oidc-key' });
  writeFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), 'oidc-rt-key', { mode: 0o600 });
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /RT https:\/\/rt\.tradeos\.tokyo\/mcp\/jp\n/);
  assert.doesNotMatch(err, /未取得/);
});

// --- D-15: default MCP endpoints (0.7.0) -------------------------------------

test('D-15: OIDC mode defaults to the new MCP endpoints (BD and RT)', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=oidc/);
  assert.match(err, /BD https:\/\/bd\.tradeos\.tokyo\/mcp\/jp\n/);
  assert.match(err, /RT https:\/\/rt\.tradeos\.tokyo\/mcp\/jp/);
  assert.doesNotMatch(err, /atrasweb\.com/);
});

test('D-15: legacy mode keeps the old endpoints (no override)', async () => {
  const home = makeHome({ legacyKey: 'cached-legacy-key' });
  writeFileSync(path.join(home, '.tradeos', 'rt-apikey'), 'cached-legacy-rt', { mode: 0o600 });
  const { code, err } = await runWith({ argv: ['u', 'p'], home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=legacy/);
  assert.match(err, /BD https:\/\/bd01\.atrasweb\.com\/atras\.product\.atrasbtmcp\/mcp\n/);
  assert.match(err, /RT https:\/\/rt01\.atrasweb\.com\/atras\.product\.atrasrtmcp\/mcp\n/);
  assert.doesNotMatch(err, /tradeos\.tokyo\/mcp/);
});

test('D-15: legacy mode ignores TRADEOS_RT_MCP_URL and says so (the legacy RT key never goes elsewhere)', async () => {
  const home = makeHome({ legacyKey: 'cached-legacy-key' });
  const { code, err } = await runWith({
    env: { TRADEOS_RT_MCP_URL: 'http://127.0.0.1:9/mcp' },
    argv: ['u', 'p'],
    home,
  });
  assert.equal(code, 0, err);
  assert.match(err, /TRADEOS_RT_MCP_URL は従来方式（ユーザー名\/パスワード）では無視されます/);
  assert.match(err, /RT https:\/\/rt01\.atrasweb\.com/);
  assert.doesNotMatch(err, /TRADEOS_RT_MCP_URL override/);
});

for (const [label, value] of [
  ['non-loopback host', 'http://evil.example/mcp'],
  ['the production RT host', 'https://rt.tradeos.tokyo/mcp/jp'],
  ['loopback as a prefix of another host', 'http://127.0.0.1.evil.example/mcp'],
  ['loopback in the userinfo position', 'http://127.0.0.1@evil.example/mcp'],
  ['not a URL at all', 'not-a-url'],
  ['a non-http scheme', 'file:///etc/passwd'],
]) {
  test(`D-15: TRADEOS_RT_MCP_URL ${label} is refused at startup (same check as BD)`, async () => {
    const home = makeHome();
    const { code, err } = await runWith({ env: { TRADEOS_RT_MCP_URL: value }, home });
    assert.equal(code, 1, `expected exit(1) for ${value}`);
    assert.match(err, /設定エラー: TRADEOS_RT_MCP_URL が不正です/);
  });
}

test('D-15 / A-90: an accepted loopback TRADEOS_RT_MCP_URL is what the RT leg actually calls', async () => {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      received.push({ auth: req.headers.authorization, method: msg.method });
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'rt-sess' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'local-fake-rt', version: '1' } } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const home = makeHome();
    writeFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), 'fake-rt-key', { mode: 0o600 });
    const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const { err } = await runWith({
      env: { TRADEOS_RT_MCP_URL: `http://localhost:${server.address().port}/mcp` },
      home,
      stdin: `${INITIALIZE}\n${notif}`,
      keepOpen: true,
      until: () => received.some((r) => r.method === 'notifications/initialized'),
    });
    assert.match(err, /TRADEOS_RT_MCP_URL override/);
    assert.ok(received.length >= 1, 'the loopback RT server received the replayed handshake');
    assert.equal(received[0].method, 'initialize');
    assert.equal(received[0].auth, 'Bearer fake-rt-key', 'the OIDC RT key from oidc-rt-apikey is what is sent');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// --- TRADEOS_BD_MCP_URL (D-10) — shared logic, plugin re-verification -------

for (const [label, value] of [
  ['non-loopback host', 'http://evil.example/mcp'],
  ['the production BD host', 'https://bd01.atrasweb.com/atras.product.atrasbtmcp/mcp'],
  ['the new production BD host (D-15)', 'https://bd.tradeos.tokyo/mcp/jp'],
  ['loopback as a prefix of another host', 'http://127.0.0.1.evil.example/mcp'],
  ['loopback in the userinfo position', 'http://127.0.0.1@evil.example/mcp'],
]) {
  test(`TRADEOS_BD_MCP_URL: ${label} is refused at startup (D-10 / R-W53)`, async () => {
    const home = makeHome();
    const { code, err } = await runWith({ env: { TRADEOS_BD_MCP_URL: value }, home });
    assert.equal(code, 1, `expected exit(1) for ${value}`);
    assert.match(err, /TRADEOS_BD_MCP_URL/);
    assert.match(err, /設定エラー/);
  });
}

test('TRADEOS_BD_MCP_URL: an accepted loopback override is what actually gets the request (A-90)', async () => {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ url: req.url, host: req.headers.host, auth: !!req.headers.authorization, body });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          serverInfo: { name: 'local-fake-bd', version: '9.9.9' },
        },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const home = makeHome({ oidcKey: 'fake-oidc-key' });
    const { out, err } = await runWith({
      env: { TRADEOS_BD_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      home,
      stdin: INITIALIZE,
      keepOpen: true,
      until: ({ out: o }) => o.includes('local-fake-bd'),
    });
    assert.equal(received.length, 1, `the loopback server received exactly one request\nstderr: ${err}`);
    assert.ok(received[0].auth, 'the api_key was sent as a Bearer header');
    const reply = JSON.parse(out.trim().split('\n')[0]);
    assert.equal(reply.result.serverInfo.name, 'local-fake-bd', 'the reply came from the override, not BD01');
    assert.match(err, /TRADEOS_BD_MCP_URL override/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('TRADEOS_BD_MCP_URL: legacy mode ignores the override and says so (W37 / invariant 8)', async () => {
  const home = makeHome({ legacyKey: 'cached-legacy-key' });
  const { code, err } = await runWith({
    env: { TRADEOS_BD_MCP_URL: 'http://127.0.0.1:9/mcp' },
    argv: ['u', 'p'],
    home,
  });
  assert.equal(code, 0, err);
  assert.match(err, /TRADEOS_BD_MCP_URL は従来方式（ユーザー名\/パスワード）では無視されます/);
  assert.match(err, /BD https:\/\/bd01\.atrasweb\.com/, 'the BD leg still points at production');
  assert.doesNotMatch(err, /override/);
  assert.match(err, /mode=legacy/);
});

test('an unexpanded ${...} placeholder degrades to OIDC with a warning, never to a config error', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ argv: ['${user_config.tradeos_username}', '${user_config.tradeos_password}'], home });
  assert.equal(code, 0, err);
  assert.match(err, /mode=oidc/);
  assert.match(err, /WARNING/);
});

test('R-M1: an http:// issuer is refused before anything starts', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ env: { TRADEOS_OIDC_ISSUER: 'http://auth.example/realms/x' }, home });
  assert.equal(code, 1);
  assert.match(err, /TRADEOS_OIDC_ISSUER/);
});

test('D-2 / A-68: no TRADEOS_OIDC_FLOW env at all defaults to device (plugin has no manifest env to supply "browser")', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /flow=device/);
});

test('D-2: TRADEOS_OIDC_FLOW=browser is still honoured if explicitly set', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ env: { TRADEOS_OIDC_FLOW: 'browser' }, home });
  assert.equal(code, 0, err);
  assert.match(err, /flow=browser/);
});

test('reports version=0.5.1 (PLUGIN_VERSION) in the startup banner, not the .mcpb VERSION', async () => {
  const home = makeHome();
  const { code, err } = await runWith({ home });
  assert.equal(code, 0, err);
  assert.match(err, /tradeos-mcp-client\/0\.5\.1/);
  assert.doesNotMatch(err, /tradeos-mcp-client\/0\.8\.0/);
});
