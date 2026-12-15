// TradeOS MCP client — D-11 user-facing copy, single source of truth.
//
// 🔴 Pure module: no I/O, no env reads, no imports of any other project
// module (impl-blueprint.md §1.2 — this file is a "leaf": "他を import しない
// ・副作用なし・純関数と定数のみ"). login-flow.js / local-tools.js /
// handshake.js / the marketplace `runSetup()` all call `guidance(key,
// surface, params)` for every piece of copy shown to a user — no other
// module hardcodes any of this text (W-A38 / R-W67: a second, drifted copy
// of this text anywhere else is exactly the "2 実装の分岐領域" pitfall #19
// in impl-blueprint.md §9).
//
// 🔴 Counting rule (W110 / W-A70 / R-W105): ONE CASE = ONE BLOCK. The count
// is over distinct *situations* the copy addresses, not over the number of
// sentences/paragraphs a block's text contains, and not over the number of
// exported functions. `GUIDANCE_KEYS` is exactly that count — 32 — per
// impl-blueprint.md §6.6 (was 31; A-W3 impl Phase B Round 1 added
// `block.legacyCredentialsLogout` — legacy-with-credentials logout is a
// genuinely distinct situation from legacy-cache logout, not a variant of
// the 401-`keep`-verdict text it used to wrongly reuse):
//   18 (D-11 cases ⓪–⑯ + ④'; ⑦' is a same-block variant of ⑦ and does NOT
//       add to the count — it is produced by case.7 with a `variant` param)
//    + 3 (entry responses: legacy / ready / busy)
//    + 10 (legacy/switch-related blocks)
//    + 1 (placeholder warning)
//   = 32
//
// `surface` ('mcp' | 'tty') lets the SAME situation read naturally in both
// the MCP tool-response copy (says "tradeos_login") and the `--setup` CLI
// prompt copy (says "--setup"), matching impl-blueprint.md §6.1's per-row
// 言い換え column.

const SURFACES = new Set(['mcp', 'tty']);

function assertSurface(surface) {
  if (!SURFACES.has(surface)) {
    throw new Error(`guidance: surface must be 'mcp' or 'tty', got ${JSON.stringify(surface)}`);
  }
}

/** Local copy of the label-normalization rule (see tradeos-api.js) — kept
 * duplicated on purpose: this module must not import tradeos-api.js
 * (leaf-module constraint above). Used only to sanitize `expected`/`seen`
 * account labels pulled from oidc-gate.json before they are ever
 * interpolated into user-facing text (R-W131: that file can contain
 * externally-influenced content, e.g. via dotfile sync tools). */
function sanitizeIdentityLabel(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x1f || cp === 0x7f) continue;
    if (ch === '\n' || ch === '\r') continue;
    out += ch;
  }
  const arr = Array.from(out);
  return arr.length > 64 ? arr.slice(0, 64).join('') : out;
}

// ---------------------------------------------------------------------
// §6.1 — D-11's 18 cases (⓪–⑯ + ④')
// ---------------------------------------------------------------------

const CASE_TEXT = {
  'case.0': () =>
    'TradeOS のアカウントをまだお持ちでない場合は、tradeos.tokyo でアカウントを登録してください' +
    '（ログイン画面からは新規登録できません）。',

  'case.1': (surface) =>
    surface === 'tty'
      ? '`--setup` を実行してください。'
      : '`tradeos_login` を実行してください。',

  'case.2': () =>
    'パスワードを変更した場合、TradeOS ログインは影響を受けません（サーバー側の鍵は' +
    'パスワードに依存しません）。従来方式の場合は、鍵が使えなくなったことを検出した時点で自動的に再発行され' +
    'ます。自動再発行が失敗する場合は設定画面でパスワードを更新してください。',

  'case.3': () =>
    '別の端末を追加する場合、上限は同一プールで2本です。2台目を追加すると新しい鍵が発行され、1台目の' +
    '鍵はそのまま使い続けられます。3台目以降は上限に達しているため、一覧から置き換える鍵を選んでくだ' +
    'さい（`label` と発行日時で見分けられます）。',

  'case.4': () =>
    'ログアウトすると、この端末に保存されている鍵は使われなくなります。' +
    '現在、この端末からサーバー上の鍵を失効させる操作はありません。' +
    '端末を紛失・譲渡した場合は MultiWave へご連絡ください。',

  'case.4p': () =>
    '鍵は発行されましたがこの端末への保存に失敗しました。次回ログイン時に一覧から選び直してください。',

  'case.5': () => '確認が済むまで利用できません。',

  'case.6': () => '既存アカウントの移行が完了するまで利用できません。案内をお待ちください。',

  'case.7': (surface, params = {}) => {
    if (params.variant === 'key_state_changed') {
      return surface === 'tty'
        ? '他の端末で鍵の状態が変わりました。もう一度 `--setup` を実行してください。'
        : '他の端末で鍵の状態が変わりました。もう一度 `tradeos_login` を実行してください。';
    }
    // 🔴 2026-09-26: #7b の 429 rate_limited は独立キーではなく case.7 の
    // variant（key_state_changed と同じパターン — 32 計数を増やさない）。
    // 429 は「サーバー側で鍵が発行された可能性」の一文（aux.reissueUncertain）
    // を付けない — 上限に達しただけでサーバーは何も発行していないため。
    if (params.variant === 'rate_limited') {
      const sec = params.retryAfterSec;
      if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) {
        const min = Math.ceil(sec / 60);
        return `鍵の発行は1時間に5回までのため上限に達しました。約${min}分後にもう一度ログインしてください。`;
      }
      return '鍵の発行は1時間に5回までのため上限に達しました。しばらくしてからもう一度ログインしてください。';
    }
    return surface === 'tty'
      ? 'ログインの有効期限が切れました。もう一度 `--setup` から始めてください。'
      : 'ログインの有効期限が切れました。もう一度 `tradeos_login` から始めてください。';
  },

  // 🔴 D2 v2.2 (2026-09-11): `not_linked`（GET #7 の 404・account_link 無し）
  // と `rekeying`（GET #7 の 409・差し替え claim 中）は独立キーではなく
  // case.8 の variant（W147 / W-A103 と同じパターン — 32 計数を増やさない）。
  'case.8': (surface, params = {}) => {
    if (params.variant === 'not_linked') {
      return 'アカウントの紐付けが見つかりません。TradeOS のアプリ一覧から BT を有効にしてください。';
    }
    if (params.variant === 'rekeying') {
      return '鍵の差し替え手続き中のため、完了までお待ちください。';
    }
    // 🔴 2026-09-26: #7b の 409 account_disabled（G1 偽・口座無効）は独立
    // キーではなく case.8 の variant（not_linked / rekeying と同じパターン
    // — 32 計数を増やさない）。内部 ID や英語 code は見せない。
    if (params.variant === 'account_disabled') {
      return '口座の切り替えが完了している可能性があります。もう一度ログインしてください。解決しない場合は MultiWave へご連絡ください。';
    }
    // 利用規約への同意（case.8 の variant — 32 計数を増やさない）。503 は URL を出さない。
    if (params.variant === 'legal_consent_required') {
      return '利用規約とプライバシーポリシーへの同意が必要です。https://tradeos.tokyo/consent で同意してから、もう一度ログインしてください。';
    }
    if (params.variant === 'legal_consent_unavailable') {
      return '一時的に確認できません。しばらくしてからもう一度ログインしてください。';
    }
    return '現在この操作は利用できません。しばらくしてから再度お試しください。';
  },

  'case.9': () => '前回中断したログインで発行された鍵を回収しました。',

  'case.10': () =>
    'ログアウトしました。進行中だった鍵の発行は完了しても保存されず、次回ログイン時にその鍵を置き換' +
    'えます（今回発行された鍵はサーバー側に残り、現在は失効させられません）。',

  'case.11': () =>
    'ログアウトしました。ただし他のウィンドウで進行中のログイン処理を止められなかった可能性があります。' +
    'Claude を再起動してください。',

  // 🔴 R-W5 (impl Phase B Round 1): "最長30秒" only holds for the short
  // acquireLock() critical sections (a #7b / listKeys round trip). The
  // 'device_flow' variant covers `enter()`'s `inFlightState` branch, where an
  // entire device/browser-flow attempt (IdP authorization + polling) is
  // running — its deadline is clamped to [60s, 300s] (token-store.js
  // DEADLINE_MIN_MS/MAX_MS), so claiming "30秒" there is simply false and
  // trains the user to retry mid-flow instead of waiting out the real window.
  'case.12': (surface, params) => (params && params.variant === 'device_flow'
    ? 'ログイン処理（本人確認）が進行中です。完了まで少々お待ちください（最大5分程度）。'
    : '直前の処理が完了するまでお待ちください（最長30秒）。'),

  'case.13': () =>
    '設定フォルダ（~/.tradeos）に書き込めないためログインを開始できません。フォルダの権限と空き容量を' +
    '確認し、改善しない場合は ~/.tradeos/oidc-epoch を削除してからやり直してください。',

  'case.14': (surface) =>
    'ログインは完了しましたが、その間にログアウト操作が検出されたため鍵は保存しませんでした。' +
    (surface === 'tty' ? 'もう一度 `--setup` を実行してください。' : 'もう一度 `tradeos_login` を実行してください。') +
    ' 繰り返す場合は ~/.tradeos/oidc-epoch が外部（同期ツール等）から書き換えられていないか確認してください。',

  'case.15': () =>
    'ログアウト操作が検出されましたが、鍵ファイルを削除できませんでした。' +
    '`~/.tradeos/oidc-apikey` を手動で削除してください。削除するまで、この端末は次回起動でも同じ鍵で' +
    '動きます。`tradeos_logout` をもう一度実行すると削除を再試行します。それでも消せない場合は' +
    'MultiWave へ連絡してサーバー側で失効してもらってください。',

  'case.16': (surface) =>
    '別のウィンドウでログアウト操作が行われたためログインを中止しました。' +
    (surface === 'tty' ? 'もう一度 `--setup` を実行してください。' : 'もう一度 `tradeos_login` を実行してください。'),
};

// ---------------------------------------------------------------------
// §6.2 — entry response 3 種
// ---------------------------------------------------------------------

const ENTRY_TEXT = {
  'entry.legacy': (surface, params = {}) => {
    let text = '従来方式で設定済みです。';
    if (params.legacyCache) {
      text +=
        surface === 'tty'
          ? ' TradeOS ログインへ切り替えるには `--setup` を実行してください。'
          : ' TradeOS ログインへ切り替えるには、ご自身のターミナルで `--setup` を実行してください（手順は Claude Code の `/tradeos-setup` で確認できます）。';
    }
    return text;
  },
  'entry.ready': () => '既にログイン済みです。',
  'entry.busy': (surface, params) => CASE_TEXT['case.12'](surface, params),
};

// ---------------------------------------------------------------------
// §6.3 — legacy / 切替関連 10 ブロック
// ---------------------------------------------------------------------

const BLOCK_TEXT = {
  'block.legacyCacheLogin': () =>
    '従来方式の鍵で動作中のため、このチャットからは TradeOS ログインに切り替えられません。' +
    '切り替えるには、Claude の外でご自身のターミナルを開き、次のコマンドを実行してください: ' +
    '`node "<プラグインの server/index.js のパス>" --setup`' +
    '（パスは `~/.claude/plugins/` の下にある tradeos のフォルダの中の `server/index.js` です。分からなければ Claude に' +
    '「--setup のコマンドを教えて」と頼んでください）。ターミナルに「TradeOS ログインへの切替が完了しました」と' +
    '表示されたら、Claude Code を再起動してください。',

  'block.legacyCacheLogout': () =>
    '従来方式の鍵で動作中のため、ログアウト操作は鍵に影響しません。TradeOS ログインへ切り替え' +
    'るには、ご自身のターミナルで `--setup` を実行してください（手順は `/tradeos-setup` で確認できます）。',

  'block.keep401': () =>
    'このアカウントには資格情報が設定されていないため、鍵の自動再発行はできません。設定画面でユーザー' +
    '名とパスワードを入力してください。',

  // 🔴 A-W3 (impl Phase B Round 1): `tradeos_logout` while running LEGACY
  // WITH CREDENTIALS (real username/password in user_config, i.e. NOT
  // legacy-cache) used to reuse `block.keep401` — text that literally says
  // "credentials are NOT configured, please enter them". That is the OPPOSITE
  // of true here (credentials ARE configured; that is exactly why this
  // branch is reached instead of `block.legacyCacheLogout`) and gives the
  // user backwards instructions. There is no cached OIDC session to discard
  // in this mode — the key is derived from the configured credentials each
  // time, so logout is a structural no-op; explain that instead.
  'block.legacyCredentialsLogout': () =>
    '従来方式（ユーザー名・パスワード）で動作中です。この鍵は設定された資格情報から都度導出されるため、' +
    'ログアウトで破棄できるものはありません。TradeOS ログインを使うには、設定画面' +
    '（Claude Desktop は拡張機能の「Configure」、Claude Code は `/plugin`）でユーザー名とパスワードの2欄を' +
    '空にして、再起動してください。',

  // §6.4 detail below
  'block.consequences': (surface, params = {}) => buildConsequences(surface, params),

  'block.confirmContinue': (surface) =>
    surface === 'tty'
      ? '上記の内容を確認し、続行してよければ y、中止する場合は N を入力してください。'
      : '続行してよいか、上記の内容をご確認のうえお知らせください。同意をいただいた場合に限り、' +
        '`tradeos_login` を `{confirm:true}` 付きで再実行します（同意なしには実行しません）。',

  'block.setupDone': () => 'TradeOS ログインへの切替が完了しました。次回起動から新しい鍵が使われます。',

  'block.setupLegacyDone': (surface, params = {}) => {
    const variant = params.variant ?? 'success';
    if (variant === 'clear_failed') {
      return (
        '従来方式の鍵は発行済みです。ただし TradeOS ログイン用の鍵ファイルを削除できませんでした。' +
        '`~/.tradeos/oidc-apikey` を手動で削除してください。'
      );
    }
    if (variant === 'epoch_failed') {
      return (
        '従来方式の鍵は発行済みです。' +
        '~/.tradeos/oidc-apikey が残っているため次回起動は TradeOS ログインのままです。' +
        '手動で削除すると従来方式に戻ります。'
      );
    }
    return '従来方式への切替が完了しました。次回起動から従来方式の鍵が使われます。';
  },

  'block.oidcIntro': () => 'TradeOS のログインを開始します（従来方式の再発行は `--setup --legacy`）。',

  // 🔴 W18: the 'response' stage used to say "もう一度 `tradeos_login` を..."
  // unconditionally, even for `surface:'tty'` (where there is no
  // `tradeos_login` tool to call — only `--setup`). Made surface-dependent to
  // match every other re-entry instruction in this file (case.14 / case.16 /
  // entry.legacy above).
  'block.identityDetected': (surface, params = {}) => {
    if (params.stage === 'response') {
      return '別のアカウントでのログインを検出しました。' +
        (surface === 'tty' ? 'もう一度 `--setup` を実行すると確認をお見せします。' : 'もう一度 `tradeos_login` を実行すると確認をお見せします。');
    }
    return '前回とは別のアカウントでのログインが検出されました。';
  },
};

// §6.4 — block.consequences（帰結文、単一ソース）
function buildConsequences(surface, { canReturnToLegacy, legacyKeyPresent, identity } = {}) {
  const parts = [];

  // ① 常時 — 🔴 0.7.0（新 D-9・2026-10-02 Aro 決裁 ■1）で差し替え。旧文言
  // 「切替後は rt_* が使えない・従来方式でのみ利用可」は 0.6.0 のもの（訂正）。
  // ブロック数 32 は変えない（同じ block.consequences の ① を置き換えるだけ）。
  parts.push(
    'TradeOS ログインではリアルトレードも利用できます。ログインの際にリアルトレードの鍵も取得します' +
      '（リアルトレードの連携は TradeOS のアプリ一覧で行います。取得できなかった場合もバックテストはそのまま使えます）。'
  );

  // ② 常時
  parts.push(
    'TradeOS に登録した email が iTRADE の登録 email と一致しない場合は TradeOS 側の新しい作業領域' +
      '（バスケットは空）になり、この操作は取り消せません。メールアドレスが一致していても、従来のアカウントの' +
      '移行が済むまではログインできないことがあります。移行の対象かどうか分からない場合は、進める前に' +
      ' MultiWave へお問い合わせください。iTRADE を初めてお使いの場合は、このまま進めて問題ありません。'
  );

  // ③ / ③'
  if (canReturnToLegacy) {
    parts.push(
      '従来方式に戻すには、TradeOS ログインで起動したあと `tradeos_logout`（TradeOS ログインの鍵を削除し、' +
        '次回起動で従来方式の鍵に戻ります）、または `--setup --legacy`（成功すると TradeOS ログインの鍵を削除します）を' +
        '実行してください。⚠️ 従来方式と TradeOS ログインは同じ上限2本の枠を使うことがあり、' +
        '行き来すると古いほうの鍵が使えなくなる場合があります。'
    );
  } else {
    parts.push(
      '従来方式を使うには、設定画面（Claude Desktop は拡張機能の「Configure」、Claude Code は `/plugin`）で' +
        '従来方式のユーザー名とパスワードを入力して、再起動してください。'
    );
  }

  // identity 名指し版（(ii) のとき）
  if (identity) {
    const expected = sanitizeIdentityLabel(identity.expected);
    const seen = sanitizeIdentityLabel(identity.seen);
    const expectedLabel = expected === null ? '前回とは別のアカウント' : expected;
    parts.push(
      `前回 ${seen ?? '(不明)'} でログインされましたが、この端末の鍵は ${expectedLabel} のものです。` +
        `${seen ?? '(不明)'} で続けると、この端末に保存されている ${expectedLabel} の鍵情報は上書きされます` +
        '（前の鍵はサーバー側で上限2本の枠を占有したまま残ります）。' +
        `${expectedLabel} で続ける場合は影響ありません。`
    );
  }

  // legacyKeyPresent は帰結文の言い換えにだけ使う（gate の発火条件には入れない・P-56/R-H78）
  if (legacyKeyPresent && !canReturnToLegacy) {
    parts.push('（この端末には従来方式の鍵ファイルが残っていますが、`.mcpb` 配布では自動的には使われません。）');
  }

  void surface; // 現状この帰結文自体は surface で文言を変えない（呼出側の block.confirmContinue が変える）
  return parts.join('\n');
}

// ---------------------------------------------------------------------
// §6.5 — プレースホルダ警告 1 ブロック
// ---------------------------------------------------------------------

const PLACEHOLDER_TEXT = {
  'block.placeholder': () => '設定のプレースホルダが展開されていません。',
};

// ---------------------------------------------------------------------
// 計数に含まれない補助文言（単一ソースとしてここに置くが GUIDANCE_KEYS には含めない — §6.6）
// ---------------------------------------------------------------------

const AUX_TEXT = {
  // 🔴 W26: this used to be surface-independent text written from an MCP
  // tool-caller's point of view ("...ユーザーが選ばない限り `replace_key_id`
  // を送らないこと") — nonsensical for a `--setup` tty user reading their own
  // terminal, who never "sends" a `replace_key_id` param at all (they type a
  // number). tty gets an instruction about the actual affordance it has
  // (`--setup` / number entry); mcp keeps the tool-call framing.
  'aux.awaitReplaceHeader': (surface) =>
    surface === 'tty'
      ? '登録済みの鍵（番号を入力して選ぶまでは何も送信されません）:'
      : '登録済みの鍵の一覧です。置き換える鍵をお選びください（鍵の ID は `key_id` です）。選んでいただくまで、' +
        '`replace_key_id` を付けた再実行は行いません。',
  'aux.awaitReplaceConsequence':
    '選んだ鍵を使っている端末はその場で使えなくなります。取り消せません。誤って選んだ場合はその端末で再ログインすれば復旧できます。',
  'aux.awaitReplaceGrace': (surface, params) => {
    // 🔴 呼出規約は guidance(key, surface, params) の params 経由（他の全キーと
    // 統一）。後方互換として params が生の数値（旧テスト由来）で渡された場合も
    // 受け付ける。
    const remainingMs = typeof params === 'number' ? params : (params && params.remainingMs) || 0;
    const totalSec = Math.max(0, Math.floor(remainingMs / 1000));
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    // 🔴 W26: same surface split as aux.awaitReplaceHeader — tty re-does this
    // via `--setup` (no `replace_key_id` param exists at that surface).
    const howTo = surface === 'tty'
      ? '`--setup` をもう一度実行し、番号を選び直してください。'
      : '`tradeos_login` を `replace_key_id` 付きでやり直せます。';
    return (
      `選択の猶予は残り ${min} 分 ${sec} 秒です（再提示のたびに再計算）。時間切れでも失うものはありません。${howTo}`
    );
  },
  'aux.awaitReplaceInitialHint':
    'この鍵は初回発行時のまま回収されていない可能性があります（この端末が現在使っている鍵ではありません。' +
    '同じ端末名で `- initial` の付かない鍵が現在の鍵です）。',
  'aux.gatePersistFailed': () =>
    '確認情報を保存できなかったため、ログインを中止しました。設定フォルダ（~/.tradeos）の権限を確認して' +
    'ください。',
  // 🔴 D2 v2.2 (2026-09-11): #7b が 5xx / タイムアウトで終端したときだけ、
  // 既存の case.7 + case.4p 文言（構造は変えない）の末尾に付け足す一文。
  // #7b はサーバー側で処理が進んでいた可能性がある（応答だけが届かなかった）
  // ため、次回ログイン時の一覧で確認するよう促す。
  'aux.reissueUncertain': () =>
    'サーバー側で鍵が発行されている可能性があります。次回ログイン時の一覧で確認してください。',
  // 🔴 A-W1: this note used to be appended to `tradeos_logout`'s response as
  // a hardcoded literal in local-tools.js — the exact "2 実装の分岐領域"
  // pitfall this file's header warns about. Surface-independent (does not
  // mention `--setup` / `tradeos_login`), so it lives in AUX_TEXT rather
  // than a counted `block.*` key (GUIDANCE_KEYS is already at 32 — adding a
  // 33rd counted key would ripple into every place that asserts
  // GUIDANCE_KEYS.length === 32; N-W11: this comment previously said "32nd"
  // as if 32 were still ahead of us, which stopped being true once
  // block.legacyCredentialsLogout brought the count TO 32 in Round 1).
  'aux.logoutAlwaysNote': () =>
    '他のウィンドウ / 別プロセスで動いている TradeOS は再起動するまで従来の鍵で動き続けます。',

  // 🔴 X-H10 / N-W4: appended to a 'done' response's `message` when the eager
  // ensureUpstreamInit(bd) that fires right after login/rotate could not
  // reach BD in time (short EAGER_INIT_DEADLINE_MS deadline, or a transient
  // 401 within the just-issued key's grace window — key-providers.js's
  // ON401_GRACE_MS). The key IS on disk and applied; this is not an auth
  // failure (never recorded via tokenStore.noteAuthFailure — see
  // login-flow.js's fireReadyEffects()) — only a heads-up that the ordinary
  // pre-await guard on the next BD tool call will retry it.
  'aux.readyInitFailed': () =>
    'バックテストサーバーへの接続確認に失敗しました。次のツール呼出で再試行します。',

  // 🔴 W-N7 / W-R3: グレースウィンドウ（key-providers.js の ON401_GRACE_MS）で
  // 拒否された tool call 自体への案内。`aux.readyInitFailed`（`done` の警告
  // 併記文言 — X-H10/X-H11 の eager ensureUpstreamInit 失敗を指す）とは別物 —
  // 再ログインを促さない点は共通だが状況が違うので文言を分ける。旧実装は
  // 両方に `aux.readyInitFailed` を再利用していたが、spec v0.53 §D-7 は
  // 猶予401で拒否した呼出には「接続確認中です。数秒待って再実行してください」
  // という別文言を明記している（この2概念を1文言に統合してよいという決裁は
  // 存在しない）。
  'aux.grace401Retry': () =>
    '接続確認中です。数秒待って再実行してください。',

  // 🔴 0.7.0（spec §1.5 / D-9 / §5 #12 W1）: OIDC の RT の案内。code は
  // index.js の rtOidcFailure（プロセス内の別記録・rtGate.noteFailure は通さ
  // ない）と login-flow.js の RT 段の結果。独立キーではなく 1 つの aux キーの
  // variant（GUIDANCE_KEYS の 32 計数を増やさない）。🔴 `entitlement_inactive`
  // を「クライアントの更新が必要」（KEY_BAD_TIER）や認証失敗（KEY_AUTH）の
  // 文言に写さない（レビュー R1 H1）。内部の英語 code は見せない。
  'aux.rt': (surface, params = {}) => {
    const relogin = surface === 'tty' ? '`--setup` を実行' : '`tradeos_login` を実行';
    switch (params && params.code) {
      case undefined:
      case null:
      case '':
        return surface === 'tty'
          ? 'リアルトレードの鍵はまだありません。`--setup` を実行すると RT の鍵を取得します。'
          : 'リアルトレードの鍵はまだありません。`tradeos_login` を実行すると RT の鍵を取得します（バックテストの鍵はそのまま使えます）。';
      case 'not_linked':
        return 'リアルトレードが連携されていません。アプリ一覧から RT を連携してください。';
      case 'backend_not_linkable':
        return 'リアルトレードはまだ準備中です。準備が整うまでお待ちください。';
      case 'entitlement_inactive':
        return 'ご契約が有効でないため、リアルトレードの鍵を発行できません。';
      case 'email_not_verified':
        return 'メール確認が済むまでリアルトレードは利用できません。';
      case 'legal_consent_required':
        return '利用規約とプライバシーポリシーへの同意が必要です。https://tradeos.tokyo/consent で同意してから、もう一度ログインしてください。';
      case 'legal_consent_unavailable':
        return '一時的に確認できません。しばらくしてからもう一度ログインしてください。';
      case 'rekeying':
        return 'リアルトレードの鍵の差し替え手続き中のため、完了までお待ちください。';
      case 'account_disabled':
        return 'リアルトレードの口座の切り替えが完了している可能性があります。' +
          `もう一度 ${relogin}してください。解決しない場合は MultiWave へご連絡ください。`;
      case 'rate_limited': {
        const sec = params.retryAfterSec;
        if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) {
          return `リアルトレードの鍵の発行は1時間に5回までのため上限に達しました。約${Math.ceil(sec / 60)}分後にもう一度ログインしてください。`;
        }
        return 'リアルトレードの鍵の発行は1時間に5回までのため上限に達しました。しばらくしてからもう一度ログインしてください。';
      }
      case 'key_state_changed':
        return `他の端末でリアルトレードの鍵の状態が変わりました。もう一度 ${relogin}してください。`;
      case 'await_replace':
        return 'リアルトレードの鍵が上限（2本）に達しています。ログインの応答に出した一覧から、置き換える鍵を選んでください。';
      case 'expired':
        return `ログインの有効期限が切れたため、リアルトレードの鍵を取得できませんでした。もう一度 ${relogin}してください。`;
      case 'discarded':
        return 'リアルトレードの鍵の取得中にログアウト操作が検出されたため、鍵は保存しませんでした。';
      case 'cache_write_failed':
        return 'リアルトレードの鍵は発行されましたが、この端末への保存に失敗しました。次回ログイン時に置き換えます。';
      case 'unauthorized':
        return `リアルトレードの鍵が無効になりました。もう一度 ${relogin}すると RT の鍵を取得し直します。`;
      case 'reissue_uncertain':
        return 'リアルトレードの鍵の取得に失敗しました。サーバー側で鍵が発行されている可能性があります。鍵が上限に達したときは、次回ログイン時に使っていない鍵を選んで外せます。';
      case 'clear_failed':
        return 'リアルトレードの鍵ファイルを削除できませんでした。`~/.tradeos/oidc-rt-apikey` を手動で削除してください。';
      default:
        return `リアルトレードの鍵を取得できませんでした。しばらくしてから ${relogin}してください。`;
    }
  },

  // 0.7.0: `done`（BT のログイン成功）に添える RT の結果の一文（§1.5「done に
  // RT の結果を一文添える」）。失敗でも BT の成功は取り消さない。
  'aux.rtLoginResult': (surface, params = {}) => {
    if (params.status === 'ok') return 'リアルトレードの鍵も取得しました。';
    return `リアルトレード: ${AUX_TEXT['aux.rt'](surface, params)}（バックテストはこのまま使えます）`;
  },

  // D-4 必須の 4 要素: email 復唱 / 置き換えた鍵の key_id 復唱（あれば）/
  // 再起動案内 / 上限2本・他端末の鍵が無効になりうる注意。
  'aux.doneSuccess': (surface, { email, key_id, replaced_key_id } = {}) => {
    const replacedPart = replaced_key_id != null ? ` / 置き換えた鍵: ${replaced_key_id}` : '';
    return (
      `ログインが完了しました（アカウント: ${email ?? '(不明)'} / 鍵: ${key_id ?? '(不明)'}${replacedPart}）。` +
      '一覧に反映されない場合は Claude を再起動してください。上限は2本のため、他端末の鍵が無効になることがあります。'
    );
  },

  // 🔴 R-W6 (impl Phase B Round 1): `kind:'started'` responses (device flow
  // kickoff, browser-flow fallback, and the reentry-after-started case) used
  // to carry raw `userCode`/`verificationUri` fields with no `message` at
  // all — an MCP client with no bespoke UI for those fields had nothing to
  // show the user. `verificationUri` can ALSO legitimately come back
  // `undefined`: oidc.js's R-M1 guard discards `verification_uri(_complete)`
  // when its host does not match the verified issuer host (rejecting a
  // device-authorization response trying to redirect the user off the real
  // IdP). Silently rendering "undefined" there would look like a bug, not a
  // safety measure — spell out why the URL is missing when that happens.
  'aux.started': (surface, { userCode, verificationUri } = {}) => {
    if (!verificationUri) {
      return (
        'ログイン処理を開始しました。確認用 URL は、発行元（TradeOS のログインサーバー）と異なる' +
        'ドメインだったため安全のため表示していません。' +
        (userCode ? `コード「${userCode}」は取得できています。` : '') +
        '少し時間をおいてもう一度お試しいただくか、解決しない場合は MultiWave へご連絡ください。'
      );
    }
    return userCode
      ? `ログイン処理を開始しました。${verificationUri} を開き、表示されたコード「${userCode}」を入力してください。`
      : `ログイン処理を開始しました。${verificationUri} を開いてログインを完了してください。`;
  },
};

// ---------------------------------------------------------------------
// 公開面
// ---------------------------------------------------------------------

/** Ordered, exhaustive list of the 32 counted guidance keys (§6.6). */
export const GUIDANCE_KEYS = [
  // 18 — D-11 cases (⓪–⑯ + ④')
  'case.0',
  'case.1',
  'case.2',
  'case.3',
  'case.4',
  'case.4p',
  'case.5',
  'case.6',
  'case.7',
  'case.8',
  'case.9',
  'case.10',
  'case.11',
  'case.12',
  'case.13',
  'case.14',
  'case.15',
  'case.16',
  // 3 — entry responses
  'entry.legacy',
  'entry.ready',
  'entry.busy',
  // 10 — legacy / switch-related blocks
  'block.legacyCacheLogin',
  'block.legacyCacheLogout',
  'block.keep401',
  'block.legacyCredentialsLogout',
  'block.consequences',
  'block.confirmContinue',
  'block.setupDone',
  'block.setupLegacyDone',
  'block.oidcIntro',
  'block.identityDetected',
  // 1 — placeholder warning
  'block.placeholder',
];

/**
 * manifest.json の `description` は、この module の縮約でなければならない
 * （§5 #3 / §5 #2d「manifest / HTML / md への縮約テスト」）。逐語をここに置き、
 * `test/manifest-consistency.test.mjs` が manifest と突合する。二重管理を避ける
 * ため manifest 側を手で書き換えない。
 */
export const MANIFEST_DESCRIPTION =
  'TradeOS — AIStrategist で戦略ファイルを作り、iTRADE バックテストで検証・改良し、リアルトレードの状況確認と取引の操作'
  + '（緊急停止・注文の取消・手仕舞い・資金の調整・バスケットの本番送信など）までを Claude Desktop から行うクライアント'
  + '（TradeOS ログインで開始。従来のユーザー名/パスワード設定も引き続き利用できます）';

const ALL_TABLES = { ...CASE_TEXT, ...ENTRY_TEXT, ...BLOCK_TEXT, ...PLACEHOLDER_TEXT };

/**
 * @param {string} key one of GUIDANCE_KEYS, or an `aux.*` key (not counted
 *   in GUIDANCE_KEYS but shares this module as the single source — §6.6)
 * @param {'mcp'|'tty'} surface
 * @param {object} [params]
 * @returns {string}
 */
export function guidance(key, surface, params) {
  assertSurface(surface);
  const fn = ALL_TABLES[key] ?? AUX_TEXT[key];
  if (!fn) throw new Error(`guidance: unknown key ${JSON.stringify(key)}`);
  return typeof fn === 'function' ? fn(surface, params) : fn;
}
