// W8 — guidance-wiring tests (review-ledger-impl-phaseA.md).
//
// The other test files (login-flow.test.mjs, local-tools.test.mjs, ...) all
// inject a FAKE `guidance(key, surface, params)` that just echoes
// `[key|surface|params]` — that catches structural bugs (wrong kind, wrong
// code, wrong call count) but is blind to the copy layer itself: a call site
// referencing a retired/typo'd key (case.7v), a guidance() call missing a
// required param, or a template whose text silently regressed would all
// still pass every other test in this suite (that IS the C1 defect class).
//
// This file is the only one that:
//   (1) statically extracts every guidance-key literal referenced by the
//       modules that call it, and resolves each one against the REAL
//       auth-guidance.js (both surfaces) — a stray 'case.7v' fails here.
//   (2) drives createLoginFlow() with the REAL guidance() (not a fake) and
//       asserts the actual Japanese copy that would reach a user.
//
// 🔴 Per the review ledger, this file was written and run against the
// PRE-FIX code FIRST (via a throwaway `git worktree` checked out at HEAD,
// before any of the C1/H1/H3/H5 fixes below were applied) to confirm it
// fails on the old code. See the final report for the failure transcript.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { guidance } from '../auth-guidance.js';
import { createLoginFlow } from '../login-flow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(__dirname, '..');

// ---------------------------------------------------------------------------
// Part (1): static extraction of every guidance-key literal, resolved
// against the REAL auth-guidance.js.
// ---------------------------------------------------------------------------

const SOURCE_FILES = ['login-flow.js', 'local-tools.js', 'handshake.js', 'index.js'];
const KEY_LITERAL_RE = /'((?:case|block|entry|aux)\.[A-Za-z0-9]+)'/g;

function extractKeys() {
  const keys = new Set();
  for (const file of SOURCE_FILES) {
    const src = fs.readFileSync(path.join(SERVER_DIR, file), 'utf8');
    for (const m of src.matchAll(KEY_LITERAL_RE)) keys.add(m[1]);
  }
  return keys;
}

test('every guidance key literal referenced by login-flow.js/local-tools.js/handshake.js/index.js resolves in the real auth-guidance.js (both surfaces)', () => {
  const keys = extractKeys();
  assert.ok(keys.size > 20, `sanity: expected many guidance keys, found ${keys.size}`);

  // 🔴 H1: ⑦' must never reappear as its own literal call-site key.
  assert.ok(!keys.has('case.7v'), 'case.7v must not be referenced directly — callers must use case.7 + {variant}');

  for (const key of keys) {
    for (const surface of ['mcp', 'tty']) {
      let text;
      assert.doesNotThrow(() => { text = guidance(key, surface, {}); }, `guidance('${key}', '${surface}') must resolve against the real auth-guidance.js`);
      assert.equal(typeof text, 'string', `guidance('${key}','${surface}') must return a string`);
      assert.ok(text.length > 0, `guidance('${key}','${surface}') must be non-empty`);
    }
  }
});

// ---------------------------------------------------------------------------
// Part (2): behavioral wiring — real guidance() injected into a real
// createLoginFlow(), asserting the actual Japanese copy.
// ---------------------------------------------------------------------------

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function makeTokenStore(clock) {
  let counter = 0;
  let epochFileValue = 'epoch-0';
  let currentAttempt = null;
  let lastDiscardMem = null;
  let lastAuthFailMem = null;

  function begin({ accessToken, expiresIn, sub, email, consented }) {
    if (currentAttempt && !currentAttempt.ended && remaining(currentAttempt) > 0) {
      throw new Error('begin() called while a live attempt exists');
    }
    const attempt = {
      counter,
      epochFileValue,
      deadline: clock.now() + Math.min(Math.max((expiresIn ?? 300) * 1000 - 30_000, 60_000), 300_000),
      tokenTaken: false,
      consented: !!consented,
      ended: false,
      accessToken,
      snapshot: null,
      sub,
      email,
    };
    currentAttempt = attempt;
    return attempt;
  }
  function matchesBaseline(attempt) {
    if (!attempt || attempt.ended) return false;
    return attempt.counter === counter && attempt.epochFileValue === epochFileValue;
  }
  function peek(attempt) {
    if (!attempt || attempt.ended || attempt.tokenTaken) throw new Error('peek: invalid attempt');
    return attempt.accessToken;
  }
  function take(attempt) {
    if (!attempt || attempt.ended || attempt.tokenTaken) throw new Error('take: invalid attempt');
    attempt.tokenTaken = true;
    return attempt.accessToken;
  }
  function discardToken(attempt) { if (attempt) attempt.accessToken = null; }
  function snapshotKeys(attempt, L) { if (attempt) attempt.snapshot = L; }
  function getSnapshot(attempt) { return attempt ? attempt.snapshot : null; }
  function remaining(attempt) { return attempt ? attempt.deadline - clock.now() : 0; }
  function endAttempt(attempt) {
    if (attempt) attempt.ended = true;
    if (currentAttempt === attempt) currentAttempt = null;
  }
  function current() { return currentAttempt; }
  function epochFileExists() { return true; }
  function noteDiscard(attempt, { keyId }) {
    const reason = attempt.counter !== counter ? 'self' : 'other';
    const rec = { at: clock.now(), reason, keyId };
    lastDiscardMem = rec;
    return rec;
  }
  function lastDiscard() { return lastDiscardMem; }
  function noteAuthFailure({ code, at }) { lastAuthFailMem = { code, at }; }
  function lastAuthFailure() { return lastAuthFailMem; }
  function clearAuthFailure() { lastAuthFailMem = null; }
  function invalidate() {
    epochFileValue = `epoch-${crypto.randomBytes(4).toString('hex')}`;
    counter += 1;
    if (currentAttempt) endAttempt(currentAttempt);
    return { ok: true };
  }
  async function prepare() { /* no-op */ }

  return {
    prepare, begin, matchesBaseline, peek, take, discardToken, snapshotKeys, getSnapshot,
    remaining, invalidate, endAttempt, current, epochFileExists, noteDiscard, lastDiscard,
    noteAuthFailure, lastAuthFailure, clearAuthFailure,
  };
}

function makeKeyProvider({ cached = null, keymeta = null } = {}) {
  let _cached = cached;
  let _keymeta = keymeta;
  let _pending = null;
  let _applied = null;
  return {
    hasKey: () => _applied != null,
    readCached: () => _cached,
    writeCached: (k) => { _cached = k; },
    clear: () => { _cached = null; return { ok: true }; },
    applyKey: (k) => { _applied = k; },
    resetKey: () => { _applied = null; },
    keymetaExists: () => _keymeta != null,
    readKeymeta: () => _keymeta,
    pendingGate: () => _pending,
    setPendingGate: (v) => { _pending = v; },
    clearPendingGate: () => { _pending = null; return { ok: true }; },
  };
}

function makeTradeosApi(overrides = {}) {
  const calls = { provisionBt: [], listKeys: [], reissueKey: [] };
  return {
    provisionBt: async (token, opts) => {
      calls.provisionBt.push({ token, opts });
      if (overrides.provisionBt) return overrides.provisionBt(token, opts, calls);
      // 🔴【2026-09-23・台帳 #61 / R3・spec v0.55 §9 G-12】実サーバーの契約に
      // 合わせた既定モック: #5 は 201/200 とも key_id を返さない
      // （tradeos-api.js の provisionBt() 参照）。K0 前提の個別シナリオは各
      // test の apiOverrides.provisionBt で明示的に旧契約形状を再現している。
      return { status: 201, serverDate: new Date(1_700_000_000_000) };
    },
    listKeys: async (token) => {
      calls.listKeys.push({ token });
      if (overrides.listKeys) return overrides.listKeys(token, calls);
      return [];
    },
    reissueKey: async (token, opts) => {
      calls.reissueKey.push({ token, opts });
      if (overrides.reissueKey) return overrides.reissueKey(token, opts, calls);
      return { status: 201, api_key: `key-for-${opts.key_id || 'new'}`, key_id: opts.key_id || 'K0' };
    },
    _calls: calls,
  };
}

function makeOidc(overrides = {}) {
  return {
    startDevice: () => (overrides.startDevice
      ? overrides.startDevice()
      : { device_code: 'dc-1', user_code: 'ABCD-1234', verification_uri: 'https://example.test/device', interval: 5 }),
    pollDevice: async (args) => (overrides.pollDevice
      ? overrides.pollDevice(args)
      : { access_token: 'tok-1', expires_in: 300, sub: 'sub-1', email: 'user@example.com' }),
    startBrowser: () => (overrides.startBrowser ? overrides.startBrowser() : { authUrl: 'https://idp/authorize', waitForToken: async () => null, close: () => {} }),
    launchBrowser: (url) => (overrides.launchBrowser ? overrides.launchBrowser(url) : true),
  };
}

let tmpDirs = [];
function makeTmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-guidance-wiring-'));
  tmpDirs.push(d);
  return d;
}

function cleanupTmpDirs() {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  tmpDirs = [];
}

function buildFlow(overrides = {}) {
  const clock = overrides.clock || makeClock();
  const dir = makeTmpDir();
  const tokenStore = overrides.tokenStore || makeTokenStore(clock);
  const keyProvider = overrides.keyProvider || makeKeyProvider();
  const tradeosApi = overrides.tradeosApi || makeTradeosApi(overrides.apiOverrides);
  const oidc = overrides.oidc || makeOidc(overrides.oidcOverrides);
  const flow = createLoginFlow({
    oidc,
    tradeosApi,
    tokenStore,
    keyProvider,
    guidance, // 🔴 the REAL guidance() — the whole point of this file.
    dir,
    flow: overrides.flow || 'device',
    mode: overrides.mode || 'oidc',
    modeSource: overrides.modeSource || 'none',
    legacyKeyPresent: !!overrides.legacyKeyPresent,
    canReturnToLegacy: !!overrides.canReturnToLegacy,
    hostname: overrides.hostname || 'test-host',
    now: clock.now,
  });
  return { flow, clock, dir, tokenStore, keyProvider, tradeosApi, oidc };
}

test('C1: AWAIT_REPLACE (C-2) message includes the verbatim consent copy, every key_id verbatim, and the - initial hint', async () => {
  const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
  // 🔴 W25: real #7 GET responses carry 32-hex key_ids (tradeos-api.js's #5/
  // #7b response validation enforces that shape; #7 GET's response has no
  // such check, which is exactly why login-flow.js's formatAwaitReplaceKeys
  // falls back to "(invalid)" for anything that doesn't look like one — see
  // the W25 test in login-flow.test.mjs for that fallback itself). Use
  // realistic ids here so this test still exercises the verbatim-display
  // path, not the fallback.
  const list = [
    { key_id: 'aaaa1111aaaa1111aaaa1111aaaa1111', label: 'laptop - initial', created_at: '2026-01-01T00:00:00.000Z', last_used_at: null },
    { key_id: 'bbbb2222bbbb2222bbbb2222bbbb2222', label: 'desktop', created_at: '2026-01-02T00:00:00.000Z', last_used_at: '2026-01-03T00:00:00.000Z' },
  ];
  const { flow } = buildFlow({
    keyProvider: kp,
    apiOverrides: {
      provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
      listKeys: async () => list,
    },
  });
  const res = await flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'await_replace');
  assert.equal(typeof res.message, 'string');

  // 逐語規約文（W26: tty はこの surface 自身の affordance — 番号入力 — を指す。
  // `replace_key_id` は mcp 専用の文言なので tty 側には出ない）
  assert.match(res.message, /そのまま（要約せず）表示/);
  assert.match(res.message, /番号/);
  assert.doesNotMatch(res.message, /replace_key_id/, 'tty has no replace_key_id parameter to reference (W26)');
  // 番号付け（W21）
  assert.match(res.message, /^\[1\]/m);
  assert.match(res.message, /^\[2\]/m);
  // 一覧: 両方の key_id が逐語で
  assert.match(res.message, /aaaa1111aaaa1111aaaa1111aaaa1111/);
  assert.match(res.message, /bbbb2222bbbb2222bbbb2222bbbb2222/);
  // 帰結文
  assert.match(res.message, /取り消せません/);
  // 猶予文（W26: tty は `--setup` を案内する）
  assert.match(res.message, /猶予/);
  assert.match(res.message, /--setup/);
  // - initial ヒント — laptop の行にだけ現れる
  assert.match(res.message, /この端末が現在使っている鍵ではありません/);
  cleanupTmpDirs();
});

test('C1 (mcp surface): AWAIT_REPLACE message keeps the replace_key_id tool-call framing (W26)', async () => {
  const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
  const list = [
    { key_id: 'aaaa1111aaaa1111aaaa1111aaaa1111', label: 'laptop', created_at: '2026-01-01T00:00:00.000Z', last_used_at: null },
    { key_id: 'bbbb2222bbbb2222bbbb2222bbbb2222', label: 'desktop', created_at: '2026-01-02T00:00:00.000Z', last_used_at: '2026-01-03T00:00:00.000Z' },
  ];
  const { flow } = buildFlow({
    keyProvider: kp,
    apiOverrides: {
      provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
      listKeys: async () => list,
    },
  });
  // 🔴 device + surface:'mcp' returns `started` immediately and finishes D-8
  // in the background (P-36), so reach AWAIT_REPLACE via 'tty' first (which
  // completes D-8 synchronously), then re-present the list to 'mcp' via the
  // (1)(ii) reentry path (replace_key_id omitted) — that path is synchronous
  // regardless of surface, matching login-flow.test.mjs's N-6 pattern.
  const first = await flow.enter({ surface: 'tty' });
  assert.equal(first.kind, 'await_replace');
  const res = await flow.enter({ surface: 'mcp' });
  assert.equal(res.kind, 'await_replace');
  assert.match(res.message, /replace_key_id/);
  assert.match(res.message, /tradeos_login/);
  cleanupTmpDirs();
});

test('done (fresh issue) message includes the email and the issued key_id verbatim', async () => {
  const { flow } = buildFlow({
    apiOverrides: {
      provisionBt: async () => ({ status: 201, key_id: 'K0', serverDate: new Date(1_700_000_000_000) }),
      listKeys: async () => [],
      reissueKey: async (token, opts) => ({ status: 201, api_key: 'shiny', key_id: 'ISSUED-KEY-1' }),
    },
    oidcOverrides: {
      pollDevice: async () => ({ access_token: 'tok-1', expires_in: 300, sub: 'sub-1', email: 'someone@example.com' }),
    },
  });
  await flow.enter({ surface: 'tty' }); // 1st: offered-less confirm gate
  const res = await flow.enter({ surface: 'tty', confirm: true }); // 2nd: proceeds through D-8
  assert.equal(res.kind, 'done');
  assert.match(res.message, /someone@example\.com/);
  assert.match(res.message, /ISSUED-KEY-1/);
  cleanupTmpDirs();
});

test('done (replace_key_id reentry) message includes the email and the replaced key_id verbatim', async () => {
  const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
  const list = [
    { key_id: 'AAAA1111', label: 'a', created_at: new Date().toISOString() },
    { key_id: 'BBBB2222', label: 'b', created_at: new Date().toISOString() },
  ];
  const { flow } = buildFlow({
    keyProvider: kp,
    apiOverrides: {
      provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
      listKeys: async () => list,
      reissueKey: async (token, opts) => ({ status: 201, api_key: 'shiny-2', key_id: opts.key_id }),
    },
    oidcOverrides: {
      pollDevice: async () => ({ access_token: 'tok-1', expires_in: 300, sub: 'sub-1', email: 'user@example.com' }),
    },
  });
  const first = await flow.enter({ surface: 'tty' });
  assert.equal(first.kind, 'await_replace');
  // 🔴 R-H3: reentry now requires confirm:true in addition to a full
  // replace_key_id match, or it fail-closes to await_replace instead of
  // rotating (see test/login-flow.test.mjs for the confirm-omitted case).
  const res = await flow.enter({ surface: 'mcp', replace_key_id: 'AAAA1111', confirm: true });
  assert.equal(res.kind, 'done');
  assert.match(res.message, /user@example\.com/);
  assert.match(res.message, /AAAA1111/);
  cleanupTmpDirs();
});

test('H5: identity-mismatch termination tells the tty user to re-run --setup (W18)', async () => {
  const kp = makeKeyProvider({ keymeta: { key_id: 'K1', email: 'known@example.com' } });
  const { flow } = buildFlow({
    keyProvider: kp,
    oidcOverrides: {
      pollDevice: async () => ({ access_token: 'tok-1', expires_in: 300, sub: 'sub-other', email: 'different@example.com' }),
    },
  });
  const res = await flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'identity_gate_pending');
  // 🔴 W18: the re-entry instruction is surface-dependent — surface:'tty'
  // (used above) has no `tradeos_login` tool, only `--setup`. (The mcp-surface
  // wording is covered directly against auth-guidance.js in
  // test/auth-guidance.test.mjs, since surface:'mcp' returns `started{...}`
  // immediately rather than synchronously reaching this failure.)
  assert.match(res.message, /もう一度 `?--setup`?/);
  assert.doesNotMatch(res.message, /tradeos_login/);
  cleanupTmpDirs();
});

test('H1: key_state_changed termination never renders the literal "case.7v" and carries the real ⑦\' copy', async () => {
  const { flow } = buildFlow({
    apiOverrides: {
      listKeys: async () => [],
      reissueKey: async () => { const e = new Error('bad'); e.status = 400; e.code = 'key_id_required'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' }); // gate
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'key_state_changed');
  assert.doesNotMatch(res.message, /case\.7v/);
  assert.match(res.message, /他の端末で鍵の状態が変わりました/);
  cleanupTmpDirs();
});
