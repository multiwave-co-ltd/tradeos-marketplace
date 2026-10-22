import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { createLoginFlow } from '../login-flow.js';

// ---------------------------------------------------------------------------
// Fakes (G1/G2/G3 surfaces are frozen by the blueprint; we don't import the
// real modules since they're being built concurrently by other agents).
// ---------------------------------------------------------------------------

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s ?? '')).digest('hex');
}

function makeTokenStore(clock) {
  let counter = 0;
  let epochFileValue = 'epoch-0';
  let currentAttempt = null;
  let lastDiscardMem = null;
  let lastAuthFailMem = null;

  // 🔴 R-H1: the real token-store.js's prepare() now returns a baseline
  // {counter, epochFileValue} snapshot (see impl-blueprint.md §2.7) that
  // login-flow.js feeds into shouldContinue() for the ENTIRE IdP wait/poll,
  // before any `attempt` record exists. The fake must mirror that shape or
  // every device/browser flow test would see shouldContinue() called against
  // `undefined` and abort immediately.
  function prepare() { return { counter, epochFileValue }; }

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
  function discardToken(attempt) {
    if (attempt) attempt.accessToken = null;
  }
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
  // test-only: simulate a DIFFERENT process bumping the epoch file without
  // touching this process's local counter.
  function _externalBump() {
    epochFileValue = `epoch-ext-${crypto.randomBytes(4).toString('hex')}`;
  }

  return {
    prepare, begin, matchesBaseline, peek, take, discardToken, snapshotKeys, getSnapshot,
    remaining, invalidate, endAttempt, current, epochFileExists, noteDiscard, lastDiscard,
    noteAuthFailure, lastAuthFailure, clearAuthFailure, _externalBump,
  };
}

function makeKeyProvider({ cached = null, keymeta = null } = {}) {
  let _cached = cached;
  let _keymeta = keymeta;
  let _pending = null;
  let _applied = null;
  const calls = { setPendingGate: [], writeCached: [], applyKey: [] };
  return {
    hasKey: () => _applied != null,
    readCached: () => _cached,
    writeCached: (k) => { calls.writeCached.push(k); _cached = k; },
    clear: ({ expect } = {}) => {
      if (expect != null && _cached !== expect) return { ok: false, blanked: false, error: 'expect-mismatch' };
      _cached = null;
      return { ok: true };
    },
    applyKey: (k) => { calls.applyKey.push(k); _applied = k; },
    resetKey: () => { _applied = null; },
    keymetaExists: () => _keymeta != null,
    readKeymeta: () => _keymeta,
    pendingGate: () => _pending,
    setPendingGate: (v) => { calls.setPendingGate.push(v); _pending = v; },
    clearPendingGate: () => { _pending = null; return { ok: true }; },
    _setKeymeta: (v) => { _keymeta = v; },
    _getApplied: () => _applied,
    _getCached: () => _cached,
    _calls: calls,
  };
}

function makeGuidance() {
  return (key, surface, params) => `[${key}|${surface}${params ? `|${JSON.stringify(params)}` : ''}]`;
}

function makeTradeosApi(overrides = {}) {
  const calls = { provisionBt: [], listKeys: [], reissueKey: [] };
  return {
    provisionBt: async (token, opts) => {
      calls.provisionBt.push({ token, opts });
      if (overrides.provisionBt) return overrides.provisionBt(token, opts, calls);
      // 🔴【2026-09-23・台帳 #61 / R3・spec v0.55 §9 G-12】実サーバーの契約に
      // 合わせた既定モック: #5 は 201/200 とも key_id を返さない
      // （tradeos-api.js の provisionBt() 参照）。旧 K0 前提の個別シナリオ
      // （(A') / (C-0) 等）は各 test の apiOverrides.provisionBt で明示的に
      // 旧契約形状を再現しているため、ここを変えても壊れない。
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-login-flow-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  tmpDirs = [];
});

function setupFlow(overrides = {}) {
  const clock = overrides.clock || makeClock();
  const dir = makeTmpDir();
  const tokenStore = overrides.tokenStore || makeTokenStore(clock);
  const keyProvider = overrides.keyProvider || makeKeyProvider();
  const guidance = overrides.guidance || makeGuidance();
  const tradeosApi = overrides.tradeosApi || makeTradeosApi(overrides.apiOverrides);
  const oidc = overrides.oidc || makeOidc(overrides.oidcOverrides);
  const flow = createLoginFlow({
    oidc,
    tradeosApi,
    tokenStore,
    keyProvider,
    guidance,
    dir,
    flow: overrides.flow || 'device',
    mode: overrides.mode || 'oidc',
    modeSource: overrides.modeSource || 'none',
    legacyKeyPresent: !!overrides.legacyKeyPresent,
    canReturnToLegacy: !!overrides.canReturnToLegacy,
    hostname: overrides.hostname || 'test-host',
    now: clock.now,
    onDevicePrompt: overrides.onDevicePrompt,
    emit: overrides.emit,
    ensureUpstreamInit: overrides.ensureUpstreamInit,
  });
  return { flow, clock, dir, tokenStore, keyProvider, guidance, tradeosApi, oidc };
}

// ---------------------------------------------------------------------------
// (2') gate — 8 combos of {keymetaExists, breadcrumbPresent, apikeyCached}
// ---------------------------------------------------------------------------
describe('(2\') consent gate — material combinations', () => {
  function writeValidBreadcrumb(dir) {
    fs.writeFileSync(
      path.join(dir, 'oidc-pending.json'),
      JSON.stringify({ sub_hash: sha256Hex('sub-1'), date_lo: 1_700_000_000_000 - 1000, date_hi: 1_700_000_000_000 + 1000, key_id: 'K0' }),
      { mode: 0o600 },
    );
  }

  for (const keymeta of [false, true]) {
    for (const breadcrumb of [false, true]) {
      for (const apikey of [false, true]) {
        test(`keymeta=${keymeta} breadcrumb=${breadcrumb} apikey=${apikey}`, async () => {
          const kp = makeKeyProvider({
            cached: apikey ? 'stale-cached-key' : null,
            keymeta: keymeta ? { key_id: 'K0', email: 'user@example.com' } : null,
          });
          const { flow, dir } = setupFlow({ keyProvider: kp });
          if (breadcrumb) writeValidBreadcrumb(dir);

          const res = await flow.enter({ surface: 'mcp' });
          const shouldGate = !keymeta && !breadcrumb; // apikey never matters (A-126/P-65)
          if (shouldGate) {
            assert.equal(res.kind, 'confirm_required', 'gate must fire only when both keymeta and breadcrumb are absent');
          } else {
            assert.notEqual(res.kind, 'confirm_required', 'gate must not fire when keymeta or breadcrumb is present');
          }
        });
      }
    }
  }
});

test('offered-less confirm:true is rejected once, then the very next confirm:true goes through (R-H86 / G-7)', async () => {
  const { flow, tradeosApi } = setupFlow();
  const first = await flow.enter({ surface: 'mcp', confirm: true });
  assert.equal(first.kind, 'confirm_required');
  assert.equal(tradeosApi._calls.provisionBt.length, 0, 'must not touch the IdP before consent is actually offered+accepted');

  // 🔴 device + surface:'mcp' returns `started` immediately (P-36); use 'tty' to
  // observe the synchronous D-8 result in this test.
  const second = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(second.kind, 'done');
  assert.equal(tradeosApi._calls.provisionBt.length, 1);
});

test('a second confirm_required cycle (offered -> confirm:true) proceeds all the way to done without asking again (G-2)', async () => {
  const { flow } = setupFlow();
  const gated = await flow.enter({ surface: 'tty' });
  assert.equal(gated.kind, 'confirm_required');
  const done = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(done.kind, 'done');
});

test('consented propagates to begin() and bypasses the identity detector (G-12)', async () => {
  // keymeta present with an email that would otherwise mismatch the token's email.
  const kp = makeKeyProvider({ keymeta: { key_id: 'K0', email: 'someone-else@example.com' } });
  // Seed a pending identity gate directly, as if a PRIOR attempt already flagged the
  // mismatch and persisted it to oidc-gate.json — this is what makes (2')(ii) fire on
  // the next enter() (keymeta being present alone does not require confirmation).
  kp.setPendingGate({ reason: 'identity_mismatch', expected: 'someone-else@example.com', seen: 'user@example.com' });
  const { flow } = setupFlow({ keyProvider: kp });
  const gated = await flow.enter({ surface: 'tty' });
  assert.equal(gated.kind, 'confirm_required'); // (ii) fires because pendingGate() is non-null
  // Force through with confirm:true; the detector would normally flag the same
  // mismatch again, but consented=true must skip the detector entirely.
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'done', 'consented must bypass the identity detector (no gate_persist_failed / identity_gate_pending)');
});

test('identity detector mismatch sets a pending gate and terminates with identity_gate_pending (G-8/G-9)', async () => {
  const kp = makeKeyProvider({ keymeta: { key_id: 'K0', email: 'old@example.com' } });
  const { flow } = setupFlow({
    keyProvider: kp,
    oidcOverrides: { pollDevice: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'new@example.com' }) },
  });
  // no confirm needed: keymeta exists so (i) doesn't fire, and no pendingGate yet so (ii) doesn't fire either.
  // surface:'tty' so this single call runs D-8 synchronously to completion.
  const res = await flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'identity_gate_pending');
  assert.equal(kp._calls.setPendingGate.length, 1);
  assert.deepEqual(kp._calls.setPendingGate[0], { reason: 'identity_mismatch', expected: 'old@example.com', seen: 'new@example.com' });
});

test('setPendingGate() throwing yields gate_persist_failed, and the SAME process re-gates on the next enter() via gatePendingMem (G-11)', async () => {
  const kp = makeKeyProvider({ keymeta: { key_id: 'K0', email: 'old@example.com' } });
  kp.setPendingGate = () => { throw new Error('disk full'); };
  const { flow } = setupFlow({
    keyProvider: kp,
    oidcOverrides: { pollDevice: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'new@example.com' }) },
  });
  const res = await flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'gate_persist_failed');

  // Next call in the SAME process: keymeta still exists (so (i) still doesn't fire),
  // but gatePendingMem must force the (ii) gate even though pendingGate() on disk failed to persist.
  const res2 = await flow.enter({ surface: 'mcp' });
  assert.equal(res2.kind, 'confirm_required');
});

// ---------------------------------------------------------------------------
// D-8 decision branches
// ---------------------------------------------------------------------------
describe('D-8 decide() branches', () => {
  test('(A): empty list issues without a key_id and without human confirmation', async () => {
    const { flow, tradeosApi } = setupFlow({ apiOverrides: { listKeys: async () => [] } });
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'confirm_required'); // first-provisioning gate always fires with empty material
    const done = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(done.kind, 'done');
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, undefined);
    assert.ok(tradeosApi._calls.reissueKey[0].opts.label, 'label must always be present (H1)');
  });

  // 🔴【2026-09-23・台帳 #61 / R3・spec v0.55 §9 G-12】実サーバー契約
  // (`ProvisionBtController.java:89-95`) を再現する e2e: #5 は 201 でも
  // key_id を一切返さず（body は backend/tradingaccount/already_provisioned
  // のみ）、GET #7 が空配列（初回端末）なら decide() は kind 'A' に落ちる
  // （K0 が null のため kind "A'" の分岐には入らない）— reissueKey は
  // key_id なしで呼ばれ、応答の key_id で keymeta が書かれてログインが
  // 完了することを、ディスク上の keymeta ファイルまで確認する。
  test('初回ログイン: #5=201(key_idなし) + GET#7=空配列 -> reissueKeyをkey_idなしで呼び、keymetaが書かれて完了する', async () => {
    const { flow, tradeosApi, dir } = setupFlow({
      apiOverrides: {
        provisionBt: async () => ({ status: 201, serverDate: new Date(1_700_000_000_000) }),
        listKeys: async () => [],
        reissueKey: async (token, opts) => ({ status: 201, api_key: 'shiny-first', key_id: 'ISSUED-FIRST' }),
      },
    });

    const offered = await flow.enter({ surface: 'tty' });
    assert.equal(offered.kind, 'confirm_required'); // 初回 provisioning は surface に関わらず同意 gate が必ず立つ

    const done = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(done.kind, 'done');
    assert.equal(done.keyId, 'ISSUED-FIRST');

    assert.equal(tradeosApi._calls.provisionBt.length, 1);
    assert.equal(tradeosApi._calls.listKeys.length, 1);
    assert.equal(tradeosApi._calls.reissueKey.length, 1);
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, undefined);
    assert.ok(tradeosApi._calls.reissueKey[0].opts.label, 'label must always be present (H1)');

    const keymetaFile = path.join(dir, 'oidc-keymeta.json');
    assert.ok(fs.existsSync(keymetaFile), 'keymeta file must be written on completion');
    const keymeta = JSON.parse(fs.readFileSync(keymetaFile, 'utf8'));
    assert.equal(keymeta.key_id, 'ISSUED-FIRST');
    assert.equal(keymeta.route, 'issue');
  });

  test("(A'): #5=201 key_id present & enabled in L is reclaimed without confirmation", async () => {
    const kp = makeKeyProvider({ keymeta: { key_id: 'OTHER', email: 'user@example.com' } });
    const { flow, tradeosApi } = setupFlow({
      keyProvider: kp,
      apiOverrides: {
        provisionBt: async () => ({ status: 201, key_id: 'K0', serverDate: new Date(1_700_000_000_000) }),
        listKeys: async () => [{ key_id: 'K0', label: 'test-host - initial', created_at: new Date(1_700_000_000_000).toISOString(), last_used_at: null }],
      },
    });
    const res = await flow.enter({ surface: 'tty' }); // keymeta present -> no (i) gate; no pendingGate -> no (ii) gate
    assert.equal(res.kind, 'done');
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, 'K0');
  });

  test('(B): keymeta key_id present in L rotates it', async () => {
    const kp = makeKeyProvider({ keymeta: { key_id: 'MINE', email: 'user@example.com' } });
    const { flow, tradeosApi } = setupFlow({
      keyProvider: kp,
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => [{ key_id: 'MINE', label: 'test-host', created_at: new Date().toISOString() }],
      },
    });
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'done');
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, 'MINE');
  });

  test('(C-0): valid breadcrumb with matching sub_hash/key_id/created_at window reclaims without confirmation and notes case.9', async () => {
    const { flow, dir, tradeosApi } = setupFlow({
      apiOverrides: {
        // 🔴 #5 must return 200 (already provisioned by the prior interrupted run) so
        // K0 stays null here — otherwise (A') would claim the branch before (C-0) is
        // ever evaluated (K0 present + enabled in L is checked before C-0).
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => [{ key_id: 'K0', label: 'x', created_at: new Date(1_700_000_000_000).toISOString() }],
      },
    });
    // Simulate a prior interrupted run by writing the breadcrumb directly and
    // re-entering as a fresh process would.
    fs.writeFileSync(
      path.join(dir, 'oidc-pending.json'),
      JSON.stringify({ sub_hash: sha256Hex('sub-1'), date_lo: 1_700_000_000_000 - 60_000, date_hi: 1_700_000_000_000 + 60_000, key_id: 'K0' }),
      { mode: 0o600 },
    );
    const res = await flow.enter({ surface: 'tty' }); // breadcrumb present -> (i) does not fire
    assert.equal(res.kind, 'done');
    assert.match(res.message || '', /case\.9/);
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, 'K0');
  });

  test('(C-0) does not fire when created_at is outside [date_lo, date_hi]', async () => {
    const { flow, dir, tradeosApi } = setupFlow({
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => [{ key_id: 'K0', label: 'x', created_at: new Date(1_700_000_100_000).toISOString() }],
      },
    });
    fs.writeFileSync(
      path.join(dir, 'oidc-pending.json'),
      JSON.stringify({ sub_hash: sha256Hex('sub-1'), date_lo: 1_700_000_000_000 - 60_000, date_hi: 1_700_000_000_000 + 60_000, key_id: 'K0' }),
      { mode: 0o600 },
    );
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'done');
    assert.doesNotMatch(res.message || '', /case\.9/, '(C-0) must not fire outside the window -> falls through to (C-1)');
  });

  test('(C-0) does not fire when date_lo/date_hi are missing from the breadcrumb', async () => {
    const { flow, dir } = setupFlow({
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => [{ key_id: 'K0', label: 'x', created_at: new Date().toISOString() }],
      },
    });
    fs.writeFileSync(
      path.join(dir, 'oidc-pending.json'),
      JSON.stringify({ sub_hash: sha256Hex('sub-1'), key_id: 'K0' }),
      { mode: 0o600 },
    );
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'done');
    assert.doesNotMatch(res.message || '', /case\.9/, '(C-0) requires date_lo/date_hi to fire');
  });

  test('(C-1): fewer than 2 keys issues automatically (no human confirmation)', async () => {
    const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-THIS', email: 'user@example.com' } });
    const { flow, tradeosApi } = setupFlow({
      keyProvider: kp,
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => [{ key_id: 'OTHER', label: 'other-host', created_at: new Date().toISOString() }],
      },
    });
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'done');
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, undefined);
  });

  test('(C-2): 2+ keys returns AWAIT_REPLACE and does not rotate without replace_key_id (D-15)', async () => {
    const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
    const list = [
      { key_id: 'A', label: 'a - initial', created_at: new Date().toISOString() },
      { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
    ];
    const { flow, tradeosApi } = setupFlow({
      keyProvider: kp,
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => list,
      },
    });
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'await_replace');
    assert.equal(res.keys.length, 2);
    assert.equal(tradeosApi._calls.reissueKey.length, 0);
  });

  test('every #7b call carries a label (H1/D-23) and #5/#7b labels differ only by " - initial" (D-24)', async () => {
    const { flow, tradeosApi } = setupFlow();
    await flow.enter({ surface: 'tty', confirm: true }); // 1st call: offered-less confirm -> confirm_required
    await flow.enter({ surface: 'tty', confirm: true }); // 2nd call: offered -> proceeds through D-8
    const label5 = tradeosApi._calls.provisionBt[0].opts.label;
    const label7b = tradeosApi._calls.reissueKey[0].opts.label;
    assert.equal(label5, 'test-host - initial');
    assert.equal(label7b, 'test-host');
  });
});

// ---------------------------------------------------------------------------
// A-H1 (impl Phase B Round 1 / spec §4.3 READY 遷移): the moment `enter()`
// resolves 'done', the BD upstream must be eagerly warmed
// (ensureUpstreamInit) and the client told its tool/prompt lists changed —
// otherwise a session that started NEEDS_LOGIN stays on the stale
// BD_TOOLS_FALLBACK / empty prompts/list for the rest of its life unless the
// user happens to call something else first. grep confirms this was
// previously wired NOWHERE (0 call sites).
// ---------------------------------------------------------------------------
describe('A-H1: eager ensureUpstreamInit(bd) + tools/prompts list_changed on done', () => {
  test('a fresh login (runProvisioning done) fires ensureUpstreamInit once and emits exactly the 2 list_changed notifications, in order', async () => {
    const emitted = [];
    let initCalls = 0;
    const { flow } = setupFlow({
      emit: (m) => emitted.push(m),
      ensureUpstreamInit: async () => { initCalls += 1; },
    });
    await flow.enter({ surface: 'tty' }); // (2') gate
    const res = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(res.kind, 'done');
    assert.equal(initCalls, 1, 'ensureUpstreamInit(bd) must fire exactly once');
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].method, 'notifications/tools/list_changed');
    assert.equal(emitted[1].method, 'notifications/prompts/list_changed');
    assert.doesNotMatch(res.message, /aux\.readyInitFailed/, 'a successful eager init must not append the X-H10 warning');
  });

  test('ensureUpstreamInit throwing does not turn a successful done into a failure (best-effort)', async () => {
    const emitted = [];
    const { flow, tokenStore } = setupFlow({
      emit: (m) => emitted.push(m),
      ensureUpstreamInit: async () => { throw new Error('BD unreachable right now'); },
    });
    await flow.enter({ surface: 'tty' });
    const res = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(res.kind, 'done', 'a failing eager init must not fail the login itself — the key is already safely on disk');
    assert.equal(emitted.length, 2, 'notifications still fire even when the eager init failed');
    // 🔴 X-H10: the caller must know the eager init failed — appended to the
    // (still successful) message, never recorded as an auth failure (the key
    // is fine; nothing was auth-rejected here).
    assert.match(res.message, /aux\.readyInitFailed/, 'a failed eager init must be surfaced as a warning on the done message');
    assert.equal(tokenStore.lastAuthFailure(), null, 'a failed eager init must NOT be recorded via noteAuthFailure — it is not an auth failure');
  });

  test('emit throwing does not turn a successful done into a failure', async () => {
    const { flow } = setupFlow({
      emit: () => { throw new Error('stdout write failed'); },
      ensureUpstreamInit: async () => {},
    });
    await flow.enter({ surface: 'tty' });
    const res = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(res.kind, 'done');
  });

  test('a non-done result (e.g. confirm_required / await_replace) never fires ensureUpstreamInit or emits notifications', async () => {
    const emitted = [];
    let initCalls = 0;
    const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
    const list = [
      { key_id: 'A', label: 'a', created_at: new Date().toISOString() },
      { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
    ];
    const { flow } = setupFlow({
      keyProvider: kp,
      emit: (m) => emitted.push(m),
      ensureUpstreamInit: async () => { initCalls += 1; },
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => list,
      },
    });
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'await_replace');
    assert.equal(initCalls, 0);
    assert.equal(emitted.length, 0);
  });

  test('AWAIT_REPLACE reentry (completeReplace done) also fires the eager init + notifications exactly once', async () => {
    const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
    const list = [
      { key_id: 'A', label: 'a', created_at: new Date().toISOString() },
      { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
    ];
    const emitted = [];
    let initCalls = 0;
    const { flow } = setupFlow({
      keyProvider: kp,
      emit: (m) => emitted.push(m),
      ensureUpstreamInit: async () => { initCalls += 1; },
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => list,
      },
    });
    const first = await flow.enter({ surface: 'tty' });
    assert.equal(first.kind, 'await_replace');
    assert.equal(initCalls, 0, 'no eager init while merely reaching AWAIT_REPLACE');
    const res = await flow.enter({ surface: 'mcp', replace_key_id: 'A', confirm: true });
    assert.equal(res.kind, 'done');
    assert.equal(initCalls, 1);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].method, 'notifications/tools/list_changed');
    assert.equal(emitted[1].method, 'notifications/prompts/list_changed');
  });
});

test('#7b 400 key_id_required does not re-GET or re-POST and ends with key_state_changed (D-2/D-14/N-2)', async () => {
  const { flow, tradeosApi, tokenStore } = setupFlow({
    apiOverrides: {
      listKeys: async () => [],
      reissueKey: async () => { const e = new Error('bad'); e.status = 400; e.code = 'key_id_required'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' }); // gate
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'key_state_changed');
  assert.equal(tradeosApi._calls.listKeys.length, 1, 'no re-GET after #7b failure');
  assert.equal(tradeosApi._calls.reissueKey.length, 1, 'no re-POST after #7b failure');
  assert.deepEqual(tokenStore.lastAuthFailure().code, 'key_state_changed');
});

test('#7b 404 key_not_found ends with key_state_changed (D-22)', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('gone'); e.status = 404; e.code = 'key_not_found'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.code, 'key_state_changed');
});

test('403 email_not_verified / 409 link_required short-circuit before GET #7 (D-27)', async () => {
  const { flow, tradeosApi } = setupFlow({
    apiOverrides: {
      provisionBt: async () => { const e = new Error('x'); e.status = 403; e.code = 'email_not_verified'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.code, 'email_not_verified');
  assert.equal(tradeosApi._calls.listKeys.length, 0);
});

// ---------------------------------------------------------------------------
// D2 v2.2 (2026-09-11): new/updated error codes
// ---------------------------------------------------------------------------

test('D2-A: GET #7 404 not_linked ends with kind=failed code=not_linked, case.8 variant not_linked (D2 v2.2)', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      listKeys: async () => { const e = new Error('x'); e.status = 404; e.code = 'not_linked'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'not_linked');
  assert.match(res.message, /case\.8\|tty\|\{"variant":"not_linked"\}/);
});

test('D2-B: GET #7 409 rekeying ends with kind=failed code=rekeying, case.8 variant rekeying (D2 v2.2)', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      listKeys: async () => { const e = new Error('x'); e.status = 409; e.code = 'rekeying'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'rekeying');
  assert.match(res.message, /case\.8\|tty\|\{"variant":"rekeying"\}/);
});

test('D2-C: #5 503 engine_unavailable falls through to the default case.8 (no variant), code preserved', async () => {
  const { flow, tradeosApi } = setupFlow({
    apiOverrides: {
      provisionBt: async () => { const e = new Error('x'); e.status = 503; e.code = 'engine_unavailable'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'engine_unavailable');
  assert.match(res.message, /case\.8\|tty(?!\|)/); // no params suffix (no variant)
  assert.equal(tradeosApi._calls.listKeys.length, 0);
});

test('D2-D: #7b 5xx appends the reissueUncertain note to the end of the existing case.7+case.4p message', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 500; e.code = 'internal'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  const parts = res.message.split('\n');
  assert.equal(parts.length, 3, 'case.7 + case.4p + the new aux.reissueUncertain line');
  assert.match(parts[0], /^\[case\.7\|tty\]$/);
  assert.match(parts[1], /^\[case\.4p\|tty\]$/);
  assert.match(parts[2], /^\[aux\.reissueUncertain\|tty\]$/);
});

test('D2-E: #7b TRANSPORT (timeout, no status) also appends the reissueUncertain note', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('timed out'); e.kind = 'TRANSPORT'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.match(res.message, /\[aux\.reissueUncertain\|tty\]$/);
});

test('D2-F: #7b 400 key_id_required (already-handled branch) does NOT get the reissueUncertain note (gated to 5xx/timeout only)', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('bad'); e.status = 400; e.code = 'key_id_required'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.code, 'key_state_changed');
  assert.doesNotMatch(res.message, /reissueUncertain/);
});

// ---------------------------------------------------------------------------
// 2026-09-26 (R3 レビュー①): #7b の 403 email_not_verified / 409 rekeying
// — provisionFailure() と同じ案内へ揃える（旧実装は無く汎用の case.7+case.4p
// フォールバックに落ちていた）
// ---------------------------------------------------------------------------

test('R5-1: #7b 403 email_not_verified ends with kind=failed code=email_not_verified, case.5 (same as provisionFailure), token discarded', async () => {
  const { flow, tradeosApi } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 403; e.code = 'email_not_verified'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'email_not_verified');
  assert.match(res.message, /^\[case\.5\|tty\]$/);
  assert.doesNotMatch(res.message, /case\.7/);
  assert.doesNotMatch(res.message, /case\.4p/);
  assert.equal(tradeosApi._calls.listKeys.length, 1);
  assert.equal(tradeosApi._calls.reissueKey.length, 1);
});

test('R5-2: #7b 409 rekeying ends with kind=failed code=rekeying, case.8 variant rekeying (existing wording), token discarded', async () => {
  const { flow, tradeosApi } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 409; e.code = 'rekeying'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'rekeying');
  assert.match(res.message, /case\.8\|tty\|\{"variant":"rekeying"\}/);
  assert.doesNotMatch(res.message, /case\.7/);
  assert.doesNotMatch(res.message, /case\.4p/);
  assert.equal(tradeosApi._calls.listKeys.length, 1);
  assert.equal(tradeosApi._calls.reissueKey.length, 1);
});

// ---------------------------------------------------------------------------
// 2026-09-26: #7b の新エラー2種（409 account_disabled / 429 rate_limited）
// ---------------------------------------------------------------------------

test('R4-A: #7b 409 account_disabled ends with kind=failed code=account_disabled, case.8 variant account_disabled, token discarded', async () => {
  const { flow, tradeosApi, tokenStore } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 409; e.code = 'account_disabled'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'account_disabled');
  assert.match(res.message, /case\.8\|tty\|\{"variant":"account_disabled"\}/);
  // N-2: token は take 済み。再 GET も再 POST もしない。
  assert.equal(tradeosApi._calls.listKeys.length, 1);
  assert.equal(tradeosApi._calls.reissueKey.length, 1);
  // discardToken 済みであることの傍証: reissueFailure 経路のどの分岐も
  // discardToken/endAttempt を通るため、直後の current() は null。
  assert.equal(tokenStore.current(), null);
});

test('R4-B: #7b 409 account_disabled does NOT get the reissueUncertain note (not a 5xx/timeout)', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 409; e.code = 'account_disabled'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.doesNotMatch(res.message, /reissueUncertain/);
});

test('R4-C: #7b 429 rate_limited ends with kind=failed code=rate_limited, case.7 variant rate_limited + retryAfterSec threaded through', async () => {
  const { flow, tradeosApi } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 429; e.code = 'rate_limited'; e.retryAfterSec = 300; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'rate_limited');
  assert.match(res.message, /case\.7\|tty\|\{"variant":"rate_limited","retryAfterSec":300\}/);
  assert.equal(tradeosApi._calls.listKeys.length, 1);
  assert.equal(tradeosApi._calls.reissueKey.length, 1);
});

test('R4-D: #7b 429 rate_limited with NO retryAfterSec on the error still resolves (variant present, no retryAfterSec key)', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 429; e.code = 'rate_limited'; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.code, 'rate_limited');
  assert.match(res.message, /case\.7\|tty\|\{"variant":"rate_limited"\}/);
});

test('R4-E: #7b 429 rate_limited does NOT get the reissueUncertain note (429 is not a 5xx/timeout — server issued nothing)', async () => {
  const { flow } = setupFlow({
    apiOverrides: {
      reissueKey: async () => { const e = new Error('x'); e.status = 429; e.code = 'rate_limited'; e.retryAfterSec = 60; throw e; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.doesNotMatch(res.message, /reissueUncertain/);
});

// ---------------------------------------------------------------------------
// AWAIT_REPLACE reentry
// ---------------------------------------------------------------------------
describe('AWAIT_REPLACE reentry', () => {
  async function reachAwaitReplace(setup) {
    const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
    const list = [
      { key_id: 'A', label: 'a', created_at: new Date().toISOString() },
      { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
    ];
    const bundle = setupFlow({
      keyProvider: kp,
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => list,
        ...(setup && setup.apiOverrides),
      },
      ...(setup && setup.rest),
    });
    // surface:'tty' so reaching AWAIT_REPLACE happens synchronously in this one call
    // (device + surface:'mcp' would return `started` immediately instead — P-36).
    const first = await bundle.flow.enter({ surface: 'tty' });
    assert.equal(first.kind, 'await_replace');
    return { ...bundle, list, first };
  }

  test('matching replace_key_id AND confirm:true completes the critical section and returns done', async () => {
    const { flow, tradeosApi } = await reachAwaitReplace();
    const res = await flow.enter({ surface: 'mcp', replace_key_id: 'A', confirm: true });
    assert.equal(res.kind, 'done');
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, 'A');
  });

  // 🔴 A-W6: completeReplace() used to build its own `decision` without ever
  // tracking whether it landed on (C-0) (a breadcrumb reclaim — see the D-8
  // decide() branches test above), so the ⑨ "前回中断したログインで発行され
  // た鍵を回収しました" note that runProvisioning already prepends never
  // showed up when the SAME thing happened during an AWAIT_REPLACE reentry
  // (the requested `replace_key_id` no longer present in a fresh GET #7, but
  // a breadcrumb-matched key is).
  test('A-W6: completeReplace() also prepends case.9 when the fresh GET #7 no longer has replace_key_id but a valid breadcrumb reclaims a different key (C-0)', async () => {
    let call = 0;
    const bundle = await reachAwaitReplace({
      apiOverrides: {
        listKeys: async () => {
          call += 1;
          if (call === 1) {
            return [
              { key_id: 'A', label: 'a', created_at: new Date().toISOString() },
              { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
            ];
          }
          // Reentry's fresh GET #7: 'A' is gone, but the breadcrumb's key 'C'
          // is there with a created_at inside [date_lo, date_hi].
          return [{ key_id: 'C', label: 'c', created_at: new Date(1_700_000_000_000).toISOString() }];
        },
      },
    });
    fs.writeFileSync(
      path.join(bundle.dir, 'oidc-pending.json'),
      JSON.stringify({
        sub_hash: sha256Hex('sub-1'),
        date_lo: 1_700_000_000_000 - 60_000,
        date_hi: 1_700_000_000_000 + 60_000,
        key_id: 'C',
      }),
      { mode: 0o600 },
    );
    const res = await bundle.flow.enter({ surface: 'mcp', replace_key_id: 'A', confirm: true });
    assert.equal(res.kind, 'done');
    assert.match(res.message, /case\.9/, 'the ⑨ note must appear on a (C-0) reclaim reached via AWAIT_REPLACE reentry too');
    assert.equal(bundle.tradeosApi._calls.reissueKey[0].opts.key_id, 'C');
  });

  // 🔴 R-H3 (impl Phase B Round 1): `replace_key_id` alone used to be
  // sufficient to rotate another device's key. Confirmed failing against the
  // PRE-FIX code (same assertions, omitting `confirm:true`) before this fix
  // landed — see the final report for the failure transcript.
  test('R-H3: replace_key_id WITHOUT confirm:true does not rotate — re-presents the list instead', async () => {
    const { flow, tradeosApi } = await reachAwaitReplace();
    const res = await flow.enter({ surface: 'mcp', replace_key_id: 'A' });
    assert.equal(res.kind, 'await_replace', 'must fail-closed, not rotate, without explicit confirm:true');
    assert.equal(res.code, 'confirm_required');
    assert.equal(tradeosApi._calls.reissueKey.length, 0, 'no #7b must fire without confirm:true');
    // and it must still be possible to complete on the VERY NEXT call with confirm:true
    const done = await flow.enter({ surface: 'mcp', replace_key_id: 'A', confirm: true });
    assert.equal(done.kind, 'done');
  });

  test('R-H3: replace_key_id with confirm:false (explicit) is treated the same as omitted', async () => {
    const { flow, tradeosApi } = await reachAwaitReplace();
    const res = await flow.enter({ surface: 'mcp', replace_key_id: 'A', confirm: false });
    assert.equal(res.kind, 'await_replace');
    assert.equal(tradeosApi._calls.reissueKey.length, 0);
  });

  test('replace_key_id not in the held snapshot is fail-closed and re-presents the list (N-5)', async () => {
    const { flow, tradeosApi } = await reachAwaitReplace();
    const res = await flow.enter({ surface: 'mcp', replace_key_id: 'ZZZ', confirm: true });
    assert.equal(res.kind, 'await_replace');
    assert.equal(tradeosApi._calls.reissueKey.length, 0);
  });

  test('replace_key_id omitted re-presents the list without starting a new flow (N-6)', async () => {
    const { flow, tradeosApi } = await reachAwaitReplace();
    const res = await flow.enter({ surface: 'mcp' });
    assert.equal(res.kind, 'await_replace');
    assert.equal(tradeosApi._calls.reissueKey.length, 0);
    assert.equal(tradeosApi._calls.provisionBt.length, 1, 'no new #5 POST on reentry');
  });

  test('deadline exceeded terminates with expired regardless of replace_key_id, and the NEXT call starts a fresh flow (N-4)', async () => {
    const { flow, clock, tradeosApi } = await reachAwaitReplace();
    clock.advance(10 * 60 * 1000); // past the 5-minute deadline
    const res = await flow.enter({ surface: 'mcp', replace_key_id: 'A' });
    assert.equal(res.kind, 'expired');

    const provisionCallsBefore = tradeosApi._calls.provisionBt.length;
    // keymeta is present in this fixture so the (2') gate does not re-fire; the next
    // call goes straight into a brand-new D-8 attempt (proven by a fresh #5 POST).
    // With this fixture's 2-key list it legitimately lands on AWAIT_REPLACE again —
    // the point is that it is a *fresh* attempt, not a resumption of the expired one.
    const next = await flow.enter({ surface: 'tty' });
    assert.notEqual(next.kind, 'expired');
    assert.equal(tradeosApi._calls.provisionBt.length, provisionCallsBefore + 1, 'the next call issues a brand-new #5 POST');
  });

  test('a concurrent second reentry call sees busy and does not fire a second #7b (D-20/P-13)', async () => {
    // Reach AWAIT_REPLACE first with the plain (ungated) listKeys, THEN swap in a
    // gated version for the reentry call only — gating the very first listKeys call
    // would deadlock reachAwaitReplace() itself (it awaits that same call to resolve).
    const { flow, tradeosApi } = await reachAwaitReplace();
    let releaseListKeys;
    const gate = new Promise((resolve) => { releaseListKeys = resolve; });
    tradeosApi.listKeys = async (token) => {
      tradeosApi._calls.listKeys.push({ token });
      await gate;
      return [
        { key_id: 'A', label: 'a', created_at: new Date().toISOString() },
        { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
      ];
    };
    const p1 = flow.enter({ surface: 'mcp', replace_key_id: 'A', confirm: true });
    // give the first call a tick to set the in-flight flag before the second races in
    await new Promise((r) => setTimeout(r, 5));
    const second = await flow.enter({ surface: 'mcp', replace_key_id: 'A', confirm: true });
    assert.equal(second.kind, 'busy');
    releaseListKeys();
    const first = await p1;
    assert.equal(first.kind, 'done');
    assert.equal(tradeosApi._calls.reissueKey.length, 1, 'only one #7b must fire');
  });
});

// ---------------------------------------------------------------------------
// H7 (Round 3): a stale cached key must not let (0)'s READY check swallow an
// in-progress AWAIT_REPLACE reentry. Before the fix, `printAwaitReplaceAndChoose`
// in the plugin's index.js called `enter({ surface:'tty', replace_key_id })`
// WITHOUT `confirm`, and (0) judged readiness from `readCached()`/`hasKey()`
// alone — a stale key on disk (exactly what this rotation is trying to
// replace) made that `true`, so the reentry bounced back to `ready` instead
// of reaching `completeReplace()`, looping "取り直しますか → 一覧 → 番号 →
// ready …" forever without ever completing. The fix makes (0) recognize an
// active AWAIT_REPLACE record (current + live deadline + held snapshot) and
// skip the READY check entirely in that case, independent of what the caller
// passes.
// ---------------------------------------------------------------------------
describe('H7 (Round 3): AWAIT_REPLACE reentry must not be swallowed by (0) READY', () => {
  test('a stale cached key does not make (0) short-circuit an in-progress AWAIT_REPLACE tty reentry (replace_key_id, no confirm)', async () => {
    const kp = makeKeyProvider({
      cached: 'stale-oidc-apikey-left-over-from-a-prior-process',
      keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' },
    });
    const list = [
      { key_id: 'A', label: 'a', created_at: new Date().toISOString() },
      { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
    ];
    const { flow, tradeosApi } = setupFlow({
      keyProvider: kp,
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => list,
      },
    });

    // 🔴 A cached key makes (0) READY fire on the VERY FIRST call (this is
    // correct — there is no AWAIT_REPLACE record yet at that point). Drive
    // through exactly what `--setup` would do — y (retake) / y (consent gate,
    // R-H86 offered-once) — to reach the device flow and land on C-2. The
    // cached key stays 'stale-...' throughout (keyProvider.writeCached() is
    // only called once completeReplace() actually succeeds below), so it is
    // STILL non-empty at the reentry call this test exists to check.
    const ready = await flow.enter({ surface: 'tty' });
    assert.equal(ready.kind, 'ready');
    const gated = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(gated.kind, 'confirm_required');
    const first = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(first.kind, 'await_replace');

    // 🔴 readCached() is STILL non-empty here (the stale key that predates
    // this attempt) — this reentry call intentionally omits `confirm`, which
    // is the exact shape the plugin used to send pre-fix (see the fixed
    // index.js's `printAwaitReplaceAndChoose`, which now also adds
    // `confirm:true` as a second, independent layer of the same fix).
    // 🔴 R-H3 (impl Phase B Round 1): this must now reach (1)/
    // awaitReplaceReentry (the H7 fix, unchanged) but NOT rotate without
    // `confirm:true` (the R-H3 fix, layered on top) — it fail-closes to
    // `await_replace` instead of the pre-R-H3 `done`.
    const res = await flow.enter({ surface: 'tty', replace_key_id: 'A' });
    assert.equal(res.kind, 'await_replace', 'H7: the reentry must reach (1)/awaitReplaceReentry, not bounce back to ready');
    assert.equal(tradeosApi._calls.reissueKey.length, 0, 'R-H3: no rotate without confirm:true');

    const confirmed = await flow.enter({ surface: 'tty', replace_key_id: 'A', confirm: true });
    assert.equal(confirmed.kind, 'done', 'H7 + R-H3 together: completeReplace() runs once confirm:true is supplied');
    assert.equal(tradeosApi._calls.reissueKey[0].opts.key_id, 'A');
  });

  test('replace_key_id omitted during an active AWAIT_REPLACE also reaches (1) — re-presents the list — despite a stale cached key', async () => {
    const kp = makeKeyProvider({ cached: 'stale-oidc-apikey', keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
    const list = [
      { key_id: 'A', label: 'a', created_at: new Date().toISOString() },
      { key_id: 'B', label: 'b', created_at: new Date().toISOString() },
    ];
    const { flow, tradeosApi } = setupFlow({
      keyProvider: kp,
      apiOverrides: {
        provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
        listKeys: async () => list,
      },
    });
    const ready = await flow.enter({ surface: 'tty' });
    assert.equal(ready.kind, 'ready');
    const gated = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(gated.kind, 'confirm_required');
    const first = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(first.kind, 'await_replace');
    const res = await flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'await_replace', 'must re-present the list (1)(ii), not short-circuit to ready');
    assert.equal(tradeosApi._calls.reissueKey.length, 0);
  });
});

// ---------------------------------------------------------------------------
// W21 / W25: (C-2) key listing formatting
// ---------------------------------------------------------------------------
test('W21/W25: AWAIT_REPLACE message numbers each key [n] (one line per key, hint inline), hides a malformed key_id as (invalid), and sanitizes/truncates date fields', async () => {
  const kp = makeKeyProvider({ keymeta: { key_id: 'NOT-IN-LIST', email: 'user@example.com' } });
  const list = [
    { key_id: 'not-32-hex-shaped', label: 'a', created_at: `bad\x01date${'z'.repeat(60)}`, last_used_at: null },
    { key_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', label: 'b - initial', created_at: '2026-01-01T00:00:00.000Z', last_used_at: '2026-01-02T00:00:00.000Z' },
  ];
  const { flow } = setupFlow({
    keyProvider: kp,
    apiOverrides: {
      provisionBt: async () => ({ status: 200, key_id: null, serverDate: null }),
      listKeys: async () => list,
    },
  });
  const res = await flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'await_replace');

  const lines = res.message.split('\n').filter((l) => /^\[\d+\]/.test(l));
  assert.equal(lines.length, 2, 'each key must occupy exactly one [n]-numbered line (no separate hint line for the - initial marker — W21)');
  assert.match(lines[0], /^\[1\] key_id: \(invalid\)/, 'a key_id failing the 32-hex shape check must render as (invalid) — W25');
  assert.match(lines[1], /^\[2\] key_id: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/);
  assert.ok(lines[1].includes('aux.awaitReplaceInitialHint'), 'the - initial hint must be appended to the SAME line as the key it describes — W21');

  assert.doesNotMatch(res.message, /\x01/, 'control characters in a server-supplied date field must be stripped — W25');
  const createdAtField = lines[0].match(/created_at: ([^/]*)\//)[1].trim();
  assert.ok(Array.from(createdAtField).length <= 40, `created_at must be truncated to 40 code points (W25), got ${Array.from(createdAtField).length}`);
});

// ---------------------------------------------------------------------------
// wait / browser vs device
// ---------------------------------------------------------------------------

// H6 (Round 2): surface:'tty' never returns a `started{userCode,...}` result
// (runDeviceFlow awaits `run()` synchronously and returns 'done'/'failed'
// directly), so `onDevicePrompt` is the ONLY channel that can present the
// device code/URL to a human before polling begins.
test('H6: onDevicePrompt fires exactly once, before polling starts, with the user code (tty)', async () => {
  let calls = [];
  let promptSeenBeforePoll = false;
  const { flow } = setupFlow({
    onDevicePrompt: (info) => { calls.push(info); },
    oidcOverrides: {
      startDevice: () => ({
        device_code: 'dc-h6', user_code: 'H6CD-0001',
        verification_uri: 'https://example.test/device',
        verification_uri_complete: 'https://example.test/device?user_code=H6CD-0001',
        expires_in: 900, interval: 5,
      }),
      pollDevice: async () => {
        // If the prompt hasn't fired by the time polling starts, the tty
        // user would be blocked with no code ever shown — that's the H6 bug.
        promptSeenBeforePoll = calls.length === 1;
        return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
      },
    },
  });
  await flow.enter({ surface: 'tty' }); // (2') gate: offer consent first
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'done');
  assert.equal(calls.length, 1, 'onDevicePrompt must fire exactly once per device flow attempt');
  assert.equal(promptSeenBeforePoll, true, 'onDevicePrompt must fire before pollDevice() is invoked');
  assert.equal(calls[0].userCode, 'H6CD-0001');
  assert.equal(calls[0].verificationUri, 'https://example.test/device');
  assert.equal(calls[0].verificationUriComplete, 'https://example.test/device?user_code=H6CD-0001');
  assert.equal(calls[0].expiresIn, 900);
});

test('H6: onDevicePrompt is optional — device flow completes normally when omitted', async () => {
  const { flow } = setupFlow({
    oidcOverrides: {
      pollDevice: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }),
    },
  });
  await flow.enter({ surface: 'tty' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'done');
});

test('device flow ignores wait:true and returns started immediately (N-8)', async () => {
  const { flow } = setupFlow({
    oidcOverrides: {
      pollDevice: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }),
    },
  });
  await flow.enter({ surface: 'mcp' }); // (2') gate: offer consent first
  const res = await flow.enter({ surface: 'mcp', wait: true, confirm: true });
  assert.equal(res.kind, 'started'); // pollDevice runs detached in the background regardless of wait:true (P-36)
  assert.ok(res.userCode);
  // 🔴 R-W6: every `started` result must carry a human-readable `message` —
  // an MCP client with no bespoke UI for userCode/verificationUri had
  // nothing to show the user before this fix.
  assert.ok(res.message, 'R-W6: started must carry a message');
  assert.match(res.message, new RegExp(res.userCode), 'the message must include the actual user code');
});

test('browser flow falls back to device after 60s / failed launch and returns started with a user code (N-9)', async () => {
  const { flow } = setupFlow({
    flow: 'browser',
    oidcOverrides: {
      startBrowser: () => ({ authUrl: 'https://idp/authorize', waitForToken: async () => null, close: () => {} }),
      launchBrowser: () => false,
    },
  });
  await flow.enter({ surface: 'mcp' }); // (2') gate: offer consent first
  const res = await flow.enter({ surface: 'mcp', wait: true, confirm: true });
  assert.equal(res.kind, 'started');
  assert.ok(res.userCode);
  assert.ok(res.message, 'R-W6: started must carry a message');
  assert.match(res.message, new RegExp(res.userCode));
});

// L1: Keycloak 26 requires PKCE on the device endpoint, so startDevice() returns
// a code_verifier that login-flow MUST forward to pollDevice() on BOTH device paths.
const DEVICE_VERIFIER_SENTINEL = 'sentinel-verifier-L1';
function verifierOverrides(seen) {
  return {
    startDevice: () => ({
      device_code: 'dc-l1', user_code: 'L1CD-0001', verification_uri: 'https://example.test/device',
      expires_in: 600, interval: 5, code_verifier: DEVICE_VERIFIER_SENTINEL,
    }),
    pollDevice: async (args) => {
      seen.push(args.code_verifier);
      return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
    },
  };
}

test('L1: direct device flow forwards startDevice().code_verifier to pollDevice()', async () => {
  const seen = [];
  const { flow } = setupFlow({ oidcOverrides: verifierOverrides(seen) });
  await flow.enter({ surface: 'tty' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'done');
  assert.deepEqual(seen, [DEVICE_VERIFIER_SENTINEL]);
});

test('L1: browser->device fallback forwards startDevice().code_verifier to pollDevice()', async () => {
  const seen = [];
  const { flow } = setupFlow({
    flow: 'browser',
    oidcOverrides: {
      ...verifierOverrides(seen),
      startBrowser: () => ({ authUrl: 'https://idp/authorize', waitForToken: async () => null, close: () => {} }),
      launchBrowser: () => true,
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'mcp', wait: true, confirm: true });
  assert.equal(res.kind, 'started');
  await new Promise((r) => setTimeout(r, 40)); // background fallback poll
  assert.deepEqual(seen, [DEVICE_VERIFIER_SENTINEL]);
});

// ---------------------------------------------------------------------------
// R-W6 (impl Phase B Round 1): `started` results must carry a `message`, and
// when oidc.js's R-M1 guard discards `verificationUri` (device-authorization
// response tried to redirect off the verified issuer host), the message must
// explain WHY the URL is missing rather than silently rendering nothing.
// ---------------------------------------------------------------------------
describe('R-W6: started carries a message, including the R-M1 "URL discarded" explanation', () => {
  test('device flow started: message includes the URL and the user code', async () => {
    const { flow } = setupFlow({
      oidcOverrides: {
        pollDevice: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }),
      },
    });
    await flow.enter({ surface: 'mcp' });
    const res = await flow.enter({ surface: 'mcp', confirm: true });
    assert.equal(res.kind, 'started');
    assert.ok(res.message);
    assert.match(res.message, new RegExp(res.userCode));
    assert.match(res.message, /verification_uri|http/, 'message should reference the URL somehow');
  });

  test('device flow started with verificationUri undefined (R-M1 host-mismatch discard): message explains why, does not render "undefined"', async () => {
    const { flow } = setupFlow({
      oidcOverrides: {
        startDevice: async () => ({
          device_code: 'dc', user_code: 'ABCD-1234', interval: 1, expires_in: 300,
          // both fields absent — exactly what oidc.js's R-M1 host check
          // produces when the endpoint tries to hand back an off-issuer URL.
        }),
        pollDevice: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }),
      },
    });
    await flow.enter({ surface: 'mcp' });
    const res = await flow.enter({ surface: 'mcp', confirm: true });
    assert.equal(res.kind, 'started');
    assert.equal(res.verificationUri, undefined);
    assert.ok(res.message);
    assert.doesNotMatch(res.message, /undefined/);
    assert.match(res.message, /ABCD-1234/, 'the user code is still worth showing even without a URL');
  });

  test('browser flow wait:false direct return: message references the auth URL (no user code exists for browser flow)', async () => {
    const { flow } = setupFlow({
      flow: 'browser',
      oidcOverrides: {
        startBrowser: () => ({ authUrl: 'https://idp/authorize?x=1', waitForToken: async () => null, close: () => {} }),
        launchBrowser: () => true,
      },
    });
    await flow.enter({ surface: 'mcp' });
    const res = await flow.enter({ surface: 'mcp', wait: false, confirm: true });
    assert.equal(res.kind, 'started');
    assert.equal(res.verificationUri, 'https://idp/authorize?x=1');
    assert.ok(res.message, 'R-W6: the wait:false direct browser-flow return must also carry a message');
    assert.match(res.message, /https:\/\/idp\/authorize/);
  });
});

test('browser flow + wait:true completes within the window and returns done (D-4)', async () => {
  const { flow } = setupFlow({
    flow: 'browser',
    oidcOverrides: {
      startBrowser: () => ({
        authUrl: 'https://idp/authorize',
        waitForToken: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }),
        close: () => {},
      }),
      launchBrowser: () => true,
    },
  });
  await flow.enter({ surface: 'mcp' }); // (2') gate: offer consent first
  const res = await flow.enter({ surface: 'mcp', wait: true, confirm: true });
  assert.equal(res.kind, 'done');
});

test('browser flow with wait omitted (default false) returns started with the authUrl immediately and finishes in the background (D-4)', async () => {
  let released;
  const gate = new Promise((r) => { released = r; });
  const { flow, keyProvider } = setupFlow({
    flow: 'browser',
    oidcOverrides: {
      startBrowser: () => ({
        authUrl: 'https://idp/authorize?x=1',
        waitForToken: async () => {
          await gate;
          return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
        },
        close: () => {},
      }),
      launchBrowser: () => true,
    },
  });
  await flow.enter({ surface: 'mcp' }); // (2') gate
  const res = await flow.enter({ surface: 'mcp', confirm: true });
  assert.equal(res.kind, 'started');
  assert.equal(res.verificationUri, 'https://idp/authorize?x=1');
  assert.equal(keyProvider._getApplied(), null, 'nothing applied yet — the flow is still running');
  // a second call while it is still running says "in progress"
  const busy = await flow.enter({ surface: 'mcp' });
  assert.equal(busy.kind, 'busy');
  released();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(keyProvider._getApplied(), 'the background continuation applied the key');
});

test('browser flow with wait:false that falls back to device keeps the user_code retrievable (D-3 / P-37)', async () => {
  let releasePoll;
  const pollGate = new Promise((r) => { releasePoll = r; });
  const { flow } = setupFlow({
    flow: 'browser',
    oidcOverrides: {
      startBrowser: () => ({ authUrl: 'https://idp/authorize', waitForToken: async () => null, close: () => {} }),
      launchBrowser: () => false, // Windows-style: we know it failed
      pollDevice: async () => {
        await pollGate;
        return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
      },
    },
  });
  await flow.enter({ surface: 'mcp' }); // (2') gate
  const res = await flow.enter({ surface: 'mcp', confirm: true });
  // launch failure is detectable, so the device code comes back right away
  assert.equal(res.kind, 'started');
  assert.equal(res.userCode, 'ABCD-1234');
  releasePoll();
  await new Promise((r) => setTimeout(r, 20));
});

test('an undelivered device code (browser wait:false -> 60s fallback) is handed to the NEXT tradeos_login (D-3 / P-37)', async () => {
  let releaseWait;
  const waitGate = new Promise((r) => { releaseWait = r; });
  let releasePoll;
  const pollGate = new Promise((r) => { releasePoll = r; });
  const { flow } = setupFlow({
    flow: 'browser',
    oidcOverrides: {
      startBrowser: () => ({
        authUrl: 'https://idp/authorize',
        waitForToken: async () => { await waitGate; return null; }, // stands in for the 60s timeout
        close: () => {},
      }),
      launchBrowser: () => true, // launch "succeeded" (Windows cannot tell)
      pollDevice: async () => { await pollGate; return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }; },
    },
  });
  await flow.enter({ surface: 'mcp' }); // (2') gate
  const started = await flow.enter({ surface: 'mcp', confirm: true });
  assert.equal(started.kind, 'started');
  assert.equal(started.userCode, undefined, 'browser leg has no user code yet');
  assert.equal(flow.pendingPrompt(), null);

  releaseWait();
  await new Promise((r) => setTimeout(r, 20));

  // the fallback happened with nobody listening — the code must still be reachable
  assert.equal(flow.pendingPrompt().userCode, 'ABCD-1234');
  const second = await flow.enter({ surface: 'mcp' });
  assert.equal(second.kind, 'started');
  assert.equal(second.userCode, 'ABCD-1234');
  // 🔴 R-W6: this `started` reentry must carry a message built from
  // `aux.started` (this test's fake guidance() stringifies its params, so
  // this also proves the userCode/verificationUri actually reach it).
  assert.ok(second.message, 'R-W6: started (mid device flow reentry) must carry a message');
  assert.match(second.message, /aux\.started/);
  assert.match(second.message, /ABCD-1234/);
  // ...and it is not re-offered a third time (N-2: the 2nd concurrent call says "in progress")
  const third = await flow.enter({ surface: 'mcp' });
  assert.equal(third.kind, 'busy');
  // 🔴 R-W5: this IS the whole device-flow attempt in progress (deadline up
  // to 300s), not a short acquireLock() critical section — must use the
  // 'device_flow' variant, not the default "最長30秒" text.
  assert.match(third.message, /device_flow/, 'R-W5: busy mid device-flow must use the device_flow variant');
  releasePoll();
  await new Promise((r) => setTimeout(r, 20));
});

// ---------------------------------------------------------------------------
// R-H1 (impl Phase B Round 1 / A-60): shouldContinue() must be wired to the
// epoch baseline, not hardcoded `() => true`. Before this fix, a logout that
// landed WHILE the flow was still waiting on the IdP (device polling / the
// browser callback) was never observed — the flow proceeded straight through
// to `beginAttemptAndProvision()`, which creates a BRAND NEW attempt whose
// own baseline trivially matches the post-logout state, so none of the
// existing 6 in-flow `matchesBaseline()` checkpoints ever saw a mismatch.
// Confirmed failing against the PRE-FIX code (asserted `done` instead of
// `failed`/`discarded`) before this fix landed — see the final report.
// ---------------------------------------------------------------------------
describe('R-H1: shouldContinue() observes a logout during the IdP wait', () => {
  // 🔴 N-W2 (2026-09-16): both tests below call `tokenStore.invalidate()`
  // directly on the SAME tokenStore instance createLoginFlow was built
  // with — that is exactly what a same-process `tradeos_logout` looks like
  // from mapOidcError()'s point of view (the live in-process counter moves
  // past the baseline it captured at prepare() time). Before N-W2,
  // BASELINE_UNAVAILABLE/ABORTED always said case.16 ("別のウィンドウで
  // ログアウト操作が行われた…"), which is simply false for a same-process
  // logout — these two now correctly assert case.10 ("ログアウトしました…",
  // the same self-process copy the post-#7b discard paths already use).
  // A genuinely OTHER-process logout (only the epoch FILE changes, the live
  // counter does not) is covered separately below by the BASELINE_UNAVAILABLE
  // test, which does not call invalidate() at all.
  test('device flow: a same-process logout mid-poll aborts via shouldContinue() and ends with case.10 discarded (self)', async () => {
    const { flow, tokenStore } = setupFlow({
      oidcOverrides: {
        pollDevice: async ({ shouldContinue }) => {
          // Simulate a logout landing WHILE the real oidc.js would still be
          // waiting on the IdP (this is exactly what a hardcoded
          // a hardcoded shouldContinue that always returns true could never observe).
          tokenStore.invalidate();
          if (!shouldContinue()) {
            const e = new Error('login was aborted');
            e.code = 'ABORTED';
            throw e;
          }
          return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
        },
      },
    });
    await flow.enter({ surface: 'mcp' }); // (2') gate
    const res = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(res.kind, 'failed');
    assert.equal(res.code, 'discarded');
    assert.equal(res.reason, 'self');
    assert.match(res.message, /case\.10/);
  });

  test('browser flow: a same-process logout mid-wait aborts via shouldContinue() and ends with case.10 discarded (self)', async () => {
    const { flow, tokenStore } = setupFlow({
      flow: 'browser',
      oidcOverrides: {
        startBrowser: () => ({
          authUrl: 'https://idp/authorize',
          waitForToken: async ({ shouldContinue }) => {
            tokenStore.invalidate();
            if (!shouldContinue()) {
              const e = new Error('login was aborted');
              e.code = 'ABORTED';
              throw e;
            }
            return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
          },
          close: () => {},
        }),
        launchBrowser: () => true,
      },
    });
    await flow.enter({ surface: 'mcp' }); // (2') gate
    const res = await flow.enter({ surface: 'mcp', wait: true, confirm: true });
    assert.equal(res.kind, 'failed');
    assert.equal(res.code, 'discarded');
    assert.equal(res.reason, 'self');
    assert.match(res.message, /case\.10/);
  });

  // 🔴 N-W2: unlike the two tests above, this one never calls
  // tokenStore.invalidate() — the live in-process counter never moves, only
  // `begin()` is monkeypatched to throw. noteDiscard()'s self/other
  // determination (`baseline.counter !== <live counter>`) therefore reports
  // 'other', so case.16 remains correct here — this is the genuinely
  // OTHER-process shape of the same event (only the epoch FILE would have
  // changed, from some other process, in the real BASELINE_UNAVAILABLE case).
  test('a BASELINE_UNAVAILABLE from tokenStore.begin() (epoch missing right as the token comes back) maps to case.16 when the local counter never moved (other-process shape, A-W4)', async () => {
    const { flow, tokenStore } = setupFlow({
      oidcOverrides: {
        pollDevice: async () => ({ access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }),
      },
    });
    const originalBegin = tokenStore.begin;
    tokenStore.begin = (...args) => {
      const e = new Error('epoch file is missing or empty; aborting login');
      e.code = 'BASELINE_UNAVAILABLE';
      throw e;
    };
    await flow.enter({ surface: 'mcp' });
    const res = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(res.kind, 'failed');
    assert.equal(res.code, 'discarded');
    assert.equal(res.reason, 'other');
    assert.match(res.message, /case\.16/);
    tokenStore.begin = originalBegin;
  });
});

// ---------------------------------------------------------------------------
// N-W1 (impl Phase B Round 2 / risks): the LAST shouldContinue() check inside
// oidc.pollDevice()/waitForToken() runs BEFORE the final IdP round trip that
// actually produces the token — a tradeos_logout landing in that residual gap
// (up to ~15s: the token-endpoint request's own timeout) went undetected,
// because tokenStore.begin() just snapshots whatever epoch/counter happen to
// be LIVE at call time as the new attempt's OWN baseline, instead of
// comparing against the baseline the flow actually started with.
// ---------------------------------------------------------------------------
describe('N-W1: a logout landing between the last shouldContinue() check and begin() is detected', () => {
  test('device flow: token comes back "clean" (last shouldContinue() was true) but a logout beat begin() to the punch', async () => {
    const { flow, tokenStore } = setupFlow({
      oidcOverrides: {
        pollDevice: async ({ shouldContinue }) => {
          assert.equal(shouldContinue(), true, 'no logout has happened yet at the last continue check');
          // Simulate the token-exchange round trip completing, and a
          // tradeos_logout landing, AFTER that last shouldContinue() check
          // but BEFORE beginAttemptAndProvision() runs — the actual TOCTOU
          // gap this closes.
          tokenStore.invalidate();
          return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
        },
      },
    });
    await flow.enter({ surface: 'mcp' }); // (2') gate
    const res = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(res.kind, 'failed', 'pre-fix this resolved kind:"done" — begin() silently adopted the post-logout epoch as its own baseline');
    assert.equal(res.code, 'discarded');
    assert.equal(res.reason, 'self');
    assert.match(res.message, /case\.10/);
  });

  test('browser flow: same TOCTOU gap on the waitForToken() -> beginAttemptAndProvision() path', async () => {
    const { flow, tokenStore } = setupFlow({
      flow: 'browser',
      oidcOverrides: {
        startBrowser: () => ({
          authUrl: 'https://idp/authorize',
          waitForToken: async ({ shouldContinue }) => {
            assert.equal(shouldContinue(), true);
            tokenStore.invalidate();
            return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
          },
          close: () => {},
        }),
        launchBrowser: () => true,
      },
    });
    await flow.enter({ surface: 'mcp' }); // (2') gate
    const res = await flow.enter({ surface: 'mcp', wait: true, confirm: true });
    assert.equal(res.kind, 'failed');
    assert.equal(res.code, 'discarded');
    assert.equal(res.reason, 'self');
    assert.match(res.message, /case\.10/);
  });
});

// ---------------------------------------------------------------------------
// N-W3: an ABORTED pollDevice()/waitForToken() must clear the pending
// device_code/URL it already published via setPendingPrompt() — otherwise
// tradeos_auth_status keeps showing a user_code for a login attempt that was
// already torn down by a logout, and a caller reading "pending" could be
// misled into thinking there is still something to complete.
// ---------------------------------------------------------------------------
describe('N-W3: ABORTED clears the pending device_code', () => {
  test('device flow: ABORTED mid-poll clears pendingPrompt() (was left dangling before this fix)', async () => {
    // 🔴 Gate pollDevice() (same technique as the N-2 "busy" test above) so
    // we can observe pendingPrompt() while the poll is genuinely still in
    // flight — the fake's un-gated form resolves as a same-tick microtask
    // and would race past the "started" assertion below.
    let releasePoll;
    const gate = new Promise((resolve) => { releasePoll = resolve; });
    const { flow, tokenStore } = setupFlow({
      oidcOverrides: {
        pollDevice: async ({ shouldContinue }) => {
          await gate;
          tokenStore.invalidate(); // a logout races the poll, after user_code was already shown
          if (!shouldContinue()) {
            const e = new Error('login was aborted');
            e.code = 'ABORTED';
            throw e;
          }
          return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
        },
      },
    });
    await flow.enter({ surface: 'mcp' }); // (2') gate
    const started = await flow.enter({ surface: 'mcp', confirm: true });
    assert.equal(started.kind, 'started');
    assert.ok(flow.pendingPrompt(), 'the device_code must be visible immediately after "started"');
    releasePoll();
    // allow the background continuation (the ABORTED catch) to settle
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(flow.pendingPrompt(), null, 'a dead device_code must not remain visible to tradeos_auth_status after ABORTED');
  });

  test('browser flow, device fallback: ABORTED on the fallback poll clears pendingPrompt()', async () => {
    const { flow, tokenStore } = setupFlow({
      flow: 'browser',
      oidcOverrides: {
        startBrowser: () => ({
          authUrl: 'https://idp/authorize',
          // Force the 60s-timeout fallback path immediately (no callback ever arrives).
          waitForToken: async () => null,
          close: () => {},
        }),
        launchBrowser: () => true,
        startDevice: () => ({
          device_code: 'DC-1', user_code: 'FALLBACK-CODE', verification_uri: 'https://idp/device', interval: 1, expires_in: 600,
        }),
        pollDevice: async ({ shouldContinue }) => {
          tokenStore.invalidate();
          if (!shouldContinue()) {
            const e = new Error('login was aborted');
            e.code = 'ABORTED';
            throw e;
          }
          return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' };
        },
      },
    });
    await flow.enter({ surface: 'mcp' }); // (2') gate
    const started = await flow.enter({ surface: 'mcp', wait: false, confirm: true });
    assert.equal(started.kind, 'started', 'wait:false browser flow returns immediately with the authUrl, before the device fallback even runs');
    // Let the background browser wait (immediate null) -> device fallback ->
    // setPendingPrompt() -> aborted pollDevice() all settle.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(flow.pendingPrompt(), null, 'the fallback device_code must not remain visible after ABORTED');
  });
});

// ---------------------------------------------------------------------------
// Epoch / logout interaction
// ---------------------------------------------------------------------------
test('a same-process logout after #5 (before GET #7 baseline check) aborts with discarded/⑯ (E-2 style)', async () => {
  const { flow, tokenStore } = setupFlow({
    apiOverrides: {
      provisionBt: async (token, opts, calls) => {
        // simulate a logout landing between #5 and the lock's baseline check
        tokenStore.invalidate();
        return { status: 201, key_id: 'K0', serverDate: new Date() };
      },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'discarded');
});

test('settle-time (post #7b) external epoch bump discards the freshly issued key and writes key_id-only keymeta (E-3/E-9)', async () => {
  let bumped = false;
  const { flow, tokenStore, keyProvider } = setupFlow({
    apiOverrides: {
      reissueKey: async (token, opts) => {
        if (!bumped) { tokenStore._externalBump(); bumped = true; }
        return { status: 201, api_key: 'shiny-new-key', key_id: opts.key_id || 'K0' };
      },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'discarded');
  assert.equal(keyProvider._getApplied(), null, 'the freshly issued key must never be applied in-memory');
  assert.equal(keyProvider._getCached(), null, 'the freshly issued key must never be cached to disk');
  const discard = tokenStore.lastDiscard();
  assert.equal(discard.reason, 'other');
});

test('a self logout mid-flow (own process) does not raise the "other process" notice (E-8)', async () => {
  const { flow, tokenStore } = setupFlow({
    apiOverrides: {
      reissueKey: async (token, opts) => {
        tokenStore.invalidate(); // this process's own logout -> reason 'self'
        return { status: 201, api_key: 'k', key_id: opts.key_id || 'K0' };
      },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.reason, 'self');
  // W9: the 6th-point (post-#7b) discard must use case.10 for 'self', same as
  // the 5th-point discard — not case.16 (which is reserved for 'other').
  assert.match(res.message, /case\.10\b/);
  assert.doesNotMatch(res.message, /case\.16\b/);
});

test('logout advances the epoch and a subsequent baseline check aborts an in-progress flow (E-1 style)', async () => {
  const clock = makeClock();
  const tokenStore = makeTokenStore(clock);
  const { flow } = setupFlow({
    clock,
    tokenStore,
    apiOverrides: {
      listKeys: async () => { tokenStore.invalidate(); return []; },
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'discarded');
});

// ---------------------------------------------------------------------------
// Cross-process lock
// ---------------------------------------------------------------------------
test('the cross-process lock lets only one #7b through when two flows race for the same directory (L-1)', async () => {
  const dir = makeTmpDir();
  const clock = makeClock();
  const guidance = makeGuidance();

  function build() {
    const tokenStore = makeTokenStore(clock);
    const keyProvider = makeKeyProvider();
    const tradeosApi = makeTradeosApi({
      listKeys: async () => { await new Promise((r) => setTimeout(r, 10)); return []; },
    });
    const oidc = makeOidc();
    const flow = createLoginFlow({
      oidc, tradeosApi, tokenStore, keyProvider, guidance, dir,
      flow: 'device', mode: 'oidc', modeSource: 'none',
      legacyKeyPresent: false, canReturnToLegacy: false, hostname: 'h', now: clock.now,
    });
    return { flow, tradeosApi };
  }

  const a = build();
  const b = build();
  // 🔴 device + surface:'mcp' returns `started` immediately and finishes D-8 in a
  // detached background task (P-36) — that would make this race untestable via a
  // plain Promise.all. Use surface:'tty' instead, which blocks synchronously all
  // the way through D-8, so the race is directly observable here.
  await a.flow.enter({ surface: 'tty' });
  await b.flow.enter({ surface: 'tty' });

  const [ra, rb] = await Promise.all([
    a.flow.enter({ surface: 'tty', confirm: true }),
    b.flow.enter({ surface: 'tty', confirm: true }),
  ]);
  const totalReissues = a.tradeosApi._calls.reissueKey.length + b.tradeosApi._calls.reissueKey.length;
  assert.equal(totalReissues, 1, 'the lock must serialize the critical section so only one #7b is ever sent');
  const kinds = [ra.kind, rb.kind].sort();
  assert.deepEqual(kinds, ['busy', 'done']);
});

test('a stale lock (dead pid) can be reclaimed', async () => {
  const dir = makeTmpDir();
  fs.writeFileSync(
    path.join(dir, '.oidc-login.lock'),
    JSON.stringify({ pid: 999999999, nonce: 'dead', acquired_at: Date.now() }),
    { mode: 0o600 },
  );
  const clock = makeClock();
  const tokenStore = makeTokenStore(clock);
  const keyProvider = makeKeyProvider();
  const tradeosApi = makeTradeosApi();
  const oidc = makeOidc();
  const flow2 = createLoginFlow({
    oidc, tradeosApi, tokenStore, keyProvider, guidance: makeGuidance(), dir,
    flow: 'device', mode: 'oidc', modeSource: 'none',
    legacyKeyPresent: false, canReturnToLegacy: false, hostname: 'h', now: clock.now,
  });
  await flow2.enter({ surface: 'tty' });
  const res = await flow2.enter({ surface: 'tty', confirm: true });
  assert.equal(res.kind, 'done');
});

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------
test('legacy mode always returns kind:legacy and never touches the IdP', async () => {
  const { flow, tradeosApi } = setupFlow({ mode: 'legacy', modeSource: 'argv' });
  const res = await flow.enter({ surface: 'mcp' });
  assert.equal(res.kind, 'legacy');
  assert.equal(tradeosApi._calls.provisionBt.length, 0);
});

test('mode legacy-cache uses the dedicated block.legacyCacheLogin guidance key (A-W2: single source of truth in login-flow.js)', async () => {
  const { flow } = setupFlow({ mode: 'legacy', modeSource: 'legacy-cache' });
  const res = await flow.enter({ surface: 'mcp' });
  assert.match(res.message, /block\.legacyCacheLogin/);
});

test('mode legacy (credentials) uses entry.legacy with legacyCache:false', async () => {
  const { flow } = setupFlow({ mode: 'legacy', modeSource: 'argv' });
  const res = await flow.enter({ surface: 'mcp' });
  assert.match(res.message, /entry\.legacy/);
  assert.match(res.message, /legacyCache.*false/);
});

test('READY short-circuits for mcp regardless of confirm', async () => {
  const kp = makeKeyProvider();
  kp.applyKey('already-applied');
  const { flow, tradeosApi } = setupFlow({ keyProvider: kp });
  const res = await flow.enter({ surface: 'mcp', confirm: true });
  assert.equal(res.kind, 'ready');
  assert.equal(tradeosApi._calls.provisionBt.length, 0);
});

test('a concurrent enter() while a device poll is in flight returns busy (N-2)', async () => {
  let releasePoll;
  const gate = new Promise((resolve) => { releasePoll = resolve; });
  const { flow } = setupFlow({
    oidcOverrides: {
      pollDevice: async () => { await gate; return { access_token: 't', expires_in: 300, sub: 'sub-1', email: 'a@b.c' }; },
    },
  });
  await flow.enter({ surface: 'mcp' }); // gate
  const started = await flow.enter({ surface: 'mcp', confirm: true });
  assert.equal(started.kind, 'started');
  const busy = await flow.enter({ surface: 'mcp' });
  assert.equal(busy.kind, 'busy');
  releasePoll();
  // allow the background continuation to settle before the test process exits
  await new Promise((r) => setTimeout(r, 20));
});

// ---------------------------------------------------------------------------
// G5 reconciliation: oidc.js's startDevice()/startBrowser() are ASYNC (G1), so
// login-flow must await them. The original G4 mocks returned plain objects and
// hid a real defect: `oidc.startDevice()` returned a Promise whose `.user_code`
// was undefined, i.e. every real device login would have shown "undefined".
// ---------------------------------------------------------------------------
test('startDevice() returning a Promise (the real oidc.js shape) still yields a user code', async () => {
  const { flow } = setupFlow({
    oidcOverrides: {
      startDevice: async () => ({
        device_code: 'dc-1', user_code: 'WXYZ-9999', verification_uri: 'https://example.test/device', interval: 5,
      }),
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'mcp', confirm: true });
  assert.equal(res.kind, 'started');
  assert.equal(res.userCode, 'WXYZ-9999');
});

test('startBrowser() returning a Promise (the real oidc.js shape) still yields an authUrl', async () => {
  const { flow } = setupFlow({
    flow: 'browser',
    oidcOverrides: {
      startBrowser: async () => ({
        authUrl: 'https://idp/authorize?real=1',
        waitForToken: async () => new Promise(() => {}), // never settles during the test
        close: () => {},
      }),
      launchBrowser: () => true,
    },
  });
  await flow.enter({ surface: 'mcp' });
  const res = await flow.enter({ surface: 'mcp', confirm: true });
  assert.equal(res.kind, 'started');
  assert.equal(res.verificationUri, 'https://idp/authorize?real=1');
});

// ---------------------------------------------------------------------------
// G5 reconciliation: logout ⑮ writes `clear_failed_at` through the keymeta
// helper OWNED BY login-flow (key-providers has no markClearFailed — its面 is
// the 13 functions of §2.8 and must not grow a 14th).
// ---------------------------------------------------------------------------
describe('markClearFailed (logout ⑮ keymeta write)', () => {
  test('adds clear_failed_at while preserving the existing keymeta fields', () => {
    const { flow, dir } = setupFlow();
    const keymetaFile = path.join(dir, 'oidc-keymeta.json');
    fs.writeFileSync(keymetaFile, JSON.stringify({ key_id: 'K9', issued_at: 111, route: 'issue', email: 'a@b.c' }));
    assert.equal(flow.markClearFailed('2026-09-11T00:00:00.000Z'), true);
    const after = JSON.parse(fs.readFileSync(keymetaFile, 'utf8'));
    assert.equal(after.clear_failed_at, '2026-09-11T00:00:00.000Z');
    assert.equal(after.key_id, 'K9');
    assert.equal(after.email, 'a@b.c');
  });

  test('writes a keymeta file even when none existed', () => {
    const { flow, dir } = setupFlow();
    assert.equal(flow.markClearFailed('2026-09-11T00:00:00.000Z'), true);
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'oidc-keymeta.json'), 'utf8'));
    assert.equal(after.clear_failed_at, '2026-09-11T00:00:00.000Z');
  });
});

// 利用規約への同意: 403 legal_consent_required / 503 legal_consent_unavailable は case.8 の variant（再試行しない）。
for (const [status, code] of [[403, 'legal_consent_required'], [503, 'legal_consent_unavailable']]) {
  test(`LC: provision-bt ${status} ${code} ends failed with case.8 variant ${code}, no retry`, async () => {
    const { flow, tradeosApi } = setupFlow({
      apiOverrides: {
        provisionBt: async () => { const e = new Error('x'); e.status = status; e.code = code; throw e; },
      },
    });
    await flow.enter({ surface: 'mcp' });
    const res = await flow.enter({ surface: 'tty', confirm: true });
    assert.equal(res.kind, 'failed');
    assert.equal(res.code, code);
    assert.match(res.message, new RegExp(`case\\.8\\|tty\\|\\{"variant":"${code}"\\}`));
    assert.equal(tradeosApi._calls.provisionBt.length, 1);
    assert.equal(tradeosApi._calls.listKeys.length, 0);
  });
}
