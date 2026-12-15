import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guidance, GUIDANCE_KEYS } from '../auth-guidance.js';

test('GUIDANCE_KEYS totals exactly 32 (18 + 3 + 10 + 1), no duplicates', () => {
  // 🔴 A-W3 (impl Phase B Round 1) added `block.legacyCredentialsLogout` —
  // was 31 (18 + 3 + 9 + 1), now 32 (18 + 3 + 10 + 1); see auth-guidance.js's
  // header comment for the breakdown.
  assert.equal(GUIDANCE_KEYS.length, 32);
  const set = new Set(GUIDANCE_KEYS);
  assert.equal(set.size, 32, 'no duplicate keys');
});

test('every GUIDANCE_KEYS entry produces non-empty text for both surfaces', () => {
  for (const key of GUIDANCE_KEYS) {
    for (const surface of ['mcp', 'tty']) {
      const text = guidance(key, surface, {});
      assert.equal(typeof text, 'string', `${key}/${surface} must return a string`);
      assert.ok(text.length > 0, `${key}/${surface} must be non-empty`);
    }
  }
});

test('guidance() rejects an invalid surface', () => {
  assert.throws(() => guidance('case.1', 'web'), /surface/);
});

test('guidance() rejects an unknown key', () => {
  assert.throws(() => guidance('case.999', 'mcp'), /unknown key/);
});

test('surface wording differs for case.1 (tradeos_login vs --setup)', () => {
  const mcp = guidance('case.1', 'mcp');
  const tty = guidance('case.1', 'tty');
  assert.match(mcp, /tradeos_login/);
  assert.doesNotMatch(mcp, /--setup/);
  assert.match(tty, /--setup/);
  assert.doesNotMatch(tty, /tradeos_login/);
});

test('surface wording differs for case.7 (expired) the same way', () => {
  const mcp = guidance('case.7', 'mcp');
  const tty = guidance('case.7', 'tty');
  assert.match(mcp, /tradeos_login/);
  assert.match(tty, /--setup/);
});

test('case.7 variant (key_state_changed / ⑦’) reuses the same key, not a new one', () => {
  const base = guidance('case.7', 'mcp');
  const variant = guidance('case.7', 'mcp', { variant: 'key_state_changed' });
  assert.notEqual(base, variant);
  assert.match(variant, /他の端末/);
  // ⑦' must not be a separate GUIDANCE_KEYS entry (W147 / W-A103)
  assert.ok(!GUIDANCE_KEYS.includes('case.7v'));
  assert.ok(!GUIDANCE_KEYS.includes('case.7prime'));
});

test('case.14 and case.16 also carry tty variants', () => {
  assert.match(guidance('case.14', 'tty'), /--setup/);
  assert.match(guidance('case.16', 'tty'), /--setup/);
});

test('entry.busy is the same text as case.12 (⑫ doubles as busy) when no variant is given', () => {
  assert.equal(guidance('entry.busy', 'mcp'), guidance('case.12', 'mcp'));
});

// 🔴 R-W5: the default case.12/entry.busy text claims "最長30秒" — true for
// the short acquireLock() critical sections, but NOT for a whole device/
// browser-flow attempt in progress (deadline clamped to [60s, 300s] in
// token-store.js). The 'device_flow' variant must drop that false claim.
test('R-W5: entry.busy with variant:device_flow does not claim "最長30秒" (device flow can legitimately run up to 5 minutes)', () => {
  const text = guidance('entry.busy', 'mcp', { variant: 'device_flow' });
  assert.doesNotMatch(text, /30秒/, 'the device-flow busy message must not promise a 30-second cap it cannot keep');
  assert.notEqual(text, guidance('case.12', 'mcp'), 'must differ from the generic short-lock busy text');
});

test('R-W5: case.12 default (no variant / other variants) is unaffected — still "最長30秒"', () => {
  assert.match(guidance('case.12', 'mcp'), /30秒/);
  assert.match(guidance('entry.busy', 'mcp', { variant: 'something_else' }), /30秒/);
});

test('entry.legacy includes the --setup switch hint only when legacyCache is true', () => {
  const withoutCache = guidance('entry.legacy', 'mcp', { legacyCache: false });
  const withCache = guidance('entry.legacy', 'mcp', { legacyCache: true });
  assert.doesNotMatch(withoutCache, /setup/);
  assert.match(withCache, /setup/);
});

test('block.consequences ③ vs ③\' depends on canReturnToLegacy', () => {
  const withReturn = guidance('block.consequences', 'mcp', { canReturnToLegacy: true });
  const withoutReturn = guidance('block.consequences', 'mcp', { canReturnToLegacy: false });
  assert.match(withReturn, /tradeos_logout/);
  assert.match(withoutReturn, /Claude Desktop/);
});

// 🔴 0.7.0（新 D-9）: ① は「rt_* が使えない」から「rt_* も使える」へ差し替え。
test('block.consequences always includes the ① rt_* clause (0.7.0: RT is available with TradeOS login)', () => {
  for (const canReturnToLegacy of [true, false]) {
    const text = guidance('block.consequences', 'mcp', { canReturnToLegacy });
    assert.doesNotMatch(text, /rt_\*/, "internal tool prefix is not shown to users");
    assert.match(text, /リアルトレードも利用できます/);
    assert.doesNotMatch(text, /従来方式でのみ利用可/, 'the 0.6.0 wording is retired');
  }
});

test('aux.rt: each §1.5 code has its own wording; entitlement_inactive is not the stale-client / auth text', () => {
  const m = (code, extra = {}) => guidance('aux.rt', 'mcp', { code, ...extra });
  assert.match(m(null), /`tradeos_login` を実行すると RT の鍵を取得します/);
  assert.match(m('not_linked'), /アプリ一覧から RT を連携してください/);
  assert.match(m('backend_not_linkable'), /まだ準備中/);
  assert.doesNotMatch(m('backend_not_linkable'), /tradeos_login/, '503 must not push a re-login');
  assert.match(m('entitlement_inactive'), /ご契約が有効でないため、リアルトレードの鍵を発行できません/);
  assert.doesNotMatch(m('entitlement_inactive'), /クライアントの更新/);
  assert.doesNotMatch(m('entitlement_inactive'), /対応プラン/);
  assert.match(m('rekeying'), /差し替え手続き中/);
  assert.match(m('account_disabled'), /口座の切り替え/);
  assert.match(m('rate_limited', { retryAfterSec: 600 }), /約10分後/);
  assert.match(m('rate_limited'), /しばらくしてから/);
  assert.match(m('key_state_changed'), /鍵の状態が変わりました/);
  for (const code of ['not_linked', 'entitlement_inactive', 'rate_limited', 'unauthorized']) {
    assert.doesNotMatch(m(code), new RegExp(code), `the internal code ${code} does not leak into its own text`);
  }
  assert.equal(GUIDANCE_KEYS.length, 32, 'aux.rt is not a counted key');
});

test('block.consequences identity-named variant substitutes expected/seen', () => {
  const text = guidance('block.consequences', 'mcp', {
    canReturnToLegacy: false,
    identity: { expected: 'my-laptop', seen: 'other-laptop' },
  });
  assert.match(text, /my-laptop/);
  assert.match(text, /other-laptop/);
});

test('block.consequences identity variant with expected=null reads as "別のアカウント"', () => {
  const text = guidance('block.consequences', 'mcp', {
    identity: { expected: null, seen: 'other-laptop' },
  });
  assert.match(text, /前回とは別のアカウント/);
});

test('block.consequences sanitizes control characters and truncates expected/seen to 64 code points', () => {
  const dirty = `abc\x01\x02${'x'.repeat(100)}`;
  const text = guidance('block.consequences', 'mcp', {
    identity: { expected: dirty, seen: 'clean' },
  });
  assert.doesNotMatch(text, /\x01/);
  // sanitized+truncated label should appear, and the full 100-char run should not
  assert.doesNotMatch(text, new RegExp('x'.repeat(100)));
});

test('block.confirmContinue differs by surface (mcp: {confirm:true} / tty: y/N)', () => {
  const mcp = guidance('block.confirmContinue', 'mcp');
  const tty = guidance('block.confirmContinue', 'tty');
  assert.match(mcp, /confirm:true/);
  assert.match(tty, /[yN]/);
});

test('block.setupLegacyDone has 3 variants sharing one key (success / clear_failed / epoch_failed)', () => {
  const success = guidance('block.setupLegacyDone', 'tty', { variant: 'success' });
  const clearFailed = guidance('block.setupLegacyDone', 'tty', { variant: 'clear_failed' });
  const epochFailed = guidance('block.setupLegacyDone', 'tty', { variant: 'epoch_failed' });
  assert.notEqual(success, clearFailed);
  assert.notEqual(success, epochFailed);
  assert.notEqual(clearFailed, epochFailed);
});

test('block.identityDetected has a detection-note stage and a response stage', () => {
  const note = guidance('block.identityDetected', 'mcp', { stage: 'note' });
  const response = guidance('block.identityDetected', 'mcp', { stage: 'response' });
  assert.notEqual(note, response);
  assert.match(response, /tradeos_login/);
});

// W18 (Round 2): the response-stage re-entry instruction must follow
// `surface` like every other re-entry instruction in this module (case.14 /
// case.16 / entry.legacy) — `surface:'tty'` has no `tradeos_login` tool to
// call, only `--setup`.
test('W18: block.identityDetected response stage says `--setup` on tty, `tradeos_login` on mcp', () => {
  const responseTty = guidance('block.identityDetected', 'tty', { stage: 'response' });
  const responseMcp = guidance('block.identityDetected', 'mcp', { stage: 'response' });
  assert.match(responseTty, /--setup/);
  assert.doesNotMatch(responseTty, /tradeos_login/);
  assert.match(responseMcp, /tradeos_login/);
  assert.doesNotMatch(responseMcp, /--setup/);
});

// D2 v2.2 (2026-09-11): GET #7's new 404 not_linked / 409 rekeying codes are
// case.8 variants — same key, no new GUIDANCE_KEYS entry (W147/W-A103 style).
test('D2: case.8 has not_linked / rekeying variants sharing the same key, all distinct from the default', () => {
  const base = guidance('case.8', 'mcp');
  const notLinked = guidance('case.8', 'mcp', { variant: 'not_linked' });
  const rekeying = guidance('case.8', 'mcp', { variant: 'rekeying' });
  assert.notEqual(base, notLinked);
  assert.notEqual(base, rekeying);
  assert.notEqual(notLinked, rekeying);
  assert.match(notLinked, /紐付け/);
  assert.match(rekeying, /差し替え/);
  assert.ok(!GUIDANCE_KEYS.includes('case.8v'));
  assert.ok(!GUIDANCE_KEYS.includes('case.notLinked'));
  assert.ok(!GUIDANCE_KEYS.includes('case.rekeying'));
});

// 2026-09-26: #7b's new 409 account_disabled code is a case.8 variant — same
// pattern as not_linked / rekeying above, no new GUIDANCE_KEYS entry, no
// internal ID / English code shown to the user.
test('R4: case.8 has an account_disabled variant sharing the same key, distinct from the default/not_linked/rekeying', () => {
  const base = guidance('case.8', 'mcp');
  const notLinked = guidance('case.8', 'mcp', { variant: 'not_linked' });
  const rekeying = guidance('case.8', 'mcp', { variant: 'rekeying' });
  const accountDisabled = guidance('case.8', 'mcp', { variant: 'account_disabled' });
  assert.notEqual(base, accountDisabled);
  assert.notEqual(notLinked, accountDisabled);
  assert.notEqual(rekeying, accountDisabled);
  assert.match(accountDisabled, /もう一度ログイン/);
  assert.match(accountDisabled, /MultiWave/);
  assert.doesNotMatch(accountDisabled, /account_disabled/);
  assert.ok(!GUIDANCE_KEYS.includes('case.8v'));
  assert.ok(!GUIDANCE_KEYS.includes('case.accountDisabled'));
  assert.equal(GUIDANCE_KEYS.length, 32, 'a variant must not grow the counted set');
});

// 2026-09-26: #7b's new 429 rate_limited code is a case.7 variant — same
// pattern as key_state_changed above.
test('R4: case.7 has a rate_limited variant sharing the same key, distinct from the default/key_state_changed', () => {
  const base = guidance('case.7', 'mcp');
  const keyStateChanged = guidance('case.7', 'mcp', { variant: 'key_state_changed' });
  const rateLimited = guidance('case.7', 'mcp', { variant: 'rate_limited' });
  assert.notEqual(base, rateLimited);
  assert.notEqual(keyStateChanged, rateLimited);
  assert.match(rateLimited, /もう一度ログイン/);
  assert.doesNotMatch(rateLimited, /rate_limited/);
  assert.ok(!GUIDANCE_KEYS.includes('case.7v'));
  assert.ok(!GUIDANCE_KEYS.includes('case.rateLimited'));
  assert.equal(GUIDANCE_KEYS.length, 32, 'a variant must not grow the counted set');
});

test('R4: case.7 rate_limited variant renders retryAfterSec (rounded UP to minutes) when present, "しばらく" when absent', () => {
  const withSec = guidance('case.7', 'mcp', { variant: 'rate_limited', retryAfterSec: 300 });
  assert.match(withSec, /約5分後/);
  // ceil, not floor/round: 61s -> "2分後", not "1分後"
  const ceilCase = guidance('case.7', 'mcp', { variant: 'rate_limited', retryAfterSec: 61 });
  assert.match(ceilCase, /約2分後/);
  const noSec = guidance('case.7', 'mcp', { variant: 'rate_limited' });
  assert.match(noSec, /しばらく/);
  assert.doesNotMatch(noSec, /分後/);
  // malformed retryAfterSec (0, negative, NaN, non-number) must fall back to
  // "しばらく" the same as absent — never render "約0分後" or "約NaN分後".
  for (const bad of [0, -5, NaN, 'not-a-number', null]) {
    const text = guidance('case.7', 'mcp', { variant: 'rate_limited', retryAfterSec: bad });
    assert.match(text, /しばらく/, `retryAfterSec=${bad} must fall back to しばらく`);
    assert.doesNotMatch(text, /分後/, `retryAfterSec=${bad} must not render a minute count`);
  }
});

test('R4: case.7 rate_limited variant does NOT append aux.reissueUncertain wording (429 never means the server issued a key)', () => {
  const text = guidance('case.7', 'mcp', { variant: 'rate_limited', retryAfterSec: 60 });
  assert.doesNotMatch(text, /発行されている可能性/);
});

test('D2: aux.reissueUncertain is reachable but excluded from GUIDANCE_KEYS (not counted)', () => {
  assert.ok(!GUIDANCE_KEYS.includes('aux.reissueUncertain'));
  const text = guidance('aux.reissueUncertain', 'mcp');
  assert.equal(typeof text, 'string');
  assert.match(text, /発行されている可能性/);
});

test('block.placeholder warns about unexpanded config placeholders', () => {
  assert.match(guidance('block.placeholder', 'mcp'), /プレースホルダ/);
});

test('X-H10: aux.readyInitFailed is reachable but excluded from GUIDANCE_KEYS (not counted)', () => {
  assert.ok(!GUIDANCE_KEYS.includes('aux.readyInitFailed'));
  const text = guidance('aux.readyInitFailed', 'mcp');
  assert.equal(typeof text, 'string');
  assert.match(text, /接続確認に失敗/);
  // surface-independent (no `--setup` / `tradeos_login` framing either way)
  assert.equal(guidance('aux.readyInitFailed', 'tty'), text);
});

test('W-N7 / W-R3: aux.grace401Retry is reachable but excluded from GUIDANCE_KEYS (not counted)', () => {
  assert.ok(!GUIDANCE_KEYS.includes('aux.grace401Retry'));
  const text = guidance('aux.grace401Retry', 'mcp');
  assert.equal(typeof text, 'string');
  assert.match(text, /接続確認中です/);
  // distinct wording from aux.readyInitFailed — these are two different
  // concepts (a `done`-appended warning vs. the rejection of the call
  // itself) and must not collapse into the same text.
  assert.notEqual(text, guidance('aux.readyInitFailed', 'mcp'));
  // surface-independent (no `--setup` / `tradeos_login` framing either way)
  assert.equal(guidance('aux.grace401Retry', 'tty'), text);
});

test('aux.* keys are reachable but excluded from GUIDANCE_KEYS (not counted)', () => {
  assert.ok(!GUIDANCE_KEYS.includes('aux.awaitReplaceHeader'));
  assert.equal(typeof guidance('aux.awaitReplaceHeader', 'mcp'), 'string');
  assert.match(guidance('aux.awaitReplaceHeader', 'mcp'), /replace_key_id/);
});

test('aux.awaitReplaceGrace recomputes remaining minutes/seconds from ms', () => {
  const text = guidance('aux.awaitReplaceGrace', 'mcp', 90_000);
  assert.match(text, /1 分 30 秒/);
});

// W26 (Round 3): aux.awaitReplaceHeader / aux.awaitReplaceGrace used to read
// identically on both surfaces, written entirely from an MCP tool-caller's
// point of view ("...ユーザーが選ばない限り `replace_key_id` を送らないこと",
// "`tradeos_login` を `replace_key_id` 付きでやり直せます") — nonsensical for
// a `--setup` tty user, who never sends a `replace_key_id` parameter at all
// (they type a number). Pin both surfaces so a future edit cannot silently
// re-collapse them back to one wording.
test('W26: aux.awaitReplaceHeader reads naturally on both surfaces (tty: no `replace_key_id` framing / mcp: keeps it)', () => {
  const tty = guidance('aux.awaitReplaceHeader', 'tty');
  const mcp = guidance('aux.awaitReplaceHeader', 'mcp');
  assert.notEqual(tty, mcp);
  assert.doesNotMatch(tty, /replace_key_id/, 'tty has no `replace_key_id` parameter to send — must not reference it');
  assert.match(mcp, /replace_key_id/);
});

test('W26: aux.awaitReplaceGrace tells tty to re-run `--setup`, and mcp to resend `tradeos_login` with `replace_key_id`', () => {
  const tty = guidance('aux.awaitReplaceGrace', 'tty', { remainingMs: 90_000 });
  const mcp = guidance('aux.awaitReplaceGrace', 'mcp', { remainingMs: 90_000 });
  assert.match(tty, /1 分 30 秒/);
  assert.match(mcp, /1 分 30 秒/);
  assert.match(tty, /--setup/);
  assert.doesNotMatch(tty, /replace_key_id/, 'tty has no `replace_key_id` parameter to resend');
  assert.match(mcp, /tradeos_login/);
  assert.match(mcp, /replace_key_id/);
});

// 利用規約への同意: case.8 の variant（キーは増やさない）。503 は URL を出さない。
test('LC: case.8 legal_consent_required shows the consent URL', () => {
  for (const surface of ['mcp', 'tty']) {
    assert.equal(guidance('case.8', surface, { variant: 'legal_consent_required' }), '利用規約とプライバシーポリシーへの同意が必要です。https://tradeos.tokyo/consent で同意してから、もう一度ログインしてください。');
  }
});

test('LC: case.8 legal_consent_unavailable has no consent URL', () => {
  for (const surface of ['mcp', 'tty']) {
    const t = guidance('case.8', surface, { variant: 'legal_consent_unavailable' });
    assert.equal(t, '一時的に確認できません。しばらくしてからもう一度ログインしてください。');
    assert.doesNotMatch(t, /https?:/);
  }
});
