// 0.7.0 — the RT stage of the OIDC login (spec §1.5 / D-9 ①〜④ / §5 #12 W5).
//
// Uses the REAL token-store.js (per-purpose take, shared deadline,
// matchesBaseline against the epoch file), the REAL OIDC key providers (files
// in a temp dir) and the REAL auth-guidance.js. Only the IdP and the TradeOS
// API are faked. Nothing here touches the network or ~/.tradeos.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLoginFlow } from '../login-flow.js';
import { createTokenStore } from '../token-store.js';
import { createOidcProvider } from '../key-providers.js';
import { guidance } from '../auth-guidance.js';
import { TradeosApiError } from '../tradeos-api.js';

const HEX = (c) => c.repeat(32);
const BT_KEY_ID = HEX('b');
const FP = (k) => crypto.createHash('sha256').update(String(k)).digest('hex');

let dirs = [];
afterEach(() => {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  dirs = [];
});

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function apiError(status, code, extra = {}) {
  return new TradeosApiError(`fake ${status}`, { status, code, ...extra });
}

function setup({ rtList, rtReissue, btReissue, rtKeymeta = null, withRt = true, clock = makeClock(), btCached = null, rtCached = null, btKeymeta, pollEmail = 'user@example.com' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-login-rt-'));
  dirs.push(dir);
  // A keymeta for BT with the token's email: no consent gate, identity matches,
  // and D-8 takes (B) for BT (rotate the device's own key).
  // 🔴 H1: keymeta records the fingerprint of the key file it describes (written
  // only after a successful writeCached), so a cached BT key gets a matching one.
  const btKm = btKeymeta !== undefined
    ? btKeymeta
    : { key_id: BT_KEY_ID, email: 'user@example.com', ...(btCached ? { key_fp: FP(btCached) } : {}) };
  fs.writeFileSync(path.join(dir, 'oidc-keymeta.json'), JSON.stringify(btKm));
  if (rtKeymeta) fs.writeFileSync(path.join(dir, 'oidc-rt-keymeta.json'), JSON.stringify(rtKeymeta));
  if (btCached) fs.writeFileSync(path.join(dir, 'oidc-apikey'), btCached);
  if (rtCached) fs.writeFileSync(path.join(dir, 'oidc-rt-apikey'), rtCached);

  const tokenStore = createTokenStore({ dir, now: clock.now });
  const upBd = { apiKey: btCached, initialized: false, sessionId: null };
  const upRt = { apiKey: rtCached, initialized: false, sessionId: null };
  const bdProvider = createOidcProvider({
    id: 'bd', up: upBd, cacheFile: path.join(dir, 'oidc-apikey'), keymetaFile: path.join(dir, 'oidc-keymeta.json'), gateFile: path.join(dir, 'oidc-gate.json'),
  });
  const rtProvider = createOidcProvider({
    id: 'rt', up: upRt, cacheFile: path.join(dir, 'oidc-rt-apikey'), keymetaFile: path.join(dir, 'oidc-rt-keymeta.json'), gateFile: path.join(dir, 'oidc-gate.json'),
  });

  const calls = { listKeys: [], reissueKey: [], listRtKeys: [], reissueRtKey: [], pollDevice: 0 };
  const ctx = { dir, tokenStore, clock };
  const tradeosApi = {
    provisionBt: async () => ({ status: 200, serverDate: null }),
    listKeys: async (tok) => { calls.listKeys.push(tok); return [{ key_id: BT_KEY_ID, label: 'h', created_at: null, last_used_at: null }]; },
    reissueKey: async (tok, body) => {
      calls.reissueKey.push({ tok, body });
      if (btReissue) return btReissue(tok, body, ctx);
      return { status: 200, api_key: 'bt-new-key', key_id: HEX('c') };
    },
    listRtKeys: async (tok) => {
      calls.listRtKeys.push(tok);
      return rtList ? rtList(tok, ctx) : [];
    },
    reissueRtKey: async (tok, body) => {
      calls.reissueRtKey.push({ tok, body });
      if (rtReissue) return rtReissue(tok, body, ctx);
      return { status: 201, api_key: 'rt-new-key', key_id: HEX('d') };
    },
  };
  const outcomes = [];
  const flow = createLoginFlow({
    oidc: {
      startDevice: async () => ({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://idp/device', interval: 1, expires_in: 300 }),
      pollDevice: async () => (calls.pollDevice++, { access_token: 'tok-1', expires_in: 300, sub: 'sub-1', email: pollEmail }),
      startBrowser: async () => { throw new Error('unused'); },
      launchBrowser: async () => false,
    },
    tradeosApi,
    tokenStore,
    keyProvider: bdProvider,
    guidance,
    dir,
    flow: 'device',
    mode: 'oidc',
    modeSource: 'none',
    legacyKeyPresent: false,
    canReturnToLegacy: false,
    hostname: 'test-host',
    now: clock.now,
    rtKeyProvider: withRt ? rtProvider : undefined,
    onRtOutcome: (o) => outcomes.push(o),
  });
  return { flow, dir, calls, outcomes, upBd, upRt, tokenStore, clock };
}

const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const exists = (dir, f) => fs.existsSync(path.join(dir, f));

test('RT (A): after the BT key is saved, the RT key is fetched in the same attempt with the same token (per-purpose take)', async () => {
  const s = setup();
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-new-key');
  assert.equal(read(s.dir, 'oidc-rt-apikey'), 'rt-new-key');
  assert.equal(s.upRt.apiKey, 'rt-new-key', 'applied to the RT upstream');
  assert.equal(s.calls.reissueRtKey.length, 1);
  assert.equal(s.calls.reissueRtKey[0].tok, 'tok-1', 'the RT POST had a Bearer even though BT already took the token');
  assert.equal(s.calls.reissueRtKey[0].body.key_id, undefined, '(A): empty list -> issue without key_id');
  assert.equal(s.calls.reissueRtKey[0].body.label, 'test-host', 'label is always sent');
  const km = JSON.parse(read(s.dir, 'oidc-rt-keymeta.json'));
  assert.equal(km.key_id, HEX('d'));
  assert.equal(km.route, 'issue');
  assert.deepEqual(s.outcomes, [{ status: 'ok' }]);
  assert.match(res.message, /リアルトレードの鍵も取得しました/);
  assert.equal(res.rt.status, 'ok');
  assert.equal(s.tokenStore.current(), null, 'the attempt ended after the RT stage');
});

test('RT (B): the device\'s own previous RT key (keymeta key_id in the list) is rotated', async () => {
  const s = setup({
    rtKeymeta: { key_id: HEX('e'), email: 'user@example.com' },
    rtList: () => [{ key_id: HEX('e'), label: 'test-host', created_at: null, last_used_at: null }],
  });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.equal(s.calls.listRtKeys.length, 2, '(B) re-reads the list right before POST');
  assert.equal(s.calls.reissueRtKey[0].body.key_id, HEX('e'));
  assert.equal(JSON.parse(read(s.dir, 'oidc-rt-keymeta.json')).route, 'rotate');
});

for (const [label, where, err, code, re] of [
  ['404 not_linked', 'list', apiError(404, 'not_linked'), 'not_linked', /アプリ一覧から RT を連携してください/],
  ['503 backend_not_linkable', 'list', apiError(503, 'backend_not_linkable'), 'backend_not_linkable', /まだ準備中/],
  ['403 entitlement_inactive', 'reissue', apiError(403, 'entitlement_inactive'), 'entitlement_inactive', /ご契約が有効でないため、リアルトレードの鍵を発行できません/],
  ['409 rekeying', 'list', apiError(409, 'rekeying'), 'rekeying', /差し替え手続き中/],
  ['409 account_disabled', 'reissue', apiError(409, 'account_disabled'), 'account_disabled', /口座の切り替え/],
  ['429 rate_limited', 'reissue', apiError(429, 'rate_limited', { retryAfterSec: 120 }), 'rate_limited', /約2分後/],
  ['403 legal_consent_required', 'reissue', apiError(403, 'legal_consent_required'), 'legal_consent_required', /https:\/\/tradeos\.tokyo\/consent で同意/],
  ['503 legal_consent_unavailable', 'reissue', apiError(503, 'legal_consent_unavailable'), 'legal_consent_unavailable', /一時的に確認できません/],
  ['400 key_id_required', 'reissue', apiError(400, 'key_id_required'), 'key_state_changed', /鍵の状態が変わりました/],
  ['500 on POST', 'reissue', apiError(500, undefined), 'reissue_uncertain', /発行されている可能性/],
]) {
  test(`§1.5 ${label}: RT-only failure — BT stays done, the code is recorded, the right wording is shown`, async () => {
    const s = setup(where === 'list'
      ? { rtList: () => { throw err; } }
      : { rtReissue: () => { throw err; } });
    const res = await s.flow.enter({ surface: 'tty' });
    assert.equal(res.kind, 'done', 'the BT login is not undone by an RT failure');
    assert.equal(read(s.dir, 'oidc-apikey'), 'bt-new-key');
    assert.equal(exists(s.dir, 'oidc-rt-apikey'), false);
    assert.equal(res.rt.status, 'failed');
    assert.equal(res.rt.code, code);
    assert.equal(s.outcomes.length, 1);
    assert.equal(s.outcomes[0].code, code);
    if (code === 'rate_limited') assert.equal(s.outcomes[0].retryAfterSec, 120);
    assert.match(res.message, re);
    assert.match(res.message, /バックテストはこのまま使えます/);
    assert.doesNotMatch(res.message, /KEY_BAD_TIER|KEY_AUTH|クライアントの更新/);
  });
}

test('D-9 ③: a logout (epoch change) between the RT POST and the save -> the RT key is NOT saved, keymeta records it for the next (B)', async () => {
  const s = setup({
    rtReissue: (tok, body, ctx) => {
      fs.writeFileSync(path.join(ctx.dir, 'oidc-epoch'), 'bumped-by-another-process');
      return { status: 201, api_key: 'rt-orphan', key_id: HEX('f') };
    },
  });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done', 'BT was already saved before the RT stage');
  assert.equal(exists(s.dir, 'oidc-rt-apikey'), false, 'matchesBaseline failed: the RT key is discarded');
  assert.equal(s.upRt.apiKey, null);
  const km = JSON.parse(read(s.dir, 'oidc-rt-keymeta.json'));
  assert.equal(km.key_id, HEX('f'));
  assert.ok(km.discarded_at);
  assert.equal(res.rt.code, 'discarded');
});

test('D-9 ②: the RT stage honours the shared deadline — EXPIRED fails RT only', async () => {
  const s = setup({
    btReissue: (tok, body, ctx) => {
      ctx.clock.advance(400_000); // past the attempt deadline (clamped to <= 300s)
      return { status: 200, api_key: 'bt-new-key', key_id: HEX('c') };
    },
  });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-new-key');
  assert.equal(res.rt.code, 'expired');
  assert.equal(s.calls.reissueRtKey.length, 0, 'no RT POST once the token deadline is gone');
});

test('W5 (C-2): RT cap reached -> BT done + RT list; replace_key_id + confirm completes the RT rotate in the same attempt', async () => {
  const keys = [
    { key_id: HEX('1'), label: 'pc-a', created_at: '2026-09-01T00:00:00Z', last_used_at: null },
    { key_id: HEX('2'), label: 'pc-b', created_at: '2026-09-02T00:00:00Z', last_used_at: null },
  ];
  const s = setup({ rtList: () => keys });
  const first = await s.flow.enter({ surface: 'mcp', confirm: false });
  // mcp + device returns `started` immediately; wait for the background run.
  assert.equal(first.kind, 'started');
  for (let i = 0; i < 50 && !(s.outcomes.length); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(s.outcomes, [{ status: 'failed', code: 'await_replace' }]);
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-new-key', 'BT is done');
  assert.equal(s.calls.reissueRtKey.length, 0, 'cap reached: nothing is issued without a human choice');

  const noConfirm = await s.flow.enter({ surface: 'mcp', replace_key_id: HEX('2') });
  assert.equal(noConfirm.kind, 'await_replace');
  assert.match(noConfirm.message, /リアルトレードの鍵が上限/);

  const done = await s.flow.enter({ surface: 'mcp', replace_key_id: HEX('2'), confirm: true });
  assert.equal(done.kind, 'done');
  assert.equal(done.purpose, 'rt');
  assert.equal(s.calls.reissueRtKey.length, 1);
  assert.equal(s.calls.reissueRtKey[0].body.key_id, HEX('2'));
  assert.equal(read(s.dir, 'oidc-rt-apikey'), 'rt-new-key');
  assert.deepEqual(s.outcomes.at(-1), { status: 'ok' });
  assert.equal(s.tokenStore.current(), null);
});

test('without an RT provider (plugin / --setup) the RT stage is skipped entirely (0.6.0 behaviour)', async () => {
  const s = setup({ withRt: false });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.equal(res.rt, undefined);
  assert.equal(s.calls.listRtKeys.length, 0);
  assert.equal(s.calls.reissueRtKey.length, 0);
});

// 2026-10-03 決定: 「既にログイン済み」は BT と RT の両方の鍵があるときだけ。
test('BT key only: tradeos_login goes to the IdP, keeps the BT key as is (no #7b), and saves the RT key', async () => {
  const s = setup({ btCached: 'bt-old-key' });
  const res = await s.flow.enter({ surface: 'mcp' });
  assert.equal(res.kind, 'started', 'not short-circuited to ready while the RT key is missing');
  for (let i = 0; i < 50 && !s.outcomes.length; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.calls.pollDevice, 1, 'the IdP flow ran');
  assert.equal(s.calls.reissueKey.length, 0, 'no BT POST: the BT key is kept');
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-old-key', 'BT key file unchanged');
  assert.equal(JSON.parse(read(s.dir, 'oidc-keymeta.json')).key_id, BT_KEY_ID, 'BT keymeta unchanged');
  assert.equal(s.upBd.apiKey, 'bt-old-key');
  assert.equal(read(s.dir, 'oidc-rt-apikey'), 'rt-new-key', 'the RT key is saved');
  assert.deepEqual(s.outcomes, [{ status: 'ok' }]);
  assert.equal(s.tokenStore.current(), null);
});

test('BT key only (tty): same keep path returns done with route keep', async () => {
  const s = setup({ btCached: 'bt-old-key' });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.equal(res.route, 'keep');
  assert.equal(res.rt.status, 'ok');
  assert.equal(s.calls.reissueKey.length, 0);
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-old-key');
});

test('BT and RT keys both present: tradeos_login answers "already logged in" immediately', async () => {
  for (const surface of ['mcp', 'tty']) {
    const s = setup({ btCached: 'bt-old-key', rtCached: 'rt-old-key' });
    const res = await s.flow.enter({ surface });
    assert.equal(res.kind, 'ready', surface);
    assert.match(res.message, /既にログイン済み/);
    assert.equal(s.calls.pollDevice, 0, 'no IdP round trip');
    assert.equal(s.calls.listRtKeys.length, 0);
  }
});

// ---------------------------------------------------------------------------
// 実装後レビュー H1: keep は「keymeta が鍵ファイルの鍵を指している」ときだけ。
// ---------------------------------------------------------------------------

test('H1 (c): keymeta key_fp is written after a successful save (BT and RT) and matches the key file', async () => {
  const s = setup();
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.equal(JSON.parse(read(s.dir, 'oidc-keymeta.json')).key_fp, FP('bt-new-key'));
  assert.equal(JSON.parse(read(s.dir, 'oidc-rt-keymeta.json')).key_fp, FP('rt-new-key'));
  assert.doesNotMatch(res.message, new RegExp(FP('bt-new-key')), 'the fingerprint is never shown');
});

test('H1 (a): same email, but the key file and keymeta disagree (keymeta write failed earlier) -> no keep, D-8 (B) rotates', async () => {
  const s = setup({ btCached: 'bt-file-key', btKeymeta: { key_id: BT_KEY_ID, email: 'user@example.com', key_fp: FP('bt-some-other-key') } });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.notEqual(res.route, 'keep');
  assert.equal(res.route, 'rotate');
  assert.equal(s.calls.reissueKey.length, 1, 'BT #7b ran');
  assert.equal(s.calls.reissueKey[0].body.key_id, BT_KEY_ID);
  assert.equal(s.upBd.apiKey, 'bt-new-key', 'the mismatched file key is never applied');
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-new-key');
});

test('H1 (b): A logs out, B logs in but B\'s keymeta write fails, then A logs in -> B\'s key is not kept or applied as A', async () => {
  // The key file holds B's key; keymeta still describes A's key (with A's
  // email and A's fingerprint) because B's keymeta write failed.
  const s = setup({
    pollEmail: 'a@example.com',
    btCached: 'bt-key-of-B',
    btKeymeta: { key_id: BT_KEY_ID, email: 'a@example.com', key_fp: FP('bt-key-of-A') },
  });
  s.upBd.apiKey = null; // A's process after logout
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.notEqual(res.route, 'keep');
  assert.equal(s.calls.reissueKey.length, 1, 'D-8 path instead of keep');
  assert.notEqual(s.upBd.apiKey, 'bt-key-of-B', 'B\'s key is never applied for A');
  assert.equal(s.upBd.apiKey, 'bt-new-key');
});

test('H1 (b2): file written but keymeta is from cache_write_failed (no key_fp, other account) -> no keep', async () => {
  const s = setup({
    pollEmail: 'a@example.com',
    btCached: 'bt-key-of-B',
    btKeymeta: { key_id: BT_KEY_ID, email: 'a@example.com' },
  });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.notEqual(res.route, 'keep');
  assert.notEqual(s.upBd.apiKey, 'bt-key-of-B');
});

test('H1 (d): a 0.6.0 keymeta without key_fp -> no keep (BT is rotated once, spec D-8 (B))', async () => {
  const s = setup({ btCached: 'bt-old-key', btKeymeta: { key_id: BT_KEY_ID, email: 'user@example.com' } });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done');
  assert.equal(res.route, 'rotate');
  assert.equal(s.calls.reissueKey.length, 1);
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-new-key');
  assert.equal(read(s.dir, 'oidc-rt-apikey'), 'rt-new-key');
});

test('H1: BT cache_write_failed (④\') leaves a keymeta WITHOUT key_fp, so a later login cannot keep the stale file', async () => {
  const s = setup({ btCached: 'bt-old-key' });
  // Make the BT key file unwritable by turning it into a directory.
  fs.rmSync(path.join(s.dir, 'oidc-apikey'));
  fs.mkdirSync(path.join(s.dir, 'oidc-apikey'));
  s.upBd.apiKey = null;
  // Force the D-8 path (no keep) by using a keymeta without key_fp.
  fs.writeFileSync(path.join(s.dir, 'oidc-keymeta.json'), JSON.stringify({ key_id: BT_KEY_ID, email: 'user@example.com' }));
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'cache_write_failed');
  const km = JSON.parse(read(s.dir, 'oidc-keymeta.json'));
  assert.equal(km.key_fp, undefined, 'no fingerprint for a key that never reached the file');
});

// 実装後レビュー W1: mcp の「既にログイン済み」は RT もメモリ基準（BT と同じ）。
test('W1: mcp — RT key file written by another process but not in this process\'s memory -> not "ready", login proceeds', async () => {
  const s = setup({ btCached: 'bt-old-key', rtCached: 'rt-from-other-process' });
  s.upRt.apiKey = null; // this process never loaded it
  const res = await s.flow.enter({ surface: 'mcp' });
  assert.notEqual(res.kind, 'ready');
  assert.equal(res.kind, 'started');
  for (let i = 0; i < 50 && !s.outcomes.length; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(s.upRt.apiKey, 'after the login this process has an RT key in memory');
});

// ---------------------------------------------------------------------------
// 0.7.0 残差の是正（§5 #12 W2〜W5・plugin W2）
// ---------------------------------------------------------------------------

// 同じプロセスの tradeos_logout と同じ後始末（local-tools.js handleLogout）:
// invalidate → BT / RT の鍵ファイルを消す → 両 upstream を resetKey。
function logoutInProcess(s) {
  s.tokenStore.invalidate();
  for (const f of ['oidc-apikey', 'oidc-rt-apikey']) {
    try { fs.unlinkSync(path.join(s.dir, f)); } catch { /* ENOENT ok */ }
  }
  s.upBd.apiKey = null;
  s.upRt.apiKey = null;
}

test('残差 W2: a same-process logout while the RT stage waits -> not a BT "done"; the response says the login was cut by the logout', async () => {
  let s = null;
  s = setup({
    rtReissue: () => {
      logoutInProcess(s);
      return { status: 201, api_key: 'rt-orphan', key_id: HEX('f') };
    },
  });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'failed', 'a logout during the RT stage must not come back as BT done');
  assert.equal(res.code, 'discarded');
  assert.equal(res.reason, 'self');
  assert.match(res.message, /ログアウトしました/);
  assert.match(res.message, /リアルトレードの鍵の取得中にログアウト操作が検出されたため/);
  assert.doesNotMatch(res.message, /ログインが完了しました/);
  assert.doesNotMatch(res.message, /バックテストはこのまま使えます/);
  assert.equal(exists(s.dir, 'oidc-apikey'), false);
  assert.equal(exists(s.dir, 'oidc-rt-apikey'), false);
  assert.equal(s.upBd.apiKey, null);
  assert.equal(s.upRt.apiKey, null);
  assert.equal(s.tokenStore.current(), null);
});

test('残差 W2: same, on the keep path (BT key kept, RT only) -> not "done" either', async () => {
  let s = null;
  s = setup({
    btCached: 'bt-old-key',
    rtList: () => { logoutInProcess(s); return []; },
  });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'failed');
  assert.equal(res.code, 'discarded');
  assert.equal(res.reason, 'self');
  assert.doesNotMatch(res.message, /ログインが完了しました/);
  assert.equal(s.upBd.apiKey, null, 'the kept BT key is not re-applied after the logout');
});

test('残差 W3: the RT discard record names the actual reason — self (this process logged out)', async () => {
  let s = null;
  s = setup({
    rtReissue: () => {
      logoutInProcess(s);
      return { status: 201, api_key: 'rt-orphan', key_id: HEX('f') };
    },
  });
  await s.flow.enter({ surface: 'tty' });
  const km = JSON.parse(read(s.dir, 'oidc-rt-keymeta.json'));
  assert.equal(km.key_id, HEX('f'));
  assert.ok(km.discarded_at);
  assert.equal(km.discard_reason, 'self');
});

test('残差 W3: the RT discard record names the actual reason — other (another process bumped the epoch)', async () => {
  const s = setup({
    rtReissue: (tok, body, ctx) => {
      fs.writeFileSync(path.join(ctx.dir, 'oidc-epoch'), 'bumped-by-another-process');
      return { status: 201, api_key: 'rt-orphan', key_id: HEX('f') };
    },
  });
  const res = await s.flow.enter({ surface: 'tty' });
  assert.equal(res.kind, 'done', 'another process\'s logout stays an RT-only failure (D-9 ③)');
  const km = JSON.parse(read(s.dir, 'oidc-rt-keymeta.json'));
  assert.equal(km.discard_reason, 'other');
});

test('plugin 残差 W2: the RT choice expires while waiting for the number -> the RT expiry wording (BT stays done), not the generic case.7', async () => {
  const clock = makeClock();
  const keys = [
    { key_id: HEX('1'), label: 'pc-a', created_at: '2026-09-01T00:00:00Z', last_used_at: null },
    { key_id: HEX('2'), label: 'pc-b', created_at: '2026-09-02T00:00:00Z', last_used_at: null },
  ];
  const s = setup({ clock, rtList: () => keys });
  const first = await s.flow.enter({ surface: 'tty' });
  assert.equal(first.kind, 'done');
  assert.equal(first.rt.status, 'await_replace');
  clock.advance(10 * 60_000); // past the attempt deadline (<= 300s)
  const late = await s.flow.enter({ surface: 'tty', replace_key_id: HEX('1'), confirm: true });
  assert.equal(late.purpose, 'rt');
  assert.equal(late.code, 'expired');
  assert.match(late.message, /ログインの有効期限が切れたため、リアルトレードの鍵を取得できませんでした/);
  assert.match(late.message, /バックテストはこのまま使えます/);
  assert.equal(s.calls.reissueRtKey.length, 0);
  assert.deepEqual(s.outcomes.at(-1), { status: 'failed', code: 'expired' });
  assert.equal(read(s.dir, 'oidc-apikey'), 'bt-new-key', 'BT stays done');
});
