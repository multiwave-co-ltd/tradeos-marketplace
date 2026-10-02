// TradeOS MCP client — local tools (G4 / D-4).
//
// 3 本のローカルツール（tradeos_login / tradeos_auth_status / tradeos_logout）
// はモードに関わらず常に tools/list に合成される（A-4）。実処理は
// login-flow.js の enter() / token-store.js / key-providers.js に委譲する。
//
// この module は上位（index.js / handshake.js）から ctx を注入されるだけで、
// env も他群の実ファイルも読まない（§11 の契約）。

export const LOCAL_TOOL_NAMES = ['tradeos_login', 'tradeos_auth_status', 'tradeos_logout'];

export const LOCAL_TOOLS = [
  {
    name: 'tradeos_login',
    description:
      'TradeOS へのログインを開始します。ユーザーが明示的に求めたときだけ呼び出してください。' +
      '利用者が帰結文（confirm_required の内容）を読んで同意したときだけ confirm:true を送ること。' +
      '同意なしに confirm:true を送ってはいけません。' +
      '`replace_key_id` はユーザーが一覧から選んだときだけ送ること。同意なしに送ってはいけません。',
    inputSchema: {
      type: 'object',
      properties: {
        replace_key_id: {
          type: 'string',
          description: 'この端末に鍵を置き換える対象の key_id（AWAIT_REPLACE 応答の一覧から選ぶ）。',
        },
        wait: {
          type: 'boolean',
          description: 'ブラウザ経由のログインで、完了（または device flow へのフォールバック）まで待機するか。',
        },
        confirm: {
          type: 'boolean',
          description:
            '直前の confirm_required 応答の帰結文にユーザーが同意した場合のみ true を送る。' +
            '同意を得ずに true を送ってはならない。',
        },
      },
      additionalProperties: false,
    },
    annotations: { destructiveHint: true, readOnlyHint: false },
  },
  {
    name: 'tradeos_auth_status',
    description: 'TradeOS の現在の認証状態（モード・鍵の有無・ログイン状態など）を表示します（読み取り専用）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { destructiveHint: false, readOnlyHint: true },
  },
  {
    name: 'tradeos_logout',
    description: 'この端末の TradeOS ログイン状態を破棄します（取り消せません）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { destructiveHint: true, readOnlyHint: false },
  },
];

function g(guidance, key, surface, params) {
  try {
    return guidance(key, surface, params);
  } catch {
    return key;
  }
}

function toToolResult(payload) {
  const isError = payload && (payload.kind === 'failed' || payload.kind === 'prepare_failed' || payload.kind === 'expired');
  const text = payload && payload.message != null ? String(payload.message) : JSON.stringify(payload);
  return {
    content: [{ type: 'text', text }],
    isError: !!isError,
    structuredContent: payload,
  };
}

// `pendingGate()` / `lastAuthFailure().code` の値を D-11 のブロックキーへ写す。
// 🔴 H1: ⑦'（key_state_changed）は独立キーではなく case.7 の variant
// （W147 / W-A103・31 計数を増やさない）なので {key, params} で返す。
function authFailureGuidanceKey(code) {
  switch (code) {
    case 'key_state_changed':
      return { key: 'case.7', params: { variant: 'key_state_changed' } };
    case 'identity_gate_pending':
      return { key: 'block.identityDetected', params: undefined };
    case 'gate_persist_failed':
      return { key: 'case.13', params: undefined };
    // 🔴 D2 v2.2 (2026-09-11): GET #7 の 404 not_linked / 409 rekeying — どちらも
    // case.8 の variant（login-flow.js の provisionFailure と同じマッピング）。
    case 'not_linked':
      return { key: 'case.8', params: { variant: 'not_linked' } };
    case 'rekeying':
      return { key: 'case.8', params: { variant: 'rekeying' } };
    default:
      return { key: 'case.8', params: undefined };
  }
}

function normalizeForDisplay(s) {
  if (s == null) return s;
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/[\x00-\x1F\x7F]/g, '').slice(0, 64);
}

// 🔴 2026-09-26 (R3 レビュー④): status 表示は `key=${v}` の template literal
// が undefined/null をそのまま文字列化する（`key_id=undefined` /
// `key_id=null`）— 利用者に内部の欠損状態を英語の型名で見せてしまう。null
// 許容なフィールド（keymeta.key_id/issued_at, last_discard.reason/at/
// key_id）は必ずこれを通す。空文字列に落とす（email フィールドが既に
// `?? ''` で同じ空表示をしているのと揃える）。
function disp(v) {
  return v === undefined || v === null ? '' : String(v);
}

export function createLocalTools(ctx) {
  const {
    loginFlow,
    tokenStore,
    keyProvider,
    guidance,
    envInfo = {},
    upstreams = {},
    bdSnapshotMeta = null,
    // 🔴 logout ⑮ の keymeta 書込（clear_failed_at）。keymeta を所有するのは
    // login-flow.js なので、そのヘルパを index.js が注入する（provider の 13
    // 関数面は変えない・§2.8 / §3.1）。
    markClearFailed = null,
    // 🔴 0.7.0（新 D-9）: OIDC の RT provider（`oidc-rt-apikey` / `oidc-rt-keymeta.json`）
    // と RT 失敗の別記録（index.js の rtOidcFailure）。legacy / plugin では null。
    rtKeyProvider = null,
    rtStatus = null,
  } = ctx || {};

  function writeClearFailedMark() {
    if (typeof markClearFailed === 'function') return !!markClearFailed();
    // 後方互換: ctx が未注入なら loginFlow から直接引く
    if (loginFlow && typeof loginFlow.markClearFailed === 'function') return !!loginFlow.markClearFailed();
    return false;
  }

  async function handleLogin(args = {}) {
    if (envInfo.mode === 'legacy') {
      const msg =
        envInfo.modeSource === 'legacy-cache'
          ? g(guidance, 'block.legacyCacheLogin', 'mcp')
          : g(guidance, 'entry.legacy', 'mcp', { legacyCache: false });
      return { kind: 'legacy', message: msg };
    }
    const { replace_key_id: replaceKeyId, wait, confirm } = args;
    return loginFlow.enter({ replace_key_id: replaceKeyId, wait, confirm, surface: 'mcp' });
  }

  async function handleAuthStatus() {
    const lines = [];
    lines.push(`mode=${envInfo.mode} source=${envInfo.modeSource}`);

    let awaitReplace = null;
    try {
      const cur = tokenStore.current();
      if (cur != null) {
        const snap = tokenStore.getSnapshot(cur);
        if (snap != null && tokenStore.remaining(cur) > 0) {
          // 0.7.0: an AWAIT_REPLACE for the RT key leaves BT READY.
          awaitReplace = { remainingMs: tokenStore.remaining(cur), rt: cur.replacePurpose === 'rt' };
        }
      }
    } catch {
      awaitReplace = null;
    }

    if (awaitReplace && !awaitReplace.rt) {
      lines.push(`login_state=AWAIT_REPLACE remaining_s=${Math.max(0, Math.round(awaitReplace.remainingMs / 1000))}`);
    } else {
      const hasKey = (() => {
        try { return !!keyProvider.hasKey(); } catch { return false; }
      })();
      lines.push(`login_state=${hasKey ? 'READY' : 'NEEDS_LOGIN'}`);
    }

    const cacheNonEmpty = (() => {
      try { return !!keyProvider.readCached(); } catch { return false; }
    })();
    lines.push(`key_cache=${cacheNonEmpty ? 'present' : 'absent'}`);

    let km = null;
    try { km = keyProvider.readKeymeta ? keyProvider.readKeymeta() : null; } catch { km = null; }
    if (km) {
      lines.push(`keymeta.key_id=${disp(km.key_id)} keymeta.issued_at=${disp(km.issued_at)} keymeta.email=${disp(km.email)}`);
    } else {
      lines.push('keymeta=none');
    }

    if (bdSnapshotMeta) {
      lines.push(`bd_tools_snapshot.capturedAt=${bdSnapshotMeta.capturedAt} bd_tools_snapshot.serverVersion=${bdSnapshotMeta.serverVersion}`);
    }
    const bdServerInfo = upstreams && upstreams.bd && upstreams.bd.serverInfo;
    if (bdServerInfo && bdServerInfo.version) {
      lines.push(`bd_live_serverInfo.version=${bdServerInfo.version}`);
    }

    let epochExists = false;
    try { epochExists = !!tokenStore.epochFileExists(); } catch { epochExists = false; }
    lines.push(`oidc_epoch=${epochExists ? 'present' : 'absent'}`);

    let discard = null;
    try { discard = tokenStore.lastDiscard(); } catch { discard = null; }
    if (discard) lines.push(`last_discard.reason=${disp(discard.reason)} last_discard.at=${disp(discard.at)} last_discard.key_id=${disp(discard.keyId)}`);

    let authFail = null;
    try { authFail = tokenStore.lastAuthFailure(); } catch { authFail = null; }
    if (authFail) {
      const gk = authFailureGuidanceKey(authFail.code);
      lines.push(`last_auth_failure=${g(guidance, gk.key, 'mcp', gk.params)}`);
    }

    if (envInfo.placeholderUnexpanded) lines.push(g(guidance, 'block.placeholder', 'mcp'));

    // 🔴 削除できなかった鍵ファイルの残存（R-W107）: keymeta に discarded_at/clear_failed_at が
    // あり かつ OIDC provider の readCached() が非空 のときだけ警告する
    if (km && (km.discarded_at || km.clear_failed_at) && cacheNonEmpty) {
      lines.push('residual_key_file=true');
    }

    let pg = null;
    try { pg = keyProvider.pendingGate ? keyProvider.pendingGate() : null; } catch { pg = null; }
    if (pg) {
      lines.push(`pending_gate.expected=${normalizeForDisplay(pg.expected) ?? ''} pending_gate.seen=${normalizeForDisplay(pg.seen) ?? ''}`);
    }

    // 🔴 D-3: browser flow が背後で device へフォールバックしたときの user_code は、
    // この表示と次の tradeos_login の戻り値でしか人に届かない。
    let prompt = null;
    try { prompt = loginFlow && typeof loginFlow.pendingPrompt === 'function' ? loginFlow.pendingPrompt() : null; } catch { prompt = null; }
    if (prompt && prompt.userCode) {
      lines.push(`pending_device_code=${prompt.userCode} pending_verification_uri=${prompt.verificationUri ?? ''}`);
    }

    if (envInfo.bdMcpUrlOverride) {
      lines.push(`bd_mcp_url_override.host=${envInfo.bdMcpUrlOverride.host}`);
    }

    // 🔴 0.7.0（新 D-9）: RT の連携状態を BT と分けて出す（鍵キャッシュの有無・
    // keymeta の key_id と発行時刻・直近の RT の失敗）。口座番号は出さない。
    if (rtKeyProvider) {
      if (awaitReplace && awaitReplace.rt) {
        lines.push(`rt_login_state=AWAIT_REPLACE remaining_s=${Math.max(0, Math.round(awaitReplace.remainingMs / 1000))}`);
      }
      const rtCache = (() => {
        try { return !!rtKeyProvider.readCached(); } catch { return false; }
      })();
      lines.push(`rt_key_cache=${rtCache ? 'present' : 'absent'}`);
      let rtKm = null;
      try { rtKm = rtKeyProvider.readKeymeta ? rtKeyProvider.readKeymeta() : null; } catch { rtKm = null; }
      if (rtKm) {
        lines.push(`rt_keymeta.key_id=${disp(rtKm.key_id)} rt_keymeta.issued_at=${disp(rtKm.issued_at)}`);
      } else {
        lines.push('rt_keymeta=none');
      }
      let rtFail = null;
      try { rtFail = rtStatus && typeof rtStatus.get === 'function' ? rtStatus.get() : null; } catch { rtFail = null; }
      if (rtFail) {
        lines.push(`rt_last_failure=${g(guidance, 'aux.rt', 'mcp', { code: rtFail.code, retryAfterSec: rtFail.retryAfterSec })}`);
      }
    }
    if (envInfo.rtMcpUrlOverride) {
      lines.push(`rt_mcp_url_override.host=${envInfo.rtMcpUrlOverride.host}`);
    }

    return { kind: 'status', message: lines.join('\n') };
  }

  async function handleLogout() {
    if (envInfo.mode === 'legacy') {
      // 🔴 A-W3: the credentialed-legacy branch used to reuse `block.keep401`
      // ("credentials are NOT configured...") — backwards, since reaching
      // this branch (modeSource !== 'legacy-cache') means credentials ARE
      // configured. `block.legacyCredentialsLogout` says the correct thing:
      // there is no cached session here to log out of.
      const msg =
        envInfo.modeSource === 'legacy-cache'
          ? g(guidance, 'block.legacyCacheLogout', 'mcp')
          : g(guidance, 'block.legacyCredentialsLogout', 'mcp');
      return { kind: 'legacy', message: msg };
    }

    // #7b 送出後（token が take() 済み）に logout したかどうかの判定材料。
    // tokenStore.current() は begin() 直後〜endAttempt() までの attempt を返す実装を想定。
    let tokenTakenBeforeLogout = false;
    try {
      const cur = tokenStore.current();
      tokenTakenBeforeLogout = !!(cur && cur.tokenTaken);
    } catch {
      tokenTakenBeforeLogout = false;
    }

    const inv = tokenStore.invalidate();
    let clearResult = null;
    try {
      clearResult = keyProvider.clear();
    } catch {
      clearResult = { ok: false, blanked: false, error: 'clear_threw' };
    }
    try { keyProvider.resetKey(); } catch { /* best-effort */ }

    // 🔴 0.7.0（新 D-9 ① / レビュー R1 H3・R2 N2）: RT 鍵は資金が動く鍵なので
    // logout は RT の鍵ファイルも消し、RT upstream も resetKey する。🔴 RT の
    // keymeta（oidc-rt-keymeta.json）は消さない — 次回ログインの (B) で自分の
    // 旧 RT 鍵を rotate する手掛かり（消すと毎回新規発行になり旧鍵が enabled の
    // まま残る）。
    let rtClearFailed = false;
    if (rtKeyProvider) {
      let rtClear = null;
      try {
        rtClear = rtKeyProvider.clear();
      } catch {
        rtClear = { ok: false, blanked: false };
      }
      try { rtKeyProvider.resetKey(); } catch { /* best-effort */ }
      if (rtClear && rtClear.ok === false && rtClear.blanked === false) rtClearFailed = true;
      try { if (rtStatus && typeof rtStatus.clear === 'function') rtStatus.clear(); } catch { /* best-effort */ }
    }

    const parts = [];
    let clearFailed = false;
    if (clearResult && clearResult.ok === false) {
      if (clearResult.blanked === false) {
        clearFailed = true;
        parts.push(g(guidance, 'case.15', 'mcp'));
        // 🔴 P-38 / R-W68: keymeta に clear_failed_at を書く（残存鍵警告の条件）。
        try {
          writeClearFailedMark();
        } catch { /* best-effort */ }
      }
    }

    if (rtClearFailed) {
      clearFailed = true;
      parts.push(g(guidance, 'aux.rt', 'mcp', { code: 'clear_failed' }));
    }

    if (!inv || inv.ok === false) {
      parts.push(g(guidance, 'case.11', 'mcp'));
    } else if (tokenTakenBeforeLogout) {
      parts.push(g(guidance, 'case.10', 'mcp'));
    }

    // 🔴 A-86 / A-W1: 応答には常にこの句を含める。auth-guidance.js の
    // `aux.logoutAlwaysNote` が単一ソース（旧版はここに固定文言を直書きして
    // いた — auth-guidance.js 外の 2 本目のコピーだった）。
    parts.push(g(guidance, 'aux.logoutAlwaysNote', 'mcp'));

    return { kind: 'done', message: parts.join('\n'), clearFailed };
  }

  async function handle(msg) {
    const name = msg && msg.params && msg.params.name;
    if (!LOCAL_TOOL_NAMES.includes(name)) return null;
    const args = (msg.params && msg.params.arguments) || {};
    let payload;
    if (name === 'tradeos_login') payload = await handleLogin(args);
    else if (name === 'tradeos_auth_status') payload = await handleAuthStatus();
    else payload = await handleLogout();
    return { jsonrpc: '2.0', id: msg.id, result: toToolResult(payload) };
  }

  return { LOCAL_TOOLS, LOCAL_TOOL_NAMES, handle, handleLogin, handleAuthStatus, handleLogout };
}
