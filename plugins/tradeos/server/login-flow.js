// TradeOS MCP client — OIDC login flow orchestration (G4).
//
// Implements `enter()` (spec §4.1 "ツール入口の手順" / blueprint §5) and the
// D-8 provisioning state machine (blueprint §4). This module owns:
//   - the跨プロセス lock file (`.oidc-login.lock`)
//   - the breadcrumb file (`oidc-pending.json`)
//   - writing `oidc-keymeta.json` (the *content*; token-store/key-providers
//     own their own files)
//   - the in-process single-flight guard and the (2') consent-gate flags
//
// See .claude/.steering/2026-09-09_mcp-client-tradeos-oidc-auth/impl-blueprint.md
// §2.9 / §4 / §5 for the authoritative pseudocode this file mirrors.
//
// 🔴 Never put a token / api_key / Authorization header value into a thrown
// error's message, a stderr line, or a returned `message` string (R-W23).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { initialLabel, reissueLabel, sanitizeLabel } from './tradeos-api.js';

const LOCK_STALE_MS = 180_000;
const BROWSER_WAIT_MS = 60_000;
const BREADCRUMB_TTL_MS = 24 * 60 * 60 * 1000;

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input ?? '')).digest('hex');
}

// 🔴 0.7.0（実装後レビュー H1）: keymeta が「いま鍵ファイルにある鍵」を指して
// いるかを確かめるための指紋。鍵ファイルと keymeta は別々に書かれるので、
// 片方だけの書込失敗（keymeta 書込は非致命 / ④' のキャッシュ書込失敗）で
// ずれうる。指紋は keymeta にだけ置き、stdout・ログ・auth_status には出さない。
function keyFingerprint(key) {
  return sha256Hex(String(key ?? '').trim());
}

function atomicWriteJSON(filePath, obj) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* best-effort */ }
    throw e;
  }
}

function readJSONSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function createLoginFlow(deps) {
  const {
    oidc,
    tradeosApi,
    tokenStore,
    keyProvider,
    guidance,
    dir,
    lockFile: lockFileOpt,
    breadcrumbFile: breadcrumbFileOpt,
    keymetaFile: keymetaFileOpt,
    flow, // 'browser' | 'device'
    mode, // 'oidc' | 'legacy'
    modeSource,
    legacyKeyPresent,
    canReturnToLegacy,
    hostname: hostnameOpt,
    now: nowFn,
    // 🔴 A-H1 (impl Phase B Round 1): fired once, right after a successful
    // 'done' (fresh login OR AWAIT_REPLACE rotate) brings the BD upstream to
    // READY. Both optional — the tty (`--setup`) caller passes neither, since
    // stdout there is human-readable prompt text, not a JSON-RPC channel, and
    // there is no upstream object to warm. index.js is the only caller that
    // wires them (§4.1 A-2/A-46 "ログイン後の順序").
    emit, // (jsonRpcNotification) => void
    ensureUpstreamInit, // () => Promise<void> — already bound to the BD upstream by index.js
    // 🔴 H6: tty の device flow は `run()` を直接 await して完走するため、
    // `started{userCode,...}` を呼び手へ返す経路が存在しない（その戻り値は
    // surface:'mcp' 専用）。tty で polling に入る前に人へ code/URL を届ける
    // 唯一の口がこのコールバック。省略時 no-op（`.mcpb` は未注入のまま）。
    onDevicePrompt, // ({userCode, verificationUri, verificationUriComplete, expiresIn}) => void
    // 🔴 0.7.0（新 D-9 / §5 #12 W5）: OIDC の RT 鍵。BT の鍵を保存した後、
    // 同じ試行の寿命の中（endAttempt の前）で `/me/rt-apikey` から取る。
    // 省略時（plugin の `--setup` など）は RT 段を丸ごと飛ばす（0.6.0 と同じ）。
    rtKeyProvider,
    rtKeymetaFile: rtKeymetaFileOpt,
    rtBreadcrumbFile: rtBreadcrumbFileOpt,
    // RT 段の結果を index.js の rtOidcFailure へ渡す口（{status:'ok'} |
    // {status:'failed', code, retryAfterSec?}）。rtGate.noteFailure は通さない。
    onRtOutcome,
  } = deps;

  if (!dir) throw new Error('createLoginFlow: dir is required');

  const now = typeof nowFn === 'function' ? nowFn : () => Date.now();
  const lockFile = lockFileOpt || path.join(dir, '.oidc-login.lock');
  const breadcrumbFile = breadcrumbFileOpt || path.join(dir, 'oidc-pending.json');
  const keymetaFile = keymetaFileOpt || path.join(dir, 'oidc-keymeta.json');
  const hostnameValue = hostnameOpt || os.hostname();
  const rtKeymetaFile = rtKeymetaFileOpt || path.join(dir, 'oidc-rt-keymeta.json');
  const rtBreadcrumbFile = rtBreadcrumbFileOpt || path.join(dir, 'oidc-rt-pending.json');

  // 🔴 W5: D-8 の (A)〜(C-2) を BT と RT で共用するため、分岐が読む材料
  // （keymeta を読む provider・breadcrumb のパス・一覧/発行の口）を「脚」
  // として束ねる。BT の脚は 0.6.0 と同じ材料。
  const btLeg = {
    purpose: 'bt',
    keyProvider,
    keymetaFile,
    breadcrumbFile,
  };
  const rtLeg = (mode === 'oidc'
    && rtKeyProvider
    && tradeosApi
    && typeof tradeosApi.listRtKeys === 'function'
    && typeof tradeosApi.reissueRtKey === 'function')
    ? {
      purpose: 'rt',
      keyProvider: rtKeyProvider,
      keymetaFile: rtKeymetaFile,
      // ⚠️ RT には #5 相当が無い（§1.5）ので、この breadcrumb を書く経路は
      // 0.7.0 には無い。読む・消す処理だけは BT と同じに持つ（W5「中断の回収
      // も BT と同じ」）— 書かれない限り (C-0) は不発で (C-1)/(C-2) に落ちる。
      breadcrumbFile: rtBreadcrumbFile,
      list: (tok) => tradeosApi.listRtKeys(tok),
      reissue: (tok, body) => tradeosApi.reissueRtKey(tok, body),
    }
    : null;

  // ---- run-local state（プロセス内・login-flow が所有）----
  let gateOffered = false; // R-H86: offered 無しの confirm:true を弾く
  let gatePendingMem = false; // W146 / G-11: setPendingGate() 書込失敗時のフォールバック記憶
  let inFlightState = null; // truthy の間 (0) の busy 判定に使う
  // 🔴 D-3: 人に URL / user_code を届ける経路は「ツールの戻り値」だけ。
  // browser flow を wait:false で開始した後に（60s 無応答 / 起動失敗で）device へ
  // フォールバックすると、その user_code を返せる応答がもう存在しない。ここに
  // 保持して `tradeos_auth_status` と次の `tradeos_login`（busy 応答）が読み出す。
  let pendingPromptState = null;

  // ---------------------------------------------------------------
  // label（§2.2 逐語規則）— W2: 単一実装は tradeos-api.js が持つ
  // （login-flow.js は自前の normalize/truncate を持たず、そこから import する）。
  // ---------------------------------------------------------------
  function label5() {
    return initialLabel(hostnameValue);
  }
  function label7b() {
    return reissueLabel(hostnameValue);
  }

  // ---------------------------------------------------------------
  // breadcrumb（oidc-pending.json）
  // ---------------------------------------------------------------
  function writeBreadcrumb(obj) {
    try {
      atomicWriteJSON(breadcrumbFile, obj);
    } catch {
      // 非致命（§3.1）
    }
  }
  function deleteBreadcrumb(file = breadcrumbFile) {
    try { fs.unlinkSync(file); } catch { /* ENOENT ok */ }
  }
  // 「有効」= ファイルが無い/parse不能/24h失効のいずれでもない。
  // date_* 欠落は失効しない（W-A106 / R-W154）。
  function breadcrumbState(file = breadcrumbFile) {
    const b = readJSONSafe(file);
    if (!b || typeof b !== 'object' || !b.sub_hash || !b.key_id) return { present: false, data: null };
    if (b.date_hi != null) {
      const originAt = b.date_hi - 60_000; // = 実質 serverDate
      if (now() - originAt > BREADCRUMB_TTL_MS) return { present: false, data: null };
    }
    return { present: true, data: b };
  }

  // ---------------------------------------------------------------
  // keymeta（login-flow が直接書く。読むのは keyProvider.readKeymeta()）
  // ---------------------------------------------------------------
  function writeKeymeta(obj, file = keymetaFile) {
    try {
      atomicWriteJSON(file, obj);
      return true;
    } catch {
      return false;
    }
  }

  // 🔴 logout ⑮（P-38 / R-W68）: `clear()` が鍵ファイルを消せなかったことを
  // keymeta に残す。keymeta の書込を所有しているのはこの module なので、
  // `local-tools.js` は provider ではなくこのヘルパを注入して使う
  // （§3.1 表「書く人: login-flow / local-tools(logout ⑮)」）。
  function markClearFailed(at = new Date(now()).toISOString()) {
    const existing = readJSONSafe(keymetaFile);
    const base = existing && typeof existing === 'object' ? existing : {};
    return writeKeymeta({ ...base, clear_failed_at: at });
  }

  function setPendingPrompt(d) {
    pendingPromptState = {
      userCode: d.user_code,
      verificationUri: d.verification_uri_complete || d.verification_uri,
      at: now(),
      // 🔴 「まだ人に届いていない user_code」だけを次の呼出で提示する。
      // 届け済みのものを再提示すると N-2（進行中の 2 本目は「進行中」）が壊れる。
      delivered: false,
    };
  }
  function markPromptDelivered() {
    if (pendingPromptState) pendingPromptState.delivered = true;
  }
  function clearPendingPrompt() { pendingPromptState = null; }
  function pendingPrompt() { return pendingPromptState; }

  // ---------------------------------------------------------------
  // 跨プロセスロック（§4.4）
  // ---------------------------------------------------------------
  function lockStatus() {
    let stat;
    try {
      stat = fs.statSync(lockFile);
    } catch {
      return 'absent';
    }
    const raw = readJSONSafe(lockFile);
    if (!raw || typeof raw !== 'object' || raw.pid == null) {
      // 🔴 0 byte / parse 不能 / pid 欠落 は「生存」（A-82 / W29 / L-4）
      return 'alive';
    }
    let killDead = false;
    try {
      process.kill(raw.pid, 0);
    } catch (e) {
      if (e && e.code === 'ESRCH') killDead = true;
      // EPERM はプロセス生存とみなす（R-W37 / L-5）
    }
    const acquiredAt = typeof raw.acquired_at === 'number' ? raw.acquired_at : stat.mtimeMs;
    const timedOut = now() - acquiredAt > LOCK_STALE_MS;
    return killDead || timedOut ? 'stale' : 'alive';
  }

  function acquireLock() {
    const nonce = crypto.randomBytes(8).toString('hex');
    const payload = JSON.stringify({ pid: process.pid, nonce, acquired_at: now() });
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
      return nonce;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (lockStatus() !== 'stale') return null; // busy
    const staleName = `${lockFile}.stale-${nonce}`;
    try {
      fs.renameSync(lockFile, staleName);
    } catch {
      // 別プロセスが先に退避済み。自分は無視して wx を試す
    }
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
      try { fs.unlinkSync(staleName); } catch { /* best-effort */ }
      return nonce;
    } catch {
      try { fs.unlinkSync(staleName); } catch { /* best-effort */ }
      return null;
    }
  }

  function releaseLock(nonce) {
    if (nonce == null) return;
    const raw = readJSONSafe(lockFile);
    if (raw && raw.nonce === nonce) {
      try { fs.unlinkSync(lockFile); } catch { /* best-effort */ }
    }
  }

  // ---------------------------------------------------------------
  // identity 検出器（①'・§4.5）
  // ---------------------------------------------------------------
  function detectIdentity(attempt) {
    let km = null;
    try { km = keyProvider.readKeymeta(); } catch { km = null; }
    if (km) {
      const kmEmail = km.email;
      const tokEmail = attempt.email;
      if (!kmEmail || !tokEmail) return { verdict: 'mismatch', expected: kmEmail ?? null, seen: tokEmail ?? null };
      return kmEmail === tokEmail
        ? { verdict: 'match' }
        : { verdict: 'mismatch', expected: kmEmail, seen: tokEmail };
    }
    const bc = breadcrumbState();
    if (bc.present) {
      const seenHash = sha256Hex(attempt.sub);
      if (bc.data.sub_hash === seenHash) return { verdict: 'match' };
      // sub_hash からは人間可読な account 名を復元できないので expected/seen は null
      // （guidance 側が「前回とは別のアカウント」に言い換える・§6.4）
      return { verdict: 'mismatch', expected: null, seen: null };
    }
    return { verdict: 'none' }; // (c) 照合材料なし＝検出器の対象外
  }

  // ---------------------------------------------------------------
  // D-8 の 6 分岐（§4.2）
  // ---------------------------------------------------------------
  function decide(L, K0, attempt, leg = btLeg) {
    const list = Array.isArray(L) ? L : [];
    if (list.length === 0) {
      return { kind: 'A', route: 'issue', key_id: null, needsRecheck: false };
    }
    if (K0 != null) {
      const hit = list.find((k) => k.key_id === K0);
      if (hit) return { kind: "A'", route: 'reclaim', key_id: K0, needsRecheck: true };
    }
    let km = null;
    try { km = leg.keyProvider.readKeymeta(); } catch { km = null; }
    if (km && km.key_id != null) {
      const hit = list.find((k) => k.key_id === km.key_id);
      if (hit) return { kind: 'B', route: 'rotate', key_id: km.key_id, needsRecheck: true };
    }
    const bc = breadcrumbState(leg.breadcrumbFile);
    if (bc.present && bc.data.date_lo != null && bc.data.date_hi != null) {
      const subHash = sha256Hex(attempt && attempt.sub);
      if (bc.data.sub_hash === subHash) {
        const hit = list.find((k) => k.key_id === bc.data.key_id);
        if (hit) {
          const createdAt = Date.parse(hit.created_at);
          if (!Number.isNaN(createdAt) && createdAt >= bc.data.date_lo && createdAt <= bc.data.date_hi) {
            return { kind: 'C-0', route: 'reclaim', key_id: bc.data.key_id, needsRecheck: true };
          }
        }
      }
    }
    if (list.length < 2) {
      return { kind: 'C-1', route: 'issue', key_id: null, needsRecheck: false };
    }
    return { kind: 'C-2', route: 'rotate', keys: list };
  }

  // ---------------------------------------------------------------
  // guidance ヘルパ
  // ---------------------------------------------------------------
  function g(key, surface, params) {
    try {
      return guidance(key, surface, params);
    } catch {
      return key;
    }
  }

  // ---------------------------------------------------------------
  // A-H1 (impl Phase B Round 1 / spec §4.3 READY 遷移): the moment a login
  // (or AWAIT_REPLACE rotate) reaches 'done', the upstream already has
  // `up.apiKey` applied (keyProvider.applyKey() ran earlier in the SAME
  // checkpoint) — so the client is now sitting in the "keyed but not yet
  // initialized" cell of D-14's state table until something happens to
  // trigger `ensureUpstreamInit`. Before this fix nothing did: the pre-await
  // guards on OTHER BD requests would eventually catch it up, but `prompts/
  // list` stayed `{prompts:[]}` and the tool list stayed stale for the rest
  // of the session unless the user asked for something else first.
  //
  // 🔴 Order matches §4.1 "ログイン後の順序" exactly: apiKey/cache/keymeta are
  // already written by the caller before this runs; ensureUpstreamInit(bd)
  // runs FIRST, notifications go out AFTER. Both are best-effort: a failure
  // here must never turn a successful 'done' into a 'failed' response — the
  // key is already safely on disk, and the ordinary pre-await guards on the
  // next real BD request will retry the init and report any genuine problem
  // through that request's own error shape instead.
  // 🔴 X-H10: returns whether ensureUpstreamInit() succeeded so the caller
  // can append a warning to `done`'s message instead of silently swallowing
  // the failure. This is DELIBERATELY not surfaced as tokenStore.noteAuthFailure
  // — the key is fine (key-providers.js's on401 'keep' verdict already
  // declined to delete it inside the grace window, or the short
  // EAGER_INIT_DEADLINE_MS just wasn't enough time) — it is not an auth
  // failure, just a "the ordinary pre-await guard on the next BD tool call
  // will retry this" heads-up.
  async function fireReadyEffects() {
    let initOk = true;
    if (typeof ensureUpstreamInit === 'function') {
      try {
        // 🔴 X-W35: index.js's real `ensureUpstreamInit` signals failure by
        // REJECTING (see its X-H11 fix), never by resolving `false` — but
        // this call site does not own that contract, and a caller (real or
        // test double) that instead resolves `false` on failure must not be
        // silently read as success. Treat both shapes as failure so this
        // function stays correct even if a future implementation — or an
        // injected test double — reports failure by return value instead of
        // by throwing.
        const result = await ensureUpstreamInit();
        if (result === false) initOk = false;
      } catch {
        // best-effort — see comment above; the next BD request's pre-await
        // will surface a persistent failure through its own error shape.
        initOk = false;
      }
    }
    if (typeof emit === 'function') {
      try {
        emit({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        emit({ jsonrpc: '2.0', method: 'notifications/prompts/list_changed' });
      } catch {
        // best-effort (stdout write failure must not fail the login itself)
      }
    }
    return initOk;
  }

  // 🔴 W25: same control-character stripping as sanitizeLabel (tradeos-api.js),
  // but capped at 40 code points — created_at/last_used_at are timestamps, not
  // free-form labels, so 64 would be needlessly generous while still letting a
  // hostile/garbled server value pad the (C-2) listing.
  function sanitizeDateField(raw) {
    const s = typeof raw === 'string' ? raw : raw != null ? String(raw) : '';
    let out = '';
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp <= 0x1f || cp === 0x7f) continue;
      out += ch;
    }
    const arr = Array.from(out);
    return arr.length <= 40 ? out : arr.slice(0, 40).join('');
  }

  const KEY_ID_SHAPE = /^[0-9a-f]{32}$/i;

  // ---------------------------------------------------------------
  // C1: AWAIT_REPLACE (C-2) 応答の逐語整形（§6.6「(C-2) 一覧応答に必ず含める
  // もの」/ D-11・impl-blueprint.md §6.6）。header + 一覧（1 行 1 鍵・
  // [n] 番号 + key_id/label/created_at/last_used_at 固定書式・- initial ヒント
  // は同じ行の末尾に添える）+ 帰結文 + 猶予文（再提示のたびに再計算）を必ず
  // この1関数から組み立てる。呼出元は runProvisioning（C-2 検出時 x2）/
  // completeReplace（再検出時）/ awaitReplaceReentry（(ii) 再提示・
  // fail-closed 再提示）の計 5 箇所。
  //
  // 🔴 W21: 番号 `[n]` は表示専用（1-based）— 選択の実体は呼出元が保持する
  // `result.keys`（同じ配列・同じ順序）への位置参照であり、この関数が返す
  // 文字列を再パースしない（index.js の `printAwaitReplaceAndChoose` は
  // `Number(choice) - 1` を `result.keys` に直接インデックスする）。
  // 🔴 - initial ヒントを別行にすると「行数 ≠ 鍵の本数」になり番号と内容が
  // ズレて見える。必ず同じ行の末尾に足す（W21）。
  // 🔴 W25: key_id は 32 桁 hex でなければ `(invalid)` と表示する（実体の
  // key_id — `replace_key_id` に使う値 — はこの表示に関わらず `keys[idx]`
  // からそのまま渡るので選択機能に影響しない。表示の安全側化のみ）。
  // ---------------------------------------------------------------
  function formatAwaitReplaceKeys(keys, surface) {
    const list = Array.isArray(keys) ? keys : [];
    const lines = [];
    list.forEach((k, i) => {
      const rawKeyId = k && k.key_id != null ? String(k.key_id) : '';
      const keyId = KEY_ID_SHAPE.test(rawKeyId) ? rawKeyId : '(invalid)';
      // 🔴 H4: サーバー由来の label は表示前に必ず sanitizeLabel を通す
      // （login-flow 側の一覧整形でも適用・防御多重化）。
      const label = sanitizeLabel(k && k.label);
      const createdAt = sanitizeDateField(k && k.created_at);
      const lastUsedAt = sanitizeDateField(k && k.last_used_at);
      let line = `[${i + 1}] key_id: ${keyId} / label: ${label} / created_at: ${createdAt} / last_used_at: ${lastUsedAt}`;
      if (label.endsWith(' - initial')) {
        line += ` ${g('aux.awaitReplaceInitialHint', surface)}`;
      }
      lines.push(line);
    });
    return lines.join('\n');
  }

  function buildAwaitReplaceMessage(keys, surface, remainingMs) {
    const parts = [
      g('aux.awaitReplaceHeader', surface),
      formatAwaitReplaceKeys(keys, surface),
      g('aux.awaitReplaceConsequence', surface),
      g('aux.awaitReplaceGrace', surface, { remainingMs }),
    ];
    return parts.filter((p) => typeof p === 'string' && p.length > 0).join('\n\n');
  }

  function confirmRequiredResult(surface, identityInfo) {
    const message = `${g('block.consequences', surface, {
      canReturnToLegacy,
      legacyKeyPresent,
      identity: identityInfo,
    })}\n${g('block.confirmContinue', surface)}`;
    return { kind: 'confirm_required', message };
  }

  // 🔴 W-N11: this used to always say case.16 ("別のウィンドウでログアウト操作
  // が行われたため中止しました") even when the SAME window/process is the one
  // that invalidated the baseline (e.g. its own `tradeos_logout` landed
  // between two `enter()` calls of a multi-step flow) — backwards advice,
  // same class of bug N-W2 already fixed for the post-`begin()` guards
  // (login-flow.js:731,766). `tokenStore.noteDiscard()` decides self vs.
  // other from its own in-process counter, not from a guess here.
  function abortDiscarded(attempt, surface) {
    const d = tokenStore.noteDiscard(attempt, {});
    tokenStore.discardToken(attempt);
    tokenStore.endAttempt(attempt);
    return {
      kind: 'failed',
      code: 'discarded',
      reason: d.reason,
      message: d.reason === 'other' ? g('case.16', surface) : g('case.10', surface),
    };
  }

  function provisionFailure(e, attempt, surface) {
    const status = e && e.status;
    const code = e && e.code;
    tokenStore.discardToken(attempt);
    tokenStore.endAttempt(attempt);
    if (status === 403 && code === 'email_not_verified') {
      return { kind: 'failed', code: 'email_not_verified', message: g('case.5', surface) };
    }
    if (status === 403 && code === 'legal_consent_required') {
      return { kind: 'failed', code: 'legal_consent_required', message: g('case.8', surface, { variant: 'legal_consent_required' }) };
    }
    if (status === 503 && code === 'legal_consent_unavailable') {
      return { kind: 'failed', code: 'legal_consent_unavailable', message: g('case.8', surface, { variant: 'legal_consent_unavailable' }) };
    }
    if (status === 409 && code === 'link_required') {
      return { kind: 'failed', code: 'link_required', message: g('case.6', surface) };
    }
    // 🔴 D2 v2.2 (2026-09-11): GET #7 の 404 not_linked（account_link 無し）/
    // 409 rekeying（差し替え claim 中）— どちらも case.8 の variant
    // （既存の分類体系の中に収める。31 計数を増やさない）。
    if (status === 404 && code === 'not_linked') {
      return { kind: 'failed', code: 'not_linked', message: g('case.8', surface, { variant: 'not_linked' }) };
    }
    if (status === 409 && code === 'rekeying') {
      return { kind: 'failed', code: 'rekeying', message: g('case.8', surface, { variant: 'rekeying' }) };
    }
    // 🔴 D2 v2.2: engine_unavailable（503・engine 不達）は専用の分岐を持たず、
    // この既定終端（case.8・variant 無し）へ自然に落ちる。`code` はそのまま
    // 保持されるので呼び手は `result.code === 'engine_unavailable'` を判別できる。
    return { kind: 'failed', code: code || 'server_error', message: g('case.8', surface) };
  }

  function reissueFailure(e, attempt, surface) {
    const status = e && e.status;
    const code = e && e.code;
    // 🔴 2026-09-26（R3 レビュー①）: チェック順序（email_verified → label →
    // key_id 形状 → username 解決 → G1 → 回数制限 → engine）の先頭2つが #7b
    // でも返り得る — provisionFailure() と同じ案内へ揃える（旧実装はこの2つ
    // が無く末尾の汎用 case.7+case.4p フォールバックに落ちていた）。
    if (status === 403 && code === 'email_not_verified') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return { kind: 'failed', code: 'email_not_verified', message: g('case.5', surface) };
    }
    if (status === 403 && code === 'legal_consent_required') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return { kind: 'failed', code: 'legal_consent_required', message: g('case.8', surface, { variant: 'legal_consent_required' }) };
    }
    if (status === 503 && code === 'legal_consent_unavailable') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return { kind: 'failed', code: 'legal_consent_unavailable', message: g('case.8', surface, { variant: 'legal_consent_unavailable' }) };
    }
    if (status === 409 && code === 'rekeying') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return { kind: 'failed', code: 'rekeying', message: g('case.8', surface, { variant: 'rekeying' }) };
    }
    // 🔴 N-2: token は take 済み。再 GET も再 POST もしない
    if ((status === 400 && code === 'key_id_required') || (status === 404 && code === 'key_not_found')) {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      tokenStore.noteAuthFailure({ code: 'key_state_changed', at: now() });
      // 🔴 H1: ⑦' は独立キーではなく case.7 の variant（W147 / W-A103・31 計数を増やさない）。
      return { kind: 'failed', code: 'key_state_changed', message: g('case.7', surface, { variant: 'key_state_changed' }) };
    }
    if (status === 404 && code === 'not_provisioned') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return { kind: 'failed', code: 'not_provisioned', message: g('case.8', surface) };
    }
    // 🔴 2026-09-26: #7b の 409 account_disabled（G1 偽・口座無効。TMP →
    // 実口座の差し替え後の旧口座などで返る。再ログインすれば新しい口座へ
    // 解決されるのが通常）— case.8 の variant。
    if (status === 409 && code === 'account_disabled') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return { kind: 'failed', code: 'account_disabled', message: g('case.8', surface, { variant: 'account_disabled' }) };
    }
    // 🔴 2026-09-26: #7b の 429 rate_limited（global_id 単位1時間5回の上限）
    // — case.7 の variant。aux.reissueUncertain（サーバー側で鍵が発行され
    // ている可能性の一文）は付けない — 上限に達しただけでサーバーは何も
    // 発行していない。
    if (status === 429 && code === 'rate_limited') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return {
        kind: 'failed',
        code: 'rate_limited',
        message: g('case.7', surface, { variant: 'rate_limited', retryAfterSec: e && e.retryAfterSec }),
      };
    }
    tokenStore.discardToken(attempt);
    tokenStore.endAttempt(attempt);
    // 🔴 D2 v2.2 (2026-09-11): #7b が 5xx またはタイムアウト（kind:'TRANSPORT'）
    // で終端した場合だけ、サーバー側で鍵が発行されている可能性がある旨を
    // 末尾に一文追加する（構造は変えない — 既存の case.7 + case.4p のまま）。
    const kind = e && e.kind;
    const uncertain = kind === 'TRANSPORT' || (typeof status === 'number' && status >= 500)
      ? `\n${g('aux.reissueUncertain', surface)}`
      : '';
    return {
      kind: 'failed',
      code: code || 'reissue_failed',
      message: `${g('case.7', surface)}\n${g('case.4p', surface)}${uncertain}`,
    };
  }

  // ---------------------------------------------------------------
  // 0.7.0 — RT 段（新 D-9 ①〜④ / §1.5 / §5 #12 W5）
  //
  // 🔴 RT の失敗・中断・拒否は RT だけの失敗にする: ここから返るのは
  // 「RT の結果」だけで、呼び手（BT の done 経路）はそれを done の一文に
  // 添えるだけ。BT の鍵・keymeta・auth failure の記録には一切触れない
  // （tokenStore.noteAuthFailure / noteDiscard は BT の表示に出るので呼ばない）。
  // 🔴 呼び手はロック保持中・endAttempt の前に呼ぶ（D-9 ②）。
  // ---------------------------------------------------------------
  const RT_PASSTHROUGH_CODES = new Set([
    'not_linked',
    'backend_not_linkable',
    'entitlement_inactive',
    'email_not_verified',
    'rekeying',
    'account_disabled',
    'rate_limited',
    'legal_consent_required',
    'legal_consent_unavailable',
  ]);

  function rtFailureCode(e, phase) {
    const code = e && e.code;
    const status = e && e.status;
    if (code === 'EXPIRED') return 'expired';
    if (code === 'DISCARDED' || code === 'ENDED') return 'discarded';
    if ((status === 400 && code === 'key_id_required') || (status === 404 && code === 'key_not_found')) {
      return 'key_state_changed';
    }
    if (RT_PASSTHROUGH_CODES.has(code)) return code;
    if (status === 401) return 'expired';
    if (phase === 'reissue' && ((e && e.kind === 'TRANSPORT') || (typeof status === 'number' && status >= 500))) {
      return 'reissue_uncertain';
    }
    return 'server_error';
  }

  function noteRt(outcome) {
    if (typeof onRtOutcome !== 'function') return;
    try { onRtOutcome(outcome); } catch { /* best-effort: RT bookkeeping never fails a login */ }
  }

  function rtFail(code, e) {
    const o = { status: 'failed', code };
    if (code === 'rate_limited' && e && typeof e.retryAfterSec === 'number') o.retryAfterSec = e.retryAfterSec;
    noteRt(o);
    return o;
  }

  function awaitReplaceMessageFor(attempt, keys, surface, deadline) {
    const body = buildAwaitReplaceMessage(keys, surface, deadline);
    return attempt && attempt.replacePurpose === 'rt'
      ? `${g('aux.rt', surface, { code: 'await_replace' })}\n\n${body}`
      : body;
  }

  function rtAwaitReplace(attempt, keys, surface) {
    tokenStore.snapshotKeys(attempt, keys);
    attempt.replacePurpose = 'rt';
    noteRt({ status: 'failed', code: 'await_replace' });
    const deadline = tokenStore.remaining(attempt);
    return { status: 'await_replace', code: 'await_replace', keys, deadline, message: awaitReplaceMessageFor(attempt, keys, surface, deadline) };
  }

  function writeRtDiscardKeymeta(attempt, keyId, route) {
    const ok = writeKeymeta({
      key_id: keyId,
      issued_at: now(),
      route,
      email: attempt.email,
      discarded_at: new Date(now()).toISOString(),
      // 🔴 0.7.0 残差 W3: 実際の理由（BT の破棄記録と同じ 'self' / 'other'）。
      // 旧版は常に 'logout' だった（他プロセスの logout でも）。
      discard_reason: tokenStore.discardReason(attempt),
    }, rtKeymetaFile);
    if (ok) deleteBreadcrumb(rtBreadcrumbFile);
  }

  // POST /me/rt-apikey → 保存（D-9 ③: 保存の直前と書込の直後に matchesBaseline）
  async function rtReissueAndSave(attempt, decision) {
    if (!tokenStore.matchesBaseline(attempt)) return rtFail('discarded');
    let r;
    try {
      // 🔴 D-9 ②: 'rt' 用途の 1 回きりの take。deadline が尽きていれば EXPIRED
      // で RT だけ失敗（take が残り時間を検査する）。
      const tok = tokenStore.take(attempt, 'rt');
      r = await rtLeg.reissue(tok, { key_id: decision.key_id ?? undefined, label: label7b() });
    } catch (e) {
      return rtFail(rtFailureCode(e, 'reissue'), e);
    }

    // 保存の直前
    if (!tokenStore.matchesBaseline(attempt)) {
      writeRtDiscardKeymeta(attempt, r.key_id, decision.route);
      return rtFail('discarded');
    }

    rtLeg.keyProvider.applyKey(r.api_key);
    try {
      rtLeg.keyProvider.writeCached(r.api_key);
    } catch {
      rtLeg.keyProvider.resetKey();
      const ok = writeKeymeta({ key_id: r.key_id, issued_at: now(), route: decision.route, email: attempt.email }, rtKeymetaFile);
      if (ok) deleteBreadcrumb(rtBreadcrumbFile);
      return rtFail('cache_write_failed');
    }

    // 書込の直後
    if (!tokenStore.matchesBaseline(attempt)) {
      let c = null;
      try { c = rtLeg.keyProvider.clear({ expect: r.api_key }); } catch { c = { ok: false, blanked: false }; }
      rtLeg.keyProvider.resetKey();
      writeRtDiscardKeymeta(attempt, r.key_id, decision.route);
      return rtFail(c && c.ok === false && c.blanked === false ? 'clear_failed' : 'discarded');
    }

    // 🔴 H1: 鍵ファイルの書込が成功した後だけ key_fp を残す（④' の失敗経路には残さない）
    const ok = writeKeymeta({ key_id: r.key_id, issued_at: now(), route: decision.route, email: attempt.email, key_fp: keyFingerprint(r.api_key) }, rtKeymetaFile);
    if (ok) deleteBreadcrumb(rtBreadcrumbFile);
    noteRt({ status: 'ok' });
    return { status: 'ok', keyId: r.key_id, route: decision.route, replacedKeyId: decision.key_id ?? null };
  }

  async function runRtStageLocked(attempt, surface) {
    if (!tokenStore.matchesBaseline(attempt)) return rtFail('discarded');
    let L;
    try {
      L = await rtLeg.list(tokenStore.peek(attempt));
    } catch (e) {
      return rtFail(rtFailureCode(e, 'list'), e);
    }
    let decision = decide(L, null, attempt, rtLeg);
    if (decision.kind === 'C-2') return rtAwaitReplace(attempt, L, surface);
    if (decision.needsRecheck) {
      let L2;
      try {
        L2 = await rtLeg.list(tokenStore.peek(attempt));
      } catch (e) {
        return rtFail(rtFailureCode(e, 'list'), e);
      }
      if (!L2.find((k) => k.key_id === decision.key_id)) {
        decision = decide(L2, null, attempt, rtLeg);
        if (decision.kind === 'C-2') return rtAwaitReplace(attempt, L2, surface);
      }
    }
    return rtReissueAndSave(attempt, decision);
  }

  function keepBtDecision(L, attempt) {
    if (!rtLeg) return null;
    let rtCached = null;
    try { rtCached = rtLeg.keyProvider.readCached(); } catch { rtCached = null; }
    if (rtCached) return null;
    let cachedKey = null;
    try { cachedKey = keyProvider.readCached(); } catch { cachedKey = null; }
    if (!cachedKey) return null;
    let km = null;
    try { km = keyProvider.readKeymeta(); } catch { km = null; }
    if (!km || km.key_id == null || km.discarded_at || km.clear_failed_at) return null;
    if (!km.email || !attempt || km.email !== attempt.email) return null;
    // 🔴 H1: keymeta が鍵ファイルの鍵を指していること。指紋が無い（0.6.0 の
    // keymeta）か一致しないときは保たず、D-8 の通常経路（(B) の rotate 等）へ落とす。
    if (typeof km.key_fp !== 'string' || !km.key_fp || keyFingerprint(cachedKey) !== km.key_fp) return null;
    const list = Array.isArray(L) ? L : [];
    if (!list.some((k) => k.key_id === km.key_id)) return null;
    return { cachedKey, keyId: km.key_id };
  }

  // never throws; null when the RT stage is not wired (plugin / legacy)
  async function runRtStage(attempt, surface) {
    if (!rtLeg) return null;
    try {
      return await runRtStageLocked(attempt, surface);
    } catch {
      return rtFail('server_error');
    }
  }

  // RT の結果を done に添える一文（失敗でも BT の done は done のまま）
  function rtSuffix(rt, surface) {
    if (!rt) return '';
    if (rt.status === 'await_replace') return `\n${rt.message}`;
    return `\n${g('aux.rtLoginResult', surface, rt)}`;
  }

  function rtSummary(rt) {
    if (!rt) return undefined;
    const out = { status: rt.status };
    if (rt.code) out.code = rt.code;
    if (rt.keyId) out.keyId = rt.keyId;
    if (rt.status === 'await_replace') {
      out.keys = rt.keys;
      out.deadline = rt.deadline;
    }
    return out;
  }

  // 🔴 0.7.0 残差 W2: RT 段を待っている間に、このプロセス自身の tradeos_logout が
  // 入った（logout は BT / RT の鍵ファイルを消し、両 upstream を resetKey 済み）。
  // ここで BT の done を返すと「ログインが完了しました」と言いながら鍵が無い
  // 状態になるので、BT の 6 点目（post-#7b discard の 'self'）と同じ case.10 に
  // RT の 'discarded' の一文を添えて返す。
  // ⚠️ 他プロセスの logout（'other'）はここでは扱わない — このプロセスの BT 鍵は
  // 適用されたまま使えるので、D-9 ③ のとおり RT だけの失敗にとどめる。
  function loggedOutDuringRtStage(attempt) {
    return !!rtLeg && !tokenStore.matchesBaseline(attempt) && tokenStore.discardReason(attempt) === 'self';
  }

  function abortAfterRtStage(attempt, surface, btKeyId) {
    try { keyProvider.resetKey(); } catch { /* best-effort */ }
    const d = tokenStore.noteDiscard(attempt, btKeyId != null ? { keyId: btKeyId } : {});
    tokenStore.discardToken(attempt);
    tokenStore.endAttempt(attempt);
    const rt = { status: 'failed', code: 'discarded' };
    noteRt(rt);
    return {
      kind: 'failed',
      code: 'discarded',
      reason: d.reason,
      message: `${g('case.10', surface)}\n${g('aux.rt', surface, rt)}`,
      rt: rtSummary(rt),
    };
  }

  // BT の done の直前の後始末。RT が AWAIT_REPLACE に入ったときだけ試行を
  // 生かしたまま返す（次の tradeos_login の replace_key_id で RT を完了する）。
  function finishBtDone(attempt, rt) {
    if (!rt || rt.status !== 'await_replace') {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
    }
    tokenStore.clearAuthFailure(); // 🔴 W1: done を組み立てるときだけクリアする（W158）
  }

  // AWAIT_REPLACE（RT）の再入: 人が選んだ RT の鍵を rotate する。
  // 失敗は RT だけ（BT の鍵・状態には触れない）。
  async function completeRtReplaceLocked(attempt, replaceKeyId, surface) {
    const lockNonce = acquireLock();
    if (lockNonce == null) {
      // plugin 残差 W3: purpose を添える（BT は完了済み — RT だけの結果と分かるように）
      return { kind: 'busy', purpose: 'rt', message: g('entry.busy', surface) };
    }
    const endRt = (o) => {
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return { kind: 'failed', purpose: 'rt', code: o.code, message: g('aux.rtLoginResult', surface, o) };
    };
    try {
      let L;
      try {
        L = await rtLeg.list(tokenStore.peek(attempt));
      } catch (e) {
        return endRt(rtFail(rtFailureCode(e, 'list'), e));
      }
      let decision;
      if (L.find((k) => k.key_id === replaceKeyId)) {
        decision = { key_id: replaceKeyId, route: 'rotate' };
      } else {
        decision = decide(L, null, attempt, rtLeg);
        if (decision.kind === 'C-2') {
          const a = rtAwaitReplace(attempt, L, surface);
          return { kind: 'await_replace', purpose: 'rt', keys: a.keys, deadline: a.deadline, message: a.message };
        }
      }
      const res = await rtReissueAndSave(attempt, decision);
      if (res.status !== 'ok') return endRt(res);
      tokenStore.discardToken(attempt);
      tokenStore.endAttempt(attempt);
      return {
        kind: 'done',
        purpose: 'rt',
        keyId: res.keyId,
        route: res.route,
        message: g('aux.rtLoginResult', surface, res),
        rt: rtSummary(res),
      };
    } finally {
      releaseLock(lockNonce);
    }
  }

  // ---------------------------------------------------------------
  // D-8 本体（§4.1）— begin() 済みの attempt を受け取り 6 checkpoint を通す
  // ---------------------------------------------------------------
  async function runProvisioningLocked(attempt, surface) {
    // 1 点目
    if (!tokenStore.matchesBaseline(attempt)) return abortDiscarded(attempt, surface);

    // ①' identity 検出器（consented なら素通し）
    if (!attempt.consented) {
      const det = detectIdentity(attempt);
      if (det.verdict === 'mismatch') {
        try {
          keyProvider.setPendingGate({ reason: 'identity_mismatch', expected: det.expected, seen: det.seen });
        } catch {
          gatePendingMem = true;
          tokenStore.discardToken(attempt);
          tokenStore.endAttempt(attempt);
          return { kind: 'failed', code: 'gate_persist_failed', message: g('case.13', surface) };
        }
        tokenStore.discardToken(attempt);
        tokenStore.endAttempt(attempt);
        // 🔴 H5: 検出直後の failed 応答は「response」段（再入指示つき）。既定（note 段）は
        // 帰結文への追記専用で再入指示が無い（block.consequences の identity 名指し版が別途担う）。
        return { kind: 'failed', code: 'identity_gate_pending', message: g('block.identityDetected', surface, { stage: 'response' }) };
      }
      if (det.verdict === 'match') {
        try { keyProvider.clearPendingGate(); } catch { /* gatePendingMem は落とさない（W146） */ }
      }
      // verdict === 'none' → 対象外（入口 (2')(i) が既に捕捉している想定）
    } else {
      try {
        keyProvider.clearPendingGate();
        gatePendingMem = false;
      } catch {
        // gatePendingMem は維持
      }
    }

    // 2 点目
    if (!tokenStore.matchesBaseline(attempt)) return abortDiscarded(attempt, surface);

    // ① POST #5（冪等・ロック外）
    let r5;
    try {
      r5 = await tradeosApi.provisionBt(tokenStore.peek(attempt), { label: label5() });
    } catch (e) {
      return provisionFailure(e, attempt, surface);
    }

    let K0 = null;
    let case9 = false;
    if (r5 && r5.status === 201) {
      K0 = r5.key_id;
      if (r5.serverDate != null) {
        const t = r5.serverDate instanceof Date ? r5.serverDate.getTime() : new Date(r5.serverDate).getTime();
        if (!Number.isNaN(t)) {
          writeBreadcrumb({ sub_hash: sha256Hex(attempt.sub), date_lo: t - 60_000, date_hi: t + 60_000, key_id: K0 });
        } else {
          writeBreadcrumb({ sub_hash: sha256Hex(attempt.sub), key_id: K0 });
        }
      } else {
        writeBreadcrumb({ sub_hash: sha256Hex(attempt.sub), key_id: K0 });
      }
    }

    // ================= 臨界区間 =================
    const lockNonce = acquireLock();
    if (lockNonce == null) {
      return { kind: 'busy', message: g('entry.busy', surface) };
    }
    try {
      // 3 点目
      if (!tokenStore.matchesBaseline(attempt)) return abortDiscarded(attempt, surface);

      let L;
      try {
        L = await tradeosApi.listKeys(tokenStore.peek(attempt));
      } catch (e) {
        return provisionFailure(e, attempt, surface);
      }

      // 🔴 0.7.0（2026-10-03 決定・RT の鍵だけを取り直すログイン）: この端末の
      // BT の鍵がキャッシュにあり、その keymeta の key_id が有効一覧にあり、
      // 同じアカウント（email 一致）で、RT の鍵だけが無い — このときは BT の
      // #7b を撃たず（BT の鍵は変えない）、RT 段だけを回す。
      // ⚠️ D-8 の (A)〜(C-2) にはこの「保つ」分岐が無い（(B) は rotate する）
      // ため、ここで明示的に分ける。
      const keep = keepBtDecision(L, attempt);
      if (keep) {
        // 4 点目と同じ照合（BT は何も書かないが、RT 段の前提として）
        if (!tokenStore.matchesBaseline(attempt)) return abortDiscarded(attempt, surface);
        keyProvider.applyKey(keep.cachedKey);
        const rt = await runRtStage(attempt, surface);
        if (loggedOutDuringRtStage(attempt)) return abortAfterRtStage(attempt, surface, null);
        finishBtDone(attempt, rt);
        const successMsg = g('aux.doneSuccess', surface, {
          email: attempt.email,
          key_id: keep.keyId,
          replaced_key_id: null,
        });
        const result = { kind: 'done', message: `${successMsg}${rtSuffix(rt, surface)}`, keyId: keep.keyId, email: attempt.email, route: 'keep' };
        if (rt) result.rt = rtSummary(rt);
        return result;
      }

      let decision = decide(L, K0, attempt);
      case9 = decision.kind === 'C-0';

      if (decision.kind === 'C-2') {
        tokenStore.snapshotKeys(attempt, L);
        const deadline = tokenStore.remaining(attempt);
        return { kind: 'await_replace', keys: L, deadline, message: buildAwaitReplaceMessage(L, surface, deadline) };
        // 🔴 endAttempt を呼ばない（W43）
      }

      if (decision.needsRecheck) {
        let L2;
        try {
          L2 = await tradeosApi.listKeys(tokenStore.peek(attempt));
        } catch (e) {
          return provisionFailure(e, attempt, surface);
        }
        const stillThere = L2.find((k) => k.key_id === decision.key_id);
        if (!stillThere) {
          decision = decide(L2, K0, attempt);
          case9 = decision.kind === 'C-0';
          if (decision.kind === 'C-2') {
            tokenStore.snapshotKeys(attempt, L2);
            const deadline = tokenStore.remaining(attempt);
            return { kind: 'await_replace', keys: L2, deadline, message: buildAwaitReplaceMessage(L2, surface, deadline) };
          }
        }
      }

      // 4 点目
      if (!tokenStore.matchesBaseline(attempt)) return abortDiscarded(attempt, surface);

      let r7b;
      try {
        const tok = tokenStore.take(attempt); // single-use — 🔴 W4: try 内（EXPIRED でも endAttempt を通す）
        r7b = await tradeosApi.reissueKey(tok, { key_id: decision.key_id ?? undefined, label: label7b() });
      } catch (e) {
        return reissueFailure(e, attempt, surface);
      }

      // 5 点目
      if (!tokenStore.matchesBaseline(attempt)) {
        const d = tokenStore.noteDiscard(attempt, { keyId: r7b.key_id });
        const ok = writeKeymeta({
          key_id: r7b.key_id,
          issued_at: now(),
          route: decision.route,
          email: attempt.email,
          discarded_at: d.at,
          discard_reason: d.reason,
        });
        if (ok) deleteBreadcrumb();
        tokenStore.endAttempt(attempt);
        // 🔴 W5: 'self'（#7b 送出後のこの process 自身の logout）は D-11 ⑩（case.10）で説明する。
        return {
          kind: 'failed',
          code: 'discarded',
          reason: d.reason,
          message: d.reason === 'other' ? g('case.14', surface) : g('case.10', surface),
        };
      }

      keyProvider.applyKey(r7b.api_key); // 🔴 先に適用（A-46）
      try {
        keyProvider.writeCached(r7b.api_key);
      } catch {
        keyProvider.resetKey();
        const ok = writeKeymeta({ key_id: r7b.key_id, issued_at: now(), route: decision.route, email: attempt.email });
        if (ok) deleteBreadcrumb();
        tokenStore.endAttempt(attempt);
        return { kind: 'failed', code: 'cache_write_failed', message: g('case.4p', surface) };
      }

      // 6 点目
      if (!tokenStore.matchesBaseline(attempt)) {
        const c = keyProvider.clear();
        let extra = null;
        if (c && c.ok === false && c.blanked === false) extra = g('case.15', surface);
        keyProvider.resetKey();
        const d = tokenStore.noteDiscard(attempt, { keyId: r7b.key_id });
        const ok = writeKeymeta({
          key_id: r7b.key_id,
          issued_at: now(),
          route: decision.route,
          email: attempt.email,
          discarded_at: d.at,
          discard_reason: d.reason,
        });
        if (ok) deleteBreadcrumb();
        tokenStore.endAttempt(attempt);
        // 🔴 W9: 6 点目（post-#7b discard）も 'self' は case.10（5 点目と同じ・case.16 は他プロセス専用）。
        const base = d.reason === 'other' ? g('case.14', surface) : g('case.10', surface);
        return { kind: 'failed', code: 'discarded', reason: d.reason, message: extra ? `${base}\n${extra}` : base };
      }

      // 🔴 H1: 鍵ファイルの書込が成功した後だけ key_fp を残す（④' の失敗経路には残さない）
      const ok = writeKeymeta({ key_id: r7b.key_id, issued_at: now(), route: decision.route, email: attempt.email, key_fp: keyFingerprint(r7b.api_key) });
      if (ok) deleteBreadcrumb();
      // 🔴 0.7.0（D-9 ②）: BT の鍵を保存した後、同じ試行の寿命の中で RT 鍵を取る。
      const rt = await runRtStage(attempt, surface);
      if (loggedOutDuringRtStage(attempt)) return abortAfterRtStage(attempt, surface, r7b.key_id);
      finishBtDone(attempt, rt);

      // 🔴 H3: D-4 必須の 4 要素（email 復唱 / 置き換えた鍵の key_id 復唱 /
      // 再起動案内 / 上限2本の注意）を aux.doneSuccess から必ず組み込む。
      const successMsg = g('aux.doneSuccess', surface, {
        email: attempt.email,
        key_id: r7b.key_id,
        replaced_key_id: decision.key_id ?? null,
      });
      const message = `${case9 ? `${g('case.9', surface)}\n${successMsg}` : successMsg}${rtSuffix(rt, surface)}`;
      const result = { kind: 'done', message, keyId: r7b.key_id, email: attempt.email, route: decision.route };
      if (rt) result.rt = rtSummary(rt);
      return result;
    } finally {
      releaseLock(lockNonce); // 🔴 保存/破棄はすべて解放の前（W28）
    }
  }

  // 🔴 A-H1: fireReadyEffects() runs AFTER the cross-process lock is released
  // (not inside runProvisioningLocked's try/finally) — ensureUpstreamInit(bd)
  // is a network call, and holding `.oidc-login.lock` across it would make a
  // concurrent second login/rotate attempt (L-1) wait on network I/O it has
  // nothing to do with instead of just the critical section itself.
  async function runProvisioning(attempt, surface) {
    const result = await runProvisioningLocked(attempt, surface);
    if (result && result.kind === 'done') {
      const initOk = await fireReadyEffects();
      // 🔴 X-H10: a failed eager init must not turn 'done' into 'failed' — it
      // only gets a warning appended to the (already-successful) message.
      if (!initOk) result.message = `${result.message}\n${g('aux.readyInitFailed', surface)}`;
    }
    return result;
  }

  // 🔴 N-W2: `baseline` ({counter, epochFileValue} from tokenStore.prepare(),
  // ALWAYS in scope at every real call site — see runDeviceFlow/runBrowserFlow
  // below) lets this distinguish WHO caused the BASELINE_UNAVAILABLE/ABORTED
  // mismatch, the same way tokenStore.noteDiscard() already does for the
  // post-#7b discard paths (W5/W9): if the live in-process counter has moved
  // past baseline.counter, THIS process's own tradeos_logout raced the login
  // (case.10, "ログアウトしました…") — that used to always say case.16
  // ("別のウィンドウで…"), which is simply false when it was the SAME window.
  function mapOidcError(e, surface, baseline) {
    const code = e && e.code;
    // 🔴 A-W4: BASELINE_UNAVAILABLE (token-store.begin() found the epoch file
    // missing/empty — i.e. an invalidate() landed between token acquisition
    // and begin()) and ABORTED (R-H1's shouldContinue() observed a baseline
    // mismatch mid-wait/poll — the same underlying event, just caught at a
    // different point) both mean "a logout raced this login attempt", not a
    // generic server error. ⑯ (case.16) / ⑩ (case.10) are the existing
    // "別のウィンドウで…" / "ログアウトしました…" copy — reuse them instead
    // of the misleading generic case.8.
    if (code === 'BASELINE_UNAVAILABLE' || code === 'ABORTED') {
      const d = baseline ? tokenStore.noteDiscard({ counter: baseline.counter }, {}) : { reason: 'other' };
      return {
        kind: 'failed',
        code: 'discarded',
        reason: d.reason,
        message: d.reason === 'other' ? g('case.16', surface) : g('case.10', surface),
      };
    }
    return { kind: 'failed', code: code || 'oidc_error', message: g('case.8', surface) };
  }

  // ---------------------------------------------------------------
  // (3) IdP フロー + D-8 起動（§5）
  //
  // 🔴 `wait`（D-4 / P-36 / P-37）:
  //   - 既定 false。**browser flow のときだけ**有効
  //   - device flow では無視して即 `started`（user_code を人に届ける経路が
  //     この戻り値しか無いため・P-36）
  //   - browser→device フォールバックが起きた時点で `wait` を打ち切り、
  //     `verification_uri(_complete)` + `user_code` をその応答で即返す（P-37）
  //   - surface:'tty' は device flow を対話で完走する（blueprint §2.9）
  // ---------------------------------------------------------------
  // 🔴 N-W1: the LAST shouldContinue() check inside oidc.pollDevice() /
  // waitForToken() runs BEFORE the final IdP round trip that actually
  // produces `tok` (up to ~15s: the token-endpoint request's own timeout).
  // A `tradeos_logout` landing in that gap went undetected, because
  // tokenStore.begin() just snapshots whatever epoch/counter are LIVE at
  // call time as the new attempt's own baseline — it never compares against
  // the baseline THIS flow actually started with. Re-check `matchesBaseline
  // (baseline)` (the same {counter, epochFileValue} snapshot runFlow() took
  // from prepare(), threaded through by every caller below) one line before
  // begin() closes that gap.
  async function beginAttemptAndProvision(tok, { surface, consented, baseline }) {
    if (baseline && !tokenStore.matchesBaseline(baseline)) {
      clearPendingPrompt(); // N-W3: don't leave a dead device_code visible
      const d = tokenStore.noteDiscard({ counter: baseline.counter }, {});
      return {
        kind: 'failed',
        code: 'discarded',
        reason: d.reason,
        message: d.reason === 'other' ? g('case.16', surface) : g('case.10', surface),
      };
    }
    // 🔴 token が取れた時点で user_code は用済み。ここで捨てておかないと、
    // AWAIT_REPLACE 中の 2 本目（D-20）が「進行中」ではなく古い user_code を
    // 再提示してしまう。
    clearPendingPrompt();
    const attempt = tokenStore.begin({
      accessToken: tok.access_token,
      expiresIn: tok.expires_in,
      sub: tok.sub,
      email: tok.email,
      consented,
    });
    return runProvisioning(attempt, surface);
  }

  // 🔴 N-W3: an ABORTED pollDevice()/waitForToken() error means a logout
  // raced the IdP wait AFTER setPendingPrompt(d) already ran — without this,
  // tradeos_auth_status keeps showing a user_code/URL for a login attempt
  // that has already been torn down.
  function clearPendingPromptOnAbort(e) {
    if (e && e.code === 'ABORTED') clearPendingPrompt();
  }

  // device flow 本体。mcp では背景継続 + `started` を即返し、tty では完走する。
  //
  // 🔴 R-H1 (A-60): `baseline` is the {counter, epochFileValue} snapshot
  // runFlow() took from tokenStore.prepare() BEFORE this flow started. It is
  // deliberately NOT a live `attempt` record — none exists yet at this point
  // (an attempt is only created once a token comes back, inside
  // beginAttemptAndProvision → tokenStore.begin()). Passing it into
  // shouldContinue lets tokenStore.matchesBaseline() detect a logout
  // (invalidate() bumps both the counter and the epoch file) that happens
  // WHILE we are still waiting on the IdP, not just after a token exists.
  async function runDeviceFlow({ surface, consented, baseline }) {
    let d;
    try {
      d = await oidc.startDevice();
    } catch (e) {
      inFlightState = null;
      return mapOidcError(e, surface, baseline);
    }
    setPendingPrompt(d);
    // 🔴 H6: tty はこの直後に polling へ入り、呼び手（runSetupOidc 等）には
    // 完了まで一切戻らない。`started{...}` を経由できない surface なので、
    // ここで通知しておかないと user_code/URL が一度も人の目に触れない。
    if (typeof onDevicePrompt === 'function') {
      try {
        onDevicePrompt({
          userCode: d.user_code,
          verificationUri: d.verification_uri,
          verificationUriComplete: d.verification_uri_complete,
          expiresIn: d.expires_in,
        });
      } catch {
        // 通知の失敗でログインフロー自体を止めない（best-effort）。
      }
    }

    const run = async () => {
      try {
        const tok = await oidc.pollDevice({
          device_code: d.device_code,
          code_verifier: d.code_verifier,
          interval: d.interval,
          expires_in: d.expires_in,
          // 🔴 R-H1: was `() => true` — a logout during device polling was
          // never observed, so #5/#7b could still fire after tradeos_logout.
          shouldContinue: () => tokenStore.matchesBaseline(baseline),
        });
        return await beginAttemptAndProvision(tok, { surface, consented, baseline });
      } catch (e) {
        clearPendingPromptOnAbort(e); // N-W3
        return mapOidcError(e, surface, baseline);
      } finally {
        inFlightState = null;
      }
    };

    if (surface === 'tty') return run();

    const p = run();
    inFlightState = p; // 背景継続（(0) の busy 判定だけに使う）
    markPromptDelivered(); // この応答で user_code を届ける
    return startedFromDevice(d, surface);
  }

  // 🔴 R-W6: `message` is built from `aux.started` here (not left for the
  // caller to add) so every `kind:'started'` return — device flow, the
  // browser-flow fallback via resolveFallback() below, AND the reentry path
  // in enter() — carries the same guidance, including the R-M1 explanation
  // when `verificationUri` came back undefined (host mismatch, discarded by
  // oidc.js for safety).
  function startedFromDevice(d, surface) {
    const verificationUri = d.verification_uri_complete || d.verification_uri;
    return {
      kind: 'started',
      userCode: d.user_code,
      verificationUri,
      message: g('aux.started', surface, { userCode: d.user_code, verificationUri }),
    };
  }

  async function runBrowserFlow({ surface, consented, wait, baseline }) {
    let h;
    try {
      h = await oidc.startBrowser();
    } catch (e) {
      // 待受が張れない（LISTEN_FAILED 等）→ 同一 epoch 内で device へ
      return runDeviceFlow({ surface, consented, baseline });
    }
    let launched = false;
    try {
      launched = await oidc.launchBrowser(h.authUrl);
    } catch {
      launched = false;
    }
    if (!launched) {
      // 起動できないと分かっているので 60s 待たずに device へ（D-2 / P-37）
      try { h.close(); } catch { /* best-effort */ }
      return runDeviceFlow({ surface, consented, baseline });
    }

    // フォールバックが起きたら wait を打ち切るための早期解決口（P-37）
    let resolveFallback = () => {};
    const fallback = new Promise((r) => { resolveFallback = r; });

    const run = async () => {
      let tok = null;
      try {
        // 🔴 R-H1: was `() => true` — see runDeviceFlow's comment above.
        tok = await h.waitForToken({
          timeoutMs: BROWSER_WAIT_MS,
          shouldContinue: () => tokenStore.matchesBaseline(baseline),
        });
      } catch (e) {
        // 🔴 R-H1: an ABORTED here means a logout raced the browser wait —
        // the original blanket `catch { tok = null }` swallowed this and fell
        // through to the 60s-timeout device fallback, silently starting a
        // SECOND IdP round-trip after the user had just logged out. Terminate
        // instead, the same way the device-flow path does.
        if (e && e.code === 'ABORTED') {
          inFlightState = null;
          clearPendingPromptOnAbort(e); // N-W3 (defensive — no prompt set yet on this path)
          try { h.close(); } catch { /* best-effort */ }
          return mapOidcError(e, surface, baseline);
        }
        tok = null;
      }
      if (tok != null) {
        try {
          return await beginAttemptAndProvision(tok, { surface, consented, baseline });
        } catch (e) {
          return mapOidcError(e, surface, baseline);
        } finally {
          inFlightState = null;
        }
      }
      // 60s 無応答 → device へフォールバック（同一 epoch 内・W-A5 / D-2）
      try { h.close(); } catch { /* best-effort */ }
      let d;
      try {
        d = await oidc.startDevice();
      } catch (e) {
        inFlightState = null;
        const failed = mapOidcError(e, surface, baseline);
        resolveFallback(failed);
        return failed;
      }
      setPendingPrompt(d);
      // wait 中（または tty）なら、この race 結果が実際に呼び手へ返る＝届く。
      // wait:false のときは誰も受け取らないので「未達」のまま残し、
      // 次の tradeos_login / tradeos_auth_status が拾う（D-3）。
      if (wait === true || surface === 'tty') markPromptDelivered();
      resolveFallback(startedFromDevice(d, surface)); // 🔴 ここで wait を打ち切る
      try {
        const tok2 = await oidc.pollDevice({
          device_code: d.device_code,
          code_verifier: d.code_verifier,
          interval: d.interval,
          expires_in: d.expires_in,
          // 🔴 R-H1: was `() => true`.
          shouldContinue: () => tokenStore.matchesBaseline(baseline),
        });
        return await beginAttemptAndProvision(tok2, { surface, consented, baseline });
      } catch (e) {
        clearPendingPromptOnAbort(e); // N-W3 — setPendingPrompt(d) above IS live here
        return mapOidcError(e, surface, baseline);
      } finally {
        inFlightState = null;
      }
    };

    const p = run();
    inFlightState = p;

    if (wait === true || surface === 'tty') {
      return Promise.race([p, fallback]);
    }
    // 🔴 wait:false（既定）: authUrl を即返してバックグラウンド継続
    return { kind: 'started', verificationUri: h.authUrl, message: g('aux.started', surface, { verificationUri: h.authUrl }) };
  }

  async function runFlow({ surface, consented, wait }) {
    clearPendingPrompt(); // 新しいフローを始めるので古い user_code は捨てる
    // 🔴 R-H1 (A-60): the baseline snapshot that shouldContinue() checks
    // throughout the entire IdP wait — see runDeviceFlow's comment.
    let baseline;
    try {
      baseline = await tokenStore.prepare();
    } catch {
      inFlightState = null;
      return { kind: 'prepare_failed', message: g('case.13', surface) };
    }

    // 🔴 tty は device flow を対話で完走する（blueprint §2.9）。browser flow の
    // 「開いたあと待つ」は stdio の MCP サーバー向けの形。
    if (flow === 'browser' && surface !== 'tty') {
      return runBrowserFlow({ surface, consented, wait, baseline });
    }
    return runDeviceFlow({ surface, consented, baseline });
  }

  // ---------------------------------------------------------------
  // AWAIT_REPLACE 再入（§4.3）
  // ---------------------------------------------------------------
  async function completeReplaceLocked(attempt, replaceKeyId, surface) {
    const lockNonce = acquireLock();
    if (lockNonce == null) {
      return { kind: 'busy', message: g('entry.busy', surface) };
    }
    try {
      let L;
      try {
        L = await tradeosApi.listKeys(tokenStore.peek(attempt));
      } catch (e) {
        if (e && e.status === 401) {
          tokenStore.discardToken(attempt);
          tokenStore.endAttempt(attempt);
          return { kind: 'failed', code: 'expired', message: g('case.7', surface) };
        }
        return provisionFailure(e, attempt, surface);
      }

      let decision;
      // 🔴 A-W6: track ⑨ (case.9) the same way runProvisioning does — a (C-0)
      // breadcrumb reclaim reached via the AWAIT_REPLACE reentry path (the
      // held snapshot no longer contains `replaceKeyId`, e.g. it expired on
      // the server between the two calls) deserves the same "前回中断した
      // ログインで発行された鍵を回収しました" note as the first-attempt path.
      let case9 = false;
      const stillThere = L.find((k) => k.key_id === replaceKeyId);
      if (stillThere) {
        decision = { key_id: replaceKeyId, route: 'rotate' };
      } else {
        decision = decide(L, null, attempt);
        case9 = decision.kind === 'C-0';
        if (decision.kind === 'C-2') {
          tokenStore.snapshotKeys(attempt, L);
          const deadline = tokenStore.remaining(attempt);
          return { kind: 'await_replace', keys: L, deadline, message: buildAwaitReplaceMessage(L, surface, deadline) };
        }
      }

      if (!tokenStore.matchesBaseline(attempt)) return abortDiscarded(attempt, surface);

      let r7b;
      try {
        const tok = tokenStore.take(attempt); // 🔴 W4: try 内（EXPIRED でも endAttempt を通す）
        r7b = await tradeosApi.reissueKey(tok, { key_id: decision.key_id ?? undefined, label: label7b() });
      } catch (e) {
        return reissueFailure(e, attempt, surface);
      }

      if (!tokenStore.matchesBaseline(attempt)) {
        const d = tokenStore.noteDiscard(attempt, { keyId: r7b.key_id });
        const ok = writeKeymeta({
          key_id: r7b.key_id, issued_at: now(), route: decision.route, email: attempt.email,
          discarded_at: d.at, discard_reason: d.reason,
        });
        if (ok) deleteBreadcrumb();
        tokenStore.endAttempt(attempt);
        // 🔴 W5: 'self' は D-11 ⑩（case.10）で説明する。
        return { kind: 'failed', code: 'discarded', reason: d.reason, message: d.reason === 'other' ? g('case.14', surface) : g('case.10', surface) };
      }

      keyProvider.applyKey(r7b.api_key);
      try {
        keyProvider.writeCached(r7b.api_key);
      } catch {
        keyProvider.resetKey();
        // 🔴 H2: runProvisioning と同じ形（writeKeymeta の成否を見てから deleteBreadcrumb）。
        const ok = writeKeymeta({ key_id: r7b.key_id, issued_at: now(), route: decision.route, email: attempt.email });
        if (ok) deleteBreadcrumb();
        tokenStore.endAttempt(attempt);
        return { kind: 'failed', code: 'cache_write_failed', message: g('case.4p', surface) };
      }

      if (!tokenStore.matchesBaseline(attempt)) {
        const c = keyProvider.clear();
        let extra = null;
        if (c && c.ok === false && c.blanked === false) extra = g('case.15', surface);
        keyProvider.resetKey();
        const d = tokenStore.noteDiscard(attempt, { keyId: r7b.key_id });
        const ok = writeKeymeta({
          key_id: r7b.key_id, issued_at: now(), route: decision.route, email: attempt.email,
          discarded_at: d.at, discard_reason: d.reason,
        });
        if (ok) deleteBreadcrumb();
        tokenStore.endAttempt(attempt);
        // 🔴 W9: 6 点目（post-#7b discard）も 'self' は case.10（5 点目と同じ・case.16 は他プロセス専用）。
        const base = d.reason === 'other' ? g('case.14', surface) : g('case.10', surface);
        return { kind: 'failed', code: 'discarded', reason: d.reason, message: extra ? `${base}\n${extra}` : base };
      }

      // 🔴 H1: 鍵ファイルの書込が成功した後だけ key_fp を残す（④' の失敗経路には残さない）
      const ok = writeKeymeta({ key_id: r7b.key_id, issued_at: now(), route: decision.route, email: attempt.email, key_fp: keyFingerprint(r7b.api_key) });
      if (ok) deleteBreadcrumb();
      // 🔴 0.7.0（D-9 ②）: AWAIT_REPLACE 経由の BT 完了でも同じ試行の中で RT 鍵を取る。
      const rt = await runRtStage(attempt, surface);
      finishBtDone(attempt, rt);
      const successMsg = g('aux.doneSuccess', surface, {
        email: attempt.email,
        key_id: r7b.key_id,
        replaced_key_id: decision.key_id ?? null,
      });
      const message = `${case9 ? `${g('case.9', surface)}\n${successMsg}` : successMsg}${rtSuffix(rt, surface)}`;
      const result = { kind: 'done', message, keyId: r7b.key_id, email: attempt.email, route: decision.route };
      if (rt) result.rt = rtSummary(rt);
      return result;
    } finally {
      releaseLock(lockNonce);
    }
  }

  // 🔴 A-H1: same lock-release-before-network-effects reasoning as
  // runProvisioning's wrapper above.
  async function completeReplace(attempt, replaceKeyId, surface) {
    const result = attempt.replacePurpose === 'rt' && rtLeg
      ? await completeRtReplaceLocked(attempt, replaceKeyId, surface)
      : await completeReplaceLocked(attempt, replaceKeyId, surface);
    if (result && result.kind === 'done') {
      const initOk = await fireReadyEffects();
      if (!initOk) result.message = `${result.message}\n${g('aux.readyInitFailed', surface)}`;
    }
    return result;
  }

  async function awaitReplaceReentry(attempt, replaceKeyId, confirm, surface) {
    if (replaceKeyId == null) {
      // (ii): 一覧を再提示（新規フローを開始しない）
      const keys = tokenStore.getSnapshot(attempt);
      const deadline = tokenStore.remaining(attempt);
      return { kind: 'await_replace', keys, deadline, message: awaitReplaceMessageFor(attempt, keys, surface, deadline) };
    }
    const snapshot = tokenStore.getSnapshot(attempt) || [];
    const matched = snapshot.find((k) => k.key_id === replaceKeyId);
    if (!matched) {
      // fail-closed: 一覧を再提示
      const deadline = tokenStore.remaining(attempt);
      return {
        kind: 'await_replace',
        keys: snapshot,
        deadline,
        code: 'replace_mismatch',
        message: awaitReplaceMessageFor(attempt, snapshot, surface, deadline),
      };
    }
    // 🔴 R-H3: `replace_key_id` alone used to be sufficient to rotate another
    // device's key out from under it. That is exactly as destructive as the
    // (2') first-provisioning gate (it permanently invalidates a key another
    // terminal is actively using) so it gets the SAME double explicit
    // consent: a full `key_id` match AND `confirm:true`. Without `confirm`,
    // fail-closed the same way an unmatched key_id does — re-present the list,
    // do not rotate.
    if (confirm !== true) {
      const deadline = tokenStore.remaining(attempt);
      return {
        kind: 'await_replace',
        keys: snapshot,
        deadline,
        code: 'confirm_required',
        message: awaitReplaceMessageFor(attempt, snapshot, surface, deadline),
      };
    }
    inFlightState = true;
    try {
      return await completeReplace(attempt, replaceKeyId, surface);
    } finally {
      inFlightState = null;
    }
  }

  // ---------------------------------------------------------------
  // enter()（§5 の入口手順・順序固定: (0) → (1) → (2') → (2) → (3)）
  // ---------------------------------------------------------------
  async function enter(opts = {}) {
    const { replace_key_id: replaceKeyId, surface, confirm, wait } = opts;

    // ---- (0) legacy / READY / in-flight ----------------------------------
    // 🔴 A-W2: this is now the CANONICAL place that decides the legacy-mode
    // `tradeos_login` response — local-tools.js used to re-implement this
    // exact branch with a DIFFERENT guidance key for the legacy-cache case
    // (`block.legacyCacheLogin` vs this branch's `entry.legacy`), which is
    // exactly the "2 実装の分岐領域" drift auth-guidance.js's own header
    // warns about.
    // 🔴 W-N3 (2026-09-16): the comment here used to claim "local-tools.js
    // now delegates unconditionally to enter()" — that stopped being true:
    // local-tools.js's handleLogin() STILL special-cases `mode === 'legacy'`
    // itself, BEFORE ever calling loginFlow.enter() (see its own comment and
    // test/local-tools.test.mjs's "legacy mode never calls loginFlow.enter"
    // assertion). The duplication A-W2 set out to remove is still there —
    // it just happens to read the SAME two guidance keys via the SAME
    // condition as this branch, so it has not (yet) drifted. Do not treat
    // this branch as unreachable for `mode==='legacy'` via the mcp surface:
    // it IS still reachable there (tty's `--setup` path), and would also be
    // reached if local-tools.js's own duplicate branch were ever removed.
    if (mode === 'legacy') {
      const message = modeSource === 'legacy-cache'
        ? g('block.legacyCacheLogin', surface)
        : g('entry.legacy', surface, { legacyCache: false });
      return { kind: 'legacy', message };
    }

    // 🔴 H7 (Round 3): an AWAIT_REPLACE record already in flight (from a PRIOR
    // enter() call on this same run) must always reach (1), never be judged by
    // (0)'s READY check. Without this, a stale cached key (oidc-apikey /
    // hasKey() left over from BEFORE this attempt started — e.g. the file this
    // very attempt is about to replace) makes `isReady` true, and a tty
    // reentry that omits `confirm` (as the plugin's `printAwaitReplaceAndChoose`
    // used to) gets swallowed here and bounced back to `ready`, producing a
    // permanent "取り直しますか → 一覧 → 番号 → ready …" loop that never
    // reaches `completeReplace()`. Detecting "AWAIT_REPLACE in progress" the
    // same way (1) does (current record, live deadline, held snapshot) makes
    // this check independent of what the caller happens to pass.
    const pendingRecord = tokenStore.current();
    const awaitReplaceActive = pendingRecord != null
      && tokenStore.remaining(pendingRecord) > 0
      && tokenStore.getSnapshot(pendingRecord) != null;

    if (!awaitReplaceActive) {
      const btReady = surface === 'mcp' ? !!keyProvider.hasKey() : !!keyProvider.readCached();
      // 🔴 0.7.0（2026-10-03 mcp-client 担当セッション決定）: OIDC で RT 段が
      // 有効なとき、「既にログイン済み」は BT と RT の両方の鍵があるときだけ。
      // RT の鍵が無ければログインへ進める（BT の鍵は下の keep 分岐で保つ）。
      // 🔴 W1: BT と同じ基準にそろえる（mcp = メモリ / tty = ファイル）。ファイル
      // 基準のままだと、別プロセスが RT 鍵を書いたあと、このプロセスは
      // rt.apiKey=null のまま「既にログイン済み」を返し続け、再起動まで直らない。
      const rtReady = !rtLeg || (() => {
        try { return surface === 'mcp' ? !!rtLeg.keyProvider.hasKey() : !!rtLeg.keyProvider.readCached(); } catch { return false; }
      })();
      const isReady = btReady && rtReady;
      if (isReady) {
        // 🔴 mcp は常に ready で短絡（W-A50 の「同じ PC で動いている TradeOS は
        // 約 1 分以内に自動で切り替わる」は tty の明示的な取り直し専用）。
        // tty だけが confirm===true（y 相当）で新規ログインへ進める。
        if (surface !== 'tty' || confirm !== true) {
          return { kind: 'ready', message: g('entry.ready', surface) };
        }
      }
    }

    if (inFlightState) {
      // 🔴 remaining() を見ない・レコードに触れない（A-97 / W60）
      // 🔴 進行中が device flow（browser からのフォールバックを含む）なら、
      //    user_code を届けられる経路はこの戻り値しか無い（D-3）ので併せて返す。
      // 🔴 R-W5: the `busy` return below is the WHOLE device/browser-flow
      // attempt in progress (IdP wait, up to the 300s deadline clamp), not a
      // short acquireLock() critical section — use the 'device_flow' variant
      // so the message doesn't falsely promise "最長30秒" (case.12's default,
      // still correct for the short-lock busy returns elsewhere in this file).
      // 🔴 R-W6: the `started` return just below carries the same
      // userCode/verificationUri as the other `started` sites, so it uses
      // `aux.started` — same guidance, including the R-M1 explanation for a
      // discarded verificationUri — rather than the busy/device_flow text.
      if (pendingPromptState && !pendingPromptState.delivered) {
        markPromptDelivered();
        return {
          kind: 'started',
          message: g('aux.started', surface, {
            userCode: pendingPromptState.userCode,
            verificationUri: pendingPromptState.verificationUri,
          }),
          userCode: pendingPromptState.userCode,
          verificationUri: pendingPromptState.verificationUri,
        };
      }
      return { kind: 'busy', message: g('entry.busy', surface, { variant: 'device_flow' }) };
    }

    // ---- (1) 期限切れ / AWAIT_REPLACE 再入 ---------------------------------
    const current = tokenStore.current();
    if (current != null) {
      if (tokenStore.remaining(current) > 0 && tokenStore.getSnapshot(current) != null) {
        return awaitReplaceReentry(current, replaceKeyId, confirm, surface);
      }
      // 🔴 snapshot が無い残留レコードは期限切れと同じ扱い（W69）。noteDiscard は呼ばない
      tokenStore.discardToken(current);
      tokenStore.endAttempt(current);
      // 🔴 plugin 残差 W2: RT の置き換えの選択（BT は完了済み）が期限切れになった
      // ときは、汎用の case.7（「ログインの有効期限が切れました…最初から」）ではなく
      // RT の期限切れの文言（バックテストはこのまま使える）を返す。
      if (current.replacePurpose === 'rt' && rtLeg) {
        const o = { status: 'failed', code: 'expired' };
        noteRt(o);
        return { kind: 'expired', purpose: 'rt', code: 'expired', message: g('aux.rtLoginResult', surface, o) };
      }
      return { kind: 'expired', message: g('case.7', surface) };
    }

    // ---- (2') 同意 gate（唯一の同意点）------------------------------------
    if (mode === 'oidc' && confirm !== true) {
      let gateReason = null;
      let identityInfo = null;
      const hasKeymeta = (() => { try { return !!keyProvider.keymetaExists(); } catch { return false; } })();
      if (!hasKeymeta && !breadcrumbState().present) {
        gateReason = 'first-provisioning';
        // 🔴 readCached() は条件に入れない（A-126 / P-65 / R-H84）
      } else {
        let pg = null;
        try { pg = keyProvider.pendingGate(); } catch { pg = null; }
        if (pg != null || gatePendingMem) {
          gateReason = 'identity';
          identityInfo = pg && typeof pg === 'object' ? { expected: pg.expected ?? null, seen: pg.seen ?? null } : { expected: null, seen: null };
        }
      }
      if (gateReason != null) {
        gateOffered = true; // R-H86
        return confirmRequiredResult(surface, gateReason === 'identity' ? identityInfo : null);
      }
    }

    if (confirm === true && !gateOffered) {
      // 🔴 offered 無しの confirm:true は同意扱いにしない（R-H86）
      gateOffered = true;
      return confirmRequiredResult(surface, null);
    }

    let consented = false;
    if (confirm === true) {
      gateOffered = false; // 消費
      consented = true;
    }

    // ---- (2) prepare / (3) IdP フロー --------------------------------------
    inFlightState = true;
    return runFlow({ surface, consented, wait });
  }

  return { enter, markClearFailed, pendingPrompt };
}
