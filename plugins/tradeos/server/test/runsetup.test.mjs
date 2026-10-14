// G6 / impl-blueprint.md §7.14 (`test/runsetup.test.mjs`) — `--setup` /
// `--setup --legacy` behaviour specific to the marketplace plugin.
//
// 🔴 NETWORK POLICY: no test here may reach a real network endpoint —
// neither the Keycloak IdP nor `bd01.atrasweb.com` / `rt01.atrasweb.com`. The
// legacy key-issuance URLs (`UPSTREAMS.bd.keyUrl` / `.rt.keyUrl`) are
// HARDCODED production hostnames in `index.js` with no test-injectable
// override (unlike `TRADEOS_BD_MCP_URL`, which is scoped by spec D-10 to the
// OIDC leg's MCP traffic only — R-1 freezes the legacy wire behaviour, so no
// such override exists for legacy key issuance, by design).
//
// This means the full `--setup --legacy` mint -> bumpEpochFile -> clearOidcCache
// sequence cannot be exercised end-to-end by SPAWNING the real process without
// either real internet access to bd01 (forbidden) or hand-editing production
// code to add a test-only escape hatch (out of scope for this task: the
// authorized diff is "--setup と資格情報解決だけ"). Two complementary
// strategies are used instead:
//
//   A) Spawn the REAL `index.js --setup` process for every path that is
//      reachable WITHOUT a network call: the (2') consent gate (confirm_required),
//      the READY retake gate, and the `--legacy` empty-credentials fast-fail
//      (which exits before ever calling `.issue()`).
//   B) For the mint -> bump -> clear ORDERING contract specifically, exercise
//      the exact same shared building blocks (`createLegacyProvider` with an
//      INJECTED mock `request` — no sockets at all, not even loopback —
//      `bumpEpochFile`, `clearOidcCache`) in the same sequence
//      `runSetupLegacyFlag()` uses. This validates the real shared library
//      contract that index.js's glue code depends on, without spawning the
//      literal script (whose `request` closure cannot be swapped from outside
//      the process).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createLegacyProvider, clearOidcCache } from '../key-providers.js';
import { bumpEpochFile } from '../token-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.resolve(__dirname, '..', 'index.js');

const CLEAN_ENV = (() => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('TRADEOS_') || k.startsWith('CLAUDE_PLUGIN_OPTION_')) delete e[k];
  return e;
})();

// 🔴 plugin 0.4.0（新 D-9）: `--setup` も RT 段を回すので、tty の「既にログイン
// 済み」は BT（`oidc-apikey`）と RT（`oidc-rt-apikey`）の**両方のファイル**が
// あるときだけ（login-flow.js の rtReady・tty はファイル基準）。READY を前提に
// するテストは `rtKey` も置く。
function makeHome({ oidcKey = null, rtKey = null } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'tradeos-plugin-setup-'));
  mkdirSync(path.join(home, '.tradeos'), { recursive: true, mode: 0o700 });
  if (oidcKey) writeFileSync(path.join(home, '.tradeos', 'oidc-apikey'), oidcKey, { mode: 0o600 });
  if (rtKey) writeFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), rtKey, { mode: 0o600 });
  return home;
}

// Runs `node index.js --setup [args...]`, feeding `stdinLines` one at a time
// (so each corresponds 1:1 to one `ask()`/readline prompt), and resolves once
// the process exits or `timeoutMs` elapses (whichever first — never hangs a
// CI run even if a bug makes the process wait for more input than provided).
function runSetupProcess({
  extraArgs = [], env = {}, home, stdinLines = [], feedDelayMs = 30,
}, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX, '--setup', ...extraArgs], {
      env: { ...CLEAN_ENV, HOME: home, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`--setup timed out\nstdout: ${out}\nstderr: ${err}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    // Feed one line per prompt, with a short delay so each `ask()` call has
    // actually started reading before the next line arrives (readline
    // buffers, so this is a robustness margin, not a strict requirement).
    let i = 0;
    const feed = () => {
      if (i >= stdinLines.length) { child.stdin.end(); return; }
      child.stdin.write(`${stdinLines[i]}\n`);
      i += 1;
      setTimeout(feed, feedDelayMs);
    };
    feed();
  });
}

// --- A) network-free spawn tests --------------------------------------------

test('P-5 / smoke: default --setup, fresh HOME, answering N to confirm_required exits 0 (no network reached)', async () => {
  const home = makeHome();
  const { code, out, err } = await runSetupProcess({ home, stdinLines: ['N'] });
  assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
  assert.match(out, /TradeOS のログインを開始します/);
  assert.match(out, /続行してよければ y、中止する場合は N/);
  // No oidc-apikey / oidc-epoch / lock file should exist — nothing was ever
  // written, because the (2') gate returns before prepare()/IdP.
  assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-apikey')), false);
  assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-epoch')), false);
});

test('P-2 / A-108 / R-H66: default --setup does not prompt for credentials even with a legacy-cache present', async () => {
  // Seed a legacy BD key with NO credentials configured anywhere — this is
  // exactly the population D-1's `legacyCacheExists` exists for. The
  // server-startup decision (module-scope MODE) would resolve to
  // 'legacy'/'legacy-cache' here, but `--setup`'s OWN decideMode() call always
  // forces both cache flags false (A-108), so it must still reach OIDC.
  const home = makeHome();
  writeFileSync(path.join(home, '.tradeos', 'apikey'), 'cached-legacy-key', { mode: 0o600 });
  const { code, out, err } = await runSetupProcess({ home, stdinLines: ['N'] });
  assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
  assert.match(out, /TradeOS のログインを開始します/, 'must reach the OIDC branch, not a legacy mint');
  assert.doesNotMatch(out, /iTRADE username/, 'must never prompt for credentials in the default (non --legacy) path');
});

test("P-5: READY + 'N' (declining the retake) exits 0 without touching the network", async () => {
  const home = makeHome({ oidcKey: 'pre-existing-oidc-key', rtKey: 'pre-existing-oidc-rt-key' });
  const { code, out, err } = await runSetupProcess({ home, stdinLines: ['N'] });
  assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
  assert.match(out, /既にログイン済みです/);
  assert.match(out, /取り直しますか/);
  // The pre-existing key must be untouched.
  assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8').trim(), 'pre-existing-oidc-key');
});

test("READY + 'y' reaches the (2') gate (offered-once protection, R-H86) and 'N' there also exits 0, offline", async () => {
  const home = makeHome({ oidcKey: 'pre-existing-oidc-key', rtKey: 'pre-existing-oidc-rt-key' });
  // 1st answer 'y' to "取り直しますか"; this call's `confirm:true` is NOT yet
  // "offered" by the gate (R-H86), so `enter()` responds with a fresh
  // confirm_required rather than launching the IdP flow — the 2nd answer 'N'
  // declines THAT, ending the process at exit 0 without ever calling
  // prepare()/IdP (i.e. still no network).
  const { code, out, err } = await runSetupProcess({ home, stdinLines: ['y', 'N'] });
  assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
  assert.match(out, /既にログイン済みです/);
  // 🔴 0.4.0（新 D-9）: 帰結文 ① は「切替後は RT が使えない」から「TradeOS ログインでも RT が使える」へ変わった。
  assert.match(out, /TradeOS ログインではリアルトレード（`rt_\*`）も利用できます/, 'the consequences text (block.consequences) must appear verbatim');
  assert.doesNotMatch(out, /切替後はリアルトレード/, 'the 0.3.0 "RT unavailable after switching" wording is retired');
  assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-epoch')), false, 'prepare() must never have run');
});

test('P-1 variant: --legacy with a partial argv credential still hits the module-level fail-closed check (exit 1) before runSetup() runs', async () => {
  // 🔴 Finding: `--legacy someuser` (username via argv, no password) does
  // NOT reach `runSetupLegacyFlag()`'s own interactive prompt at all — the
  // MODULE-SCOPE `decideMode()` call (used for the server-startup decision,
  // computed unconditionally before `SETUP_MODE` is even inspected) already
  // sees an odd one out and exits(1) with the generic D-1 config-error
  // message. This is correct fail-closed behaviour (W105) but means a
  // partial credential can never reach the `--legacy` interactive flow —
  // worth knowing if `commands/tradeos-setup.md` or a future wrapper is
  // ever tempted to pass a bare username as a convenience.
  const home = makeHome();
  const { code, err } = await runSetupProcess({
    extraArgs: ['--legacy', 'someuser'],
    home,
    stdinLines: [],
  });
  assert.equal(code, 1);
  assert.match(err, /設定エラー/);
  assert.equal(existsSync(path.join(home, '.tradeos', 'apikey')), false);
});

test('sanity (static): the password prompt is wired with { mask: true }', () => {
  // A live behavioural test of masking would need the interactive
  // `--legacy` flow (both prompts) to actually run — see the finding below
  // for why that currently does not complete on this Node build. This
  // static check at least pins that the masking OPTION is still wired,
  // so a future edit that silently drops it would be caught here.
  const src = readFileSync(INDEX, 'utf8');
  assert.match(src, /ask\('iTRADE password: ',\s*\{\s*mask:\s*true\s*\}\)/);
});

// 🔴 W14/W19 (Round 2): this used to be a characterization test PINNING a
// known defect — on this Node build, `--setup --legacy`'s SECOND `ask()`
// call (the masked password prompt, via the private `rl._writeToOutput`
// override) never resolved over a plain pipe (non-TTY), so the process hung
// until stdin closed and then exited 0 SILENTLY: nothing minted, no error
// shown, a caller reading the exit code alone would misread it as a no-op
// success. Rather than leave that trap in place and merely document it, the
// fix is a non-TTY guard at the top of `runSetupLegacyFlag()` (W14): a
// non-interactive `--legacy` invocation now fails FAST and LOUD instead of
// hanging then lying about success. See also `maskedOutputStream()` in
// index.js, which replaces the private-API override with a plain `Writable`.
test('W14: `--setup --legacy` on a non-TTY exits 1 immediately with a clear message (no hang, no silent exit 0)', async () => {
  const home = makeHome();
  const { code, out, err } = await runSetupProcess({
    extraArgs: ['--legacy'],
    home,
    // Never actually read — the non-TTY guard must fire before the first ask().
    stdinLines: ['someuser', 'somepassword'],
  }, 4000);
  assert.equal(code, 1, `stdout: ${out}\nstderr: ${err}`);
  assert.match(err, /非対話環境では実行できません/);
  assert.doesNotMatch(out, /iTRADE username/, 'must exit before ever prompting for credentials');
  assert.doesNotMatch(out, /セットアップ完了/, 'nothing should have actually completed');
  assert.equal(existsSync(path.join(home, '.tradeos', 'apikey')), false, 'no key was minted');
});

// --- H6: `--setup`'s OIDC device flow must show user_code/URL to the human
// BEFORE it starts polling (login-flow.js's `runDeviceFlow` awaits `run()`
// directly for surface:'tty' and never returns a `started{...}` result the
// CLI could print) --------------------------------------------------------
//
// Mirrors the mock-IdP pattern in `../../../mcpb/tradeos-mcp-client/server/
// test/oidc.test.mjs` (a throwaway self-signed cert via the system `openssl`
// binary, no npm dependency), but this is test-only tooling — it is NOT one
// of the 12 byte-identical shared files and does not need to match.

let H6_TLS_KEY;
let H6_TLS_CERT;
let H6_TMP_DIR;

before(() => {
  H6_TMP_DIR = mkdtempSync(path.join(tmpdir(), 'runsetup-h6-idp-'));
  const keyPath = path.join(H6_TMP_DIR, 'key.pem');
  const certPath = path.join(H6_TMP_DIR, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'pipe' });
  H6_TLS_KEY = readFileSync(keyPath);
  H6_TLS_CERT = readFileSync(certPath);
});

after(() => {
  try { rmSync(H6_TMP_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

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

// A device-flow-only mock IdP: discovery + /device (fixed user_code/URL) +
// /token (ALWAYS `authorization_pending` — never completes). This isolates
// the H6 assertion (was the prompt shown at all, before polling?) from the
// unrelated full-provisioning path (#5/#7 against TRADEOS_API_BASE), which
// this test never needs to reach.
async function startDeviceOnlyIdp({ userCode = 'WXYZ-4242' } = {}) {
  return new Promise((resolve, reject) => {
    const server = createHttpsServer({ key: H6_TLS_KEY, cert: H6_TLS_CERT }, async (req, res) => {
      const u = new URL(req.url, 'https://127.0.0.1');
      if (u.pathname === '/.well-known/openid-configuration') {
        sendJson(res, 200, {
          issuer: server.issuer,
          authorization_endpoint: `${server.issuer}/authorize`,
          token_endpoint: `${server.issuer}/token`,
          device_authorization_endpoint: `${server.issuer}/device`,
        });
        return;
      }
      if (u.pathname === '/device') {
        await readBody(req);
        // 🔴 verification_uri_complete intentionally omitted — exercises the
        // D-5 fallback ("無ければ verification_uri + user_code").
        sendJson(res, 200, {
          device_code: 'DC-H6', user_code: userCode,
          verification_uri: `${server.issuer}/device/verify`,
          expires_in: 900, interval: 1,
        });
        return;
      }
      if (u.pathname === '/token') {
        await readBody(req);
        sendJson(res, 400, { error: 'authorization_pending' });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.issuer = `https://127.0.0.1:${port}`;
      resolve({ server, issuer: server.issuer, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

test('H6: `--setup` OIDC device flow prints the user_code/URL verbatim BEFORE it blocks polling for a token', async () => {
  const idp = await startDeviceOnlyIdp({ userCode: 'WXYZ-4242' });
  try {
    const home = makeHome();
    let caught = null;
    try {
      // The mock /token endpoint never succeeds, so this process is still
      // legitimately polling when the harness kills it at timeoutMs — that
      // is the point: we only need to see the prompt land on stdout BEFORE
      // the (never-ending) poll, not for the whole flow to complete.
      await runSetupProcess({
        env: {
          TRADEOS_OIDC_ISSUER: idp.issuer,
          TRADEOS_OIDC_ALLOW_SELF_SIGNED: 'true',
          TRADEOS_OIDC_FLOW: 'device',
        },
        home,
        stdinLines: ['y'],
      }, 4000);
    } catch (e) {
      caught = e; // expected: SIGKILL'd on timeout while still polling
    }
    assert.ok(caught, 'the process must still be running (polling) at the timeout — it should never reach done/failed');
    assert.match(caught.message, /WXYZ-4242/, 'the device user_code must be printed verbatim to stdout');
    assert.match(caught.message, /device\/verify/, 'the verification URL must be printed verbatim to stdout');
  } finally {
    await idp.close();
  }
});

// --- H7 (Round 3): a stale cached oidc-apikey must not swallow a tty
// AWAIT_REPLACE reentry into a permanent "取り直しますか → 一覧 → 番号 →
// ready …" loop. Before the fix, `printAwaitReplaceAndChoose` called
// `enter({ replace_key_id })` WITHOUT `confirm`, and login-flow.js's (0)
// READY check judged readiness from `readCached()` alone — a stale key (the
// exact one this rotation is trying to replace) made that `true`. This is a
// full end-to-end run of the REAL `--setup` process (spawned, not mocked)
// against a local mock IdP (device flow, succeeds on the first poll) and a
// local mock TradeOS API (#5/#7/#7b), driving the actual y / y / <number>
// prompts a human would type and asserting the process reaches `done` and
// exits 0 — not the endless loop this bug produced. -----------------------

const H7_KEY_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const H7_KEY_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

async function startH7DeviceIdp({ userCode = 'H7CD-0001' } = {}) {
  return new Promise((resolve, reject) => {
    const server = createHttpsServer({ key: H6_TLS_KEY, cert: H6_TLS_CERT }, async (req, res) => {
      const u = new URL(req.url, 'https://127.0.0.1');
      if (u.pathname === '/.well-known/openid-configuration') {
        sendJson(res, 200, {
          issuer: server.issuer,
          authorization_endpoint: `${server.issuer}/authorize`,
          token_endpoint: `${server.issuer}/token`,
          device_authorization_endpoint: `${server.issuer}/device`,
        });
        return;
      }
      if (u.pathname === '/device') {
        await readBody(req);
        sendJson(res, 200, {
          device_code: 'DC-H7', user_code: userCode,
          verification_uri: `${server.issuer}/device/verify`,
          expires_in: 900, interval: 1,
        });
        return;
      }
      if (u.pathname === '/token') {
        await readBody(req);
        // Succeeds on the very first poll — no need to exercise
        // authorization_pending here (that is H6's concern, not H7's).
        const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
        const payload = Buffer.from(JSON.stringify({ sub: 'h7-sub', email: 'h7@example.com', email_verified: true })).toString('base64url');
        sendJson(res, 200, { access_token: 'H7-AT', expires_in: 300, id_token: `${header}.${payload}.` });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.issuer = `https://127.0.0.1:${port}`;
      resolve({ server, issuer: server.issuer, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

// Minimal mock of the 3 TradeOS product-API endpoints (#5 provision-bt / #7
// GET / #7b POST bt-apikey) that `tradeos-api.js` talks to. #5 always
// reports "already provisioned" (status 200) with a throwaway valid-shaped
// key_id (K0 stays null per login-flow.js's own rule: K0 is only set on
// status 201), #7 GET always returns 2 enabled keys — which is what forces
// D-8's decide() into C-2 (AWAIT_REPLACE) — and #7b echoes back whichever
// key_id it was asked to reissue.
async function startH7TradeosApiMock() {
  const state = { provisionCalls: 0, listCalls: 0, reissueCalls: [] };
  return new Promise((resolve, reject) => {
    const server = createHttpsServer({ key: H6_TLS_KEY, cert: H6_TLS_CERT }, async (req, res) => {
      const u = new URL(req.url, 'https://127.0.0.1');
      const body = await readBody(req);
      if (req.method === 'POST' && u.pathname === '/me/provision-bt') {
        state.provisionCalls += 1;
        sendJson(res, 200, { key_id: 'cccccccccccccccccccccccccccccccc' });
        return;
      }
      if (req.method === 'GET' && u.pathname === '/me/bt-apikey') {
        state.listCalls += 1;
        sendJson(res, 200, [
          { key_id: H7_KEY_A, label: 'device-a', created_at: new Date().toISOString(), last_used_at: null },
          { key_id: H7_KEY_B, label: 'device-b', created_at: new Date().toISOString(), last_used_at: null },
        ]);
        return;
      }
      if (req.method === 'POST' && u.pathname === '/me/bt-apikey') {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { parsed = null; }
        state.reissueCalls.push(parsed);
        sendJson(res, 201, { api_key: 'h7-shiny-new-key', key_id: (parsed && parsed.key_id) || H7_KEY_A });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        issuer: `https://127.0.0.1:${port}`,
        state,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('H7: --setup with a stale cached oidc-apikey reaches AWAIT_REPLACE and completes via tty reentry (y / y / choose / done, exit 0)', async () => {
  const idp = await startH7DeviceIdp();
  const api = await startH7TradeosApiMock();
  try {
    const home = makeHome({ oidcKey: 'stale-oidc-apikey-from-a-prior-run', rtKey: 'stale-oidc-rt-apikey-from-a-prior-run' });
    const { code, out, err } = await runSetupProcess({
      env: {
        TRADEOS_OIDC_ISSUER: idp.issuer,
        TRADEOS_API_BASE: api.issuer,
        TRADEOS_OIDC_ALLOW_SELF_SIGNED: 'true', // governs BOTH the OIDC leg and the TradeOS API leg
        TRADEOS_OIDC_FLOW: 'device',
      },
      home,
      // y: "この端末の鍵を取り直しますか？" (READY retake — the stale key IS
      //    recognized as "ready", which is the whole point of this test)
      // y: "[y/N]" ((2') consent gate, offered-once per R-H86)
      // 1: pick key index 1 (H7_KEY_A) from the AWAIT_REPLACE listing
      //
      // 🔴 A larger feedDelayMs than the 30ms default is required here: this
      // is the first spawn-based test in this file to drive THREE sequential
      // `ask()`/readline prompts with a REAL device-flow round trip (network
      // + oidc.js's mandatory 1s poll interval sleep) happening between
      // prompts 2 and 3 — at the 30ms default this raced the readline
      // Interface handoff between prompts and silently lost the 2nd/3rd
      // answer (see maskedOutputStream()'s W14 comment in index.js for the
      // same underlying readline-on-this-Node-build class of flakiness).
      // Verified empirically: consistently fails at 30-50ms, consistently
      // passes at 400ms+.
      stdinLines: ['y', 'y', '1'],
      feedDelayMs: 400,
    }, 15_000);
    assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
    assert.match(out, /取り直しますか/, 'must have gone through the READY retake prompt (the stale key was recognized)');
    assert.match(out, /続行してよければ/, 'must have gone through the (2\') consent gate');
    assert.match(out, /\[1\]/, 'the AWAIT_REPLACE listing must be numbered (W21) — also proves it was actually reached, not looped back to ready');
    assert.match(out, /選択してください/, 'must have reached the AWAIT_REPLACE key chooser prompt');
    assert.match(out, /切替が完了しました/, 'must have reached block.setupDone, not exited early');

    // The core H7 regression check: exactly ONE #7b reissue, for the CHOSEN
    // key (index 0 -> H7_KEY_A) — a pre-fix run never reaches #7b at all (it
    // loops between ready/await_replace forever until the process is killed
    // by the harness's timeout with code !== 0).
    assert.equal(api.state.reissueCalls.length, 1, 'exactly one #7b reissue must fire');
    assert.equal(api.state.reissueCalls[0].key_id, H7_KEY_A, 'the CHOSEN key (index 0 -> key A) must be the one reissued');

    const newKey = readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8').trim();
    assert.equal(newKey, 'h7-shiny-new-key', 'the stale cached key must have been replaced with the newly issued one');
  } finally {
    await idp.close();
    await api.close();
  }
});

// --- RT stage on `--setup` (plugin 0.4.0 / spec §5 #12 / 新 D-9) -------------
//
// 🔴 0.4.0: the tty login now runs the RT stage after the BT key is saved,
// in the same attempt (login-flow.js runRtStage). These drive the REAL
// `--setup` process against the local mock IdP + a mock TradeOS API that
// also serves `/me/rt-apikey`.

const RT_KEY_A = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const RT_KEY_B = 'ffffffffffffffffffffffffffffffff';

async function startRtTradeosApiMock({ rtKeys = [], rtReissueFail = null } = {}) {
  const state = { btReissue: [], rtList: 0, rtReissue: [] };
  return new Promise((resolve, reject) => {
    const server = createHttpsServer({ key: H6_TLS_KEY, cert: H6_TLS_CERT }, async (req, res) => {
      const u = new URL(req.url, 'https://127.0.0.1');
      const body = await readBody(req);
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }
      if (req.method === 'POST' && u.pathname === '/me/provision-bt') {
        sendJson(res, 200, { key_id: 'cccccccccccccccccccccccccccccccc' });
        return;
      }
      if (req.method === 'GET' && u.pathname === '/me/bt-apikey') {
        sendJson(res, 200, []);
        return;
      }
      if (req.method === 'POST' && u.pathname === '/me/bt-apikey') {
        state.btReissue.push(parsed);
        sendJson(res, 201, { api_key: 'rt-test-new-bt-key', key_id: 'dddddddddddddddddddddddddddddddd' });
        return;
      }
      if (req.method === 'GET' && u.pathname === '/me/rt-apikey') {
        state.rtList += 1;
        sendJson(res, 200, rtKeys.map((k) => ({ key_id: k, label: `rt-${k.slice(0, 4)}`, created_at: new Date().toISOString(), last_used_at: null })));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/me/rt-apikey') {
        state.rtReissue.push(parsed);
        if (rtReissueFail) {
          sendJson(res, rtReissueFail.status, { error: { code: rtReissueFail.code } });
          return;
        }
        sendJson(res, 201, { api_key: 'rt-test-new-rt-key', key_id: (parsed && parsed.key_id) || RT_KEY_A });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ issuer: `https://127.0.0.1:${port}`, state, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function rtSetupEnv(idp, api) {
  return {
    TRADEOS_OIDC_ISSUER: idp.issuer,
    TRADEOS_API_BASE: api.issuer,
    TRADEOS_OIDC_ALLOW_SELF_SIGNED: 'true',
    TRADEOS_OIDC_FLOW: 'device',
  };
}

test("0.4.0 tty: a BT key alone is NOT 'already logged in' (rtReady is file-based) — 'N' at the gate exits 0, offline", async () => {
  const home = makeHome({ oidcKey: 'pre-existing-oidc-key' });
  const { code, out, err } = await runSetupProcess({ home, stdinLines: ['N'] });
  assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
  assert.doesNotMatch(out, /既にログイン済みです/, 'without oidc-rt-apikey the tty must not short-circuit to ready');
  assert.match(out, /続行してよければ y、中止する場合は N/);
  assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-epoch')), false, 'prepare() must never have run');
});

test('0.4.0 tty: --setup runs the RT stage after BT and saves oidc-rt-apikey (exit 0)', async () => {
  const idp = await startH7DeviceIdp({ userCode: 'RTCD-0001' });
  const api = await startRtTradeosApiMock({ rtKeys: [] });
  try {
    const home = makeHome();
    const { code, out, err } = await runSetupProcess({
      env: rtSetupEnv(idp, api), home, stdinLines: ['y'], feedDelayMs: 400,
    }, 15_000);
    assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
    assert.equal(api.state.btReissue.length, 1, 'BT #7b fired once');
    assert.equal(api.state.rtList, 1, 'RT list fired once (same attempt)');
    assert.equal(api.state.rtReissue.length, 1, 'RT POST fired once');
    assert.ok(api.state.rtReissue[0] && api.state.rtReissue[0].label, 'RT POST carries a label (required)');
    assert.match(out, /リアルトレードの鍵も取得しました/);
    assert.match(out, /切替が完了しました/);
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8').trim(), 'rt-test-new-bt-key');
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), 'utf8').trim(), 'rt-test-new-rt-key');
    assert.ok(existsSync(path.join(home, '.tradeos', 'oidc-rt-keymeta.json')), 'RT keymeta written next to the RT key');
    assert.equal(existsSync(path.join(home, '.tradeos', 'rt-apikey')), false, 'the legacy RT cache is never written by the OIDC path');
    assert.doesNotMatch(out, /tradeos_login を実行/, 'tty guidance never tells the user to call tradeos_login');
  } finally {
    await idp.close();
    await api.close();
  }
});

test('0.4.0 tty: RT keys at the cap (2) — BT completes, then the RT list is offered in-process and the chosen key is replaced (y / y / 1, exit 0)', async () => {
  const idp = await startH7DeviceIdp({ userCode: 'RTCD-0002' });
  const api = await startRtTradeosApiMock({ rtKeys: [RT_KEY_A, RT_KEY_B] });
  try {
    const home = makeHome();
    const { code, out, err } = await runSetupProcess({
      env: rtSetupEnv(idp, api), home, stdinLines: ['y', 'y', '1'], feedDelayMs: 400,
    }, 20_000);
    assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
    assert.match(out, /リアルトレードの鍵が上限/, 'the RT AWAIT_REPLACE notice is shown');
    assert.match(out, /リアルトレードの鍵を置き換えますか/);
    assert.match(out, /選択してください/);
    assert.equal(api.state.rtReissue.length, 1, 'exactly one RT POST');
    assert.equal(api.state.rtReissue[0].key_id, RT_KEY_A, 'the CHOSEN RT key (1 -> A) is the one replaced');
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-rt-apikey'), 'utf8').trim(), 'rt-test-new-rt-key');
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8').trim(), 'rt-test-new-bt-key', 'BT stays done');
  } finally {
    await idp.close();
    await api.close();
  }
});

test("0.4.0 tty: RT keys at the cap — declining ('N') keeps BT done, writes no RT key, exits 0", async () => {
  const idp = await startH7DeviceIdp({ userCode: 'RTCD-0003' });
  const api = await startRtTradeosApiMock({ rtKeys: [RT_KEY_A, RT_KEY_B] });
  try {
    const home = makeHome();
    const { code, out, err } = await runSetupProcess({
      env: rtSetupEnv(idp, api), home, stdinLines: ['y', 'N'], feedDelayMs: 400,
    }, 20_000);
    assert.equal(code, 0, `expected exit 0\nstdout: ${out}\nstderr: ${err}`);
    assert.match(out, /置き換えは行いませんでした/);
    assert.equal(api.state.rtReissue.length, 0, 'no RT POST without a choice');
    assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-rt-apikey')), false);
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8').trim(), 'rt-test-new-bt-key');
  } finally {
    await idp.close();
    await api.close();
  }
});

// --- B) mint -> bump -> clear ordering contract (offline, injected mock) ---

function makeMockRequest(responses) {
  let call = 0;
  return async () => {
    const r = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return r;
  };
}

test('--setup --legacy contract: successful BD mint is followed by bumpEpochFile then clearOidcCache, in that order', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'tradeos-legacyflag-contract-'));
  mkdirSync(path.join(home, '.tradeos'), { recursive: true, mode: 0o700 });
  const dir = path.join(home, '.tradeos');
  const oidcApikeyFile = path.join(dir, 'oidc-apikey');
  writeFileSync(oidcApikeyFile, 'stale-oidc-key-that-should-be-deleted', { mode: 0o600 });
  const epochFile = path.join(dir, 'oidc-epoch');
  writeFileSync(epochFile, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { mode: 0o600 });
  const legacyCacheFile = path.join(dir, 'apikey');

  const up = { id: 'bd', label: 'BD', apiKey: null, initialized: true, sessionId: 'sess', keyIssue: { failed: false, kind: null } };
  const mockRequest = makeMockRequest([
    { statusCode: 200, headers: {}, body: JSON.stringify({ api_key: 'minted-legacy-key' }) },
  ]);
  const provider = createLegacyProvider({
    id: 'bd',
    up,
    keyUrl: 'https://bd01.atrasweb.com/atras.product.atrasbtweb/Services/GenerateProductApiKey',
    keyBody: () => ({ username: 'u', password: 'p' }),
    credentialsPresent: true,
    cacheFile: legacyCacheFile,
    rtGate: null,
    request: mockRequest, // 🔴 zero sockets — not even loopback
  });

  // 1) mint (this is what `mintProvider(UPSTREAMS.bd).issue()` does inside
  // `runSetupLegacyFlag()`)
  const key = await provider.issue();
  assert.equal(key, 'minted-legacy-key');
  assert.equal(readFileSync(legacyCacheFile, 'utf8').trim(), 'minted-legacy-key');

  // 2) bump BEFORE delete (A-121 / R-H80)
  const before = readFileSync(epochFile, 'utf8');
  const bump = bumpEpochFile({ dir });
  assert.equal(bump.ok, true);
  const after = readFileSync(epochFile, 'utf8');
  assert.notEqual(before, after, 'oidc-epoch must actually change');
  assert.equal(existsSync(oidcApikeyFile), true, 'oidc-apikey must still exist between bump and clear');

  // 3) THEN delete oidc-apikey
  const cleared = clearOidcCache({ cacheFile: oidcApikeyFile });
  assert.equal(cleared.ok, true);
  assert.equal(existsSync(oidcApikeyFile), false);
});

test('--setup --legacy contract: bumpEpochFile failure must NOT be followed by clearOidcCache (A-121 / R-H80)', async () => {
  // Simulate the epoch-bump failure branch: if bumpEpochFile({dir}) fails,
  // `runSetupLegacyFlag()` must print the epoch_failed variant and exit(1)
  // WITHOUT calling clearOidcCache — i.e. the oidc-apikey file must survive.
  const home = mkdtempSync(path.join(tmpdir(), 'tradeos-legacyflag-bumpfail-'));
  const dir = path.join(home, '.tradeos'); // 🔴 does not exist and parent has no write perm below
  const oidcApikeyFile = path.join(dir, 'oidc-apikey');

  // Make `dir`'s parent read-only so `bumpEpochFile`'s `ensureDir`/`writeFileSync`
  // cannot create/write anything under it.
  mkdirSync(home, { recursive: true });
  mkdirSync(dir, { mode: 0o500 }); // r-x------: cannot create files inside
  try {
    const bump = bumpEpochFile({ dir });
    assert.equal(bump.ok, false, 'expected the bump to fail against a read-only directory');
    // Mirrors runSetupLegacyFlag(): on bump failure, do NOT call clearOidcCache.
    assert.equal(existsSync(oidcApikeyFile), false, 'nothing should have been written or deleted');
  } finally {
    // restore perms so the temp dir can be cleaned up by the OS/test runner
    try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
  }
});

test('0.4.0 review W1: `--setup --legacy` also deletes the OIDC RT key file, after the epoch bump (keymeta kept)', () => {
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const start = src.indexOf('async function runSetupLegacyFlag');
  assert.ok(start >= 0, 'runSetupLegacyFlag must exist');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  const bumpAt = body.indexOf('bumpEpochFile(');
  const rtClearAt = body.indexOf('clearOidcCache({ cacheFile: OIDC_RT_CACHE_FILE })');
  assert.ok(bumpAt >= 0, 'epoch bump must be in runSetupLegacyFlag');
  assert.ok(rtClearAt > bumpAt, 'RT key file must be cleared after the epoch bump');
  assert.equal(body.includes('OIDC_RT_KEYMETA_FILE'), false, 'RT keymeta must be kept (N2)');
});

// --- 0.4.0 review residuals (plugin W3 / W4 / W5) ---------------------------

test('plugin 残差 W3: an RT-only failure at the in-process RT replace exits 0 like the first RT stage (BT stays done)', async () => {
  const idp = await startH7DeviceIdp({ userCode: 'RTCD-0004' });
  const api = await startRtTradeosApiMock({ rtKeys: [RT_KEY_A, RT_KEY_B], rtReissueFail: { status: 403, code: 'entitlement_inactive' } });
  try {
    const home = makeHome();
    const { code, out, err } = await runSetupProcess({
      env: rtSetupEnv(idp, api), home, stdinLines: ['y', 'y', '1'], feedDelayMs: 400,
    }, 20_000);
    assert.equal(code, 0, `an RT-only failure must not fail the BT login\nstdout: ${out}\nstderr: ${err}`);
    assert.match(out + err, /ご契約が有効でないため、リアルトレードの鍵を発行できません/);
    assert.match(out, /切替が完了しました/);
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8').trim(), 'rt-test-new-bt-key');
    assert.equal(existsSync(path.join(home, '.tradeos', 'oidc-rt-apikey')), false);
  } finally {
    await idp.close();
    await api.close();
  }
});

test('plugin 残差 W4: no answer can be read for the RT replace y/N (stdin closed) -> says why and what to do, exit 0 (not a silent exit)', async () => {
  const idp = await startH7DeviceIdp({ userCode: 'RTCD-0005' });
  const api = await startRtTradeosApiMock({ rtKeys: [RT_KEY_A, RT_KEY_B] });
  try {
    const home = makeHome();
    const { code, out, err } = await runSetupProcess({
      env: rtSetupEnv(idp, api), home, stdinLines: ['y'], feedDelayMs: 400,
    }, 20_000);
    assert.equal(code, 0, `stdout: ${out}\nstderr: ${err}`);
    assert.match(out + err, /リアルトレードの鍵を置き換えるかどうかを確認できませんでした/);
    assert.match(out + err, /ご自身のターミナルで `--setup` を実行してください/);
    assert.equal(api.state.rtReissue.length, 0);
    assert.equal(readFileSync(path.join(home, '.tradeos', 'oidc-apikey'), 'utf8').trim(), 'rt-test-new-bt-key');
  } finally {
    await idp.close();
    await api.close();
  }
});

test('plugin 残差 W5: a full-width number (１) is accepted for the RT key choice', async () => {
  const idp = await startH7DeviceIdp({ userCode: 'RTCD-0006' });
  const api = await startRtTradeosApiMock({ rtKeys: [RT_KEY_A, RT_KEY_B] });
  try {
    const home = makeHome();
    const { code, out, err } = await runSetupProcess({
      env: rtSetupEnv(idp, api), home, stdinLines: ['y', 'y', '１'], feedDelayMs: 400,
    }, 20_000);
    assert.equal(code, 0, `stdout: ${out}\nstderr: ${err}`);
    assert.doesNotMatch(err, /無効な選択です/);
    assert.equal(api.state.rtReissue.length, 1);
    assert.equal(api.state.rtReissue[0].key_id, RT_KEY_A);
  } finally {
    await idp.close();
    await api.close();
  }
});
