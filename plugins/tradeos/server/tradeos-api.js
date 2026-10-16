// TradeOS MCP client — TradeOS product API (#5 provision-bt / #7 GET / #7b
// POST bt-apikey / 0.7.0: GET・POST・DELETE rt-apikey — spec §1.5).
//
// 🔴 This module never reads process.env or argv (impl-blueprint.md §1.2 —
// env is read only by index.js and passed in via createTradeosApi()'s
// options object).
//
// 🔴 Never log/throw the raw token, the `Authorization` header value, or the
// server's response body (R-W23 — index.js:499 has a prior-art bug of
// dumping non-JSON response bodies to stderr; this module must not repeat
// that for the token endpoint / #7b response, both of which can carry a raw
// secret).
//
// Endpoints (spec §1.3, confirmed contract — see spec.md "確定済みの契約値"):
//   #5  POST {apiBase}/me/provision-bt   — idempotent provision of the
//        backend/tradingaccount ONLY. Issues no key (key issuance is #7b's
//        job — 🔴【2026-09-23 訂正・台帳 #61 / R3 — 2026-09-22 に復元した §9
//        G-12 の回答（spec v0.55）に合わせる】旧記述「+ first key（K0）」は
//        撤回する。201 = newly provisioned this call / 200 = already
//        provisioned. Response body carries NEITHER `key_id` NOR a keys
//        array either way — real server
//        (`atras.product.tradeosapi/.../auth/ProvisionBtController.java:89-95`)
//        returns only `backend` / `tradingaccount` / `already_provisioned`.
//   #7  GET  {apiBase}/me/bt-apikey      — metadata only, enabled keys only.
//   #7b POST {apiBase}/me/bt-apikey      — reissue/rotate; only endpoint
//        that ever returns a raw key, and only once per response.
//
// Error body shape (spec §1.3 G-4 / §17.3): `{"error":{"code":..., "message":...}}`.
// Judged by HTTP status + error.code ONLY — `message` is never parsed for
// control flow (only surfaced, if at all, via auth-guidance.js's canned
// copy — never echoed verbatim from the server, R-W23 applies to error
// bodies too since they can theoretically carry attacker/misconfig-injected
// text from a proxy in front of the real API).

import https from 'node:https';
import http from 'node:http';
import os from 'node:os';

const DEFAULT_API_BASE = 'https://tradeos.tokyo/api/v1';
const DEFAULT_CONNECT_MS = 10_000;
const DEFAULT_TOTAL_MS = 30_000;

// -- label normalization (spec §1.3 / §5 #2a, impl-blueprint.md §2.2) ------

// 🔴 D2 v2.2 (2026-09-11): the server's `label` value-domain regex is
// `\A[\p{IsAlphabetic}\p{IsDigit}　 ._-]{1,64}\z` (Java — `　` is a
// full-width space) and rejects anything else, INCLUDING '(' ')', with 400
// `invalid_label` (checked before `not_provisioned`). The client narrows to
// a strict ASCII SUBSET of what the server accepts — letters/digits/half-
// width space/'.'/'_'/'-' — rather than trying to keep this allow-list in
// lockstep with the server's unicode character-class semantics. Any other
// character (including the server-accepted unicode letters/digits and the
// full-width space) is replaced with '_', not dropped.
// 🔴【2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §1.3 / §5 #2a・#54 D-12】
// 旧記述の length quantifier `{1,64}` は撤回する。実サーバー
// (`atras.framework.core/.../service/ApiKeyService.java:138-139` の
// `MAX_REQUESTED_LABEL_CODE_POINTS = 64 − "tradeos:sso:".length(12) = 52`、
// および `atras.product.tradeosapi/.../auth/BtApiKeyController.java:142-143`
// の `LABEL_PATTERN = \A[...]{1,52}\z`）は要求 label の上限を 52 code point
// とする。この定数は下記 LABEL_MAX_CODE_POINTS に一本化する。
const ALLOWED_LABEL_CHAR = /^[A-Za-z0-9 ._-]$/;

// -- label length bounds (spec §1.3 / §5 #2a v0.55) --------------------
//
// 🔴 送る側（#7b request label の上限）と読む側（sanitizeLabel、下記）は非
// 対称。読む側の 64 はサーバーが「他端末が付けた label」をそのまま返しうる
// 表示安全化の上限であり、送る側の 52 を下げても読む側を下げてはならない
// （読む側は下げると他端末由来の正当な長い label を切り詰めすぎる）。
const LABEL_MAX_CODE_POINTS = 52; // #7b request label ceiling (server: BtApiKeyController LABEL_PATTERN {1,52})
const INITIAL_LABEL_SUFFIX = ' - initial'; // ASCII-only — length === code point count
// #5 の label（hostname + INITIAL_LABEL_SUFFIX）が合成後も LABEL_MAX_CODE_POINTS
// を超えないよう、hostname 側をあらかじめこの分だけ短く切る（42 = 52 − 10）。
const INITIAL_HOSTNAME_MAX_CODE_POINTS = LABEL_MAX_CODE_POINTS - INITIAL_LABEL_SUFFIX.length;

/**
 * Normalize a raw hostname per the shared rule:
 *   - strip control characters (0x00-0x1F, 0x7F) entirely (not replaced)
 *   - replace every character outside the ASCII allow-list (letters,
 *     digits, space, '.', '_', '-') with '_' — see ALLOWED_LABEL_CHAR above
 * Does NOT truncate and does NOT substitute 'unknown-host' — callers do
 * that at their own length (INITIAL_HOSTNAME_MAX_CODE_POINTS=42 for #5,
 * LABEL_MAX_CODE_POINTS=52 for #7b — 🔴【2026-09-23 訂正・台帳 #61 / R3】
 * 旧記述「54 for #5, 64 for #7b」は撤回・spec v0.55 §1.3 / §5 #2a）。
 * @param {string} hostname
 * @returns {string}
 */
export function normalizeLabel(hostname) {
  const h = String(hostname ?? '');
  let out = '';
  for (const ch of h) {
    const cp = ch.codePointAt(0);
    // control chars 0x00-0x1F, 0x7F: stripped entirely (not replaced).
    if (cp <= 0x1f || cp === 0x7f) continue;
    out += ALLOWED_LABEL_CHAR.test(ch) ? ch : '_';
  }
  return out;
}

/** Truncate a string to at most `n` Unicode code points (not UTF-16 units). */
function truncateCodePoints(s, n) {
  const arr = Array.from(s);
  if (arr.length <= n) return s;
  return arr.slice(0, n).join('');
}

/**
 * #7b label: normalize(hostname), truncate to LABEL_MAX_CODE_POINTS (52)
 * code points, 'unknown-host' if empty after that.
 * 🔴【2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §1.3 / §5 #2a・#54 D-12】
 * 旧記述「truncate to 64 code points」は撤回する — 実サーバーの要求 label
 * 上限は 52 code point（ApiKeyService.MAX_REQUESTED_LABEL_CODE_POINTS）。
 * @param {string} [hostname] defaults to os.hostname()
 * @returns {string}
 */
export function reissueLabel(hostname = os.hostname()) {
  const truncated = truncateCodePoints(normalizeLabel(hostname), LABEL_MAX_CODE_POINTS);
  return truncated || 'unknown-host';
}

/**
 * #5 label: normalize(hostname), truncate to INITIAL_HOSTNAME_MAX_CODE_POINTS
 * (42) code points BEFORE appending INITIAL_LABEL_SUFFIX (' - initial', 10
 * chars) so the composed label never exceeds LABEL_MAX_CODE_POINTS (52)
 * (A-131 / N-3 / R-W140 — truncating the composed string instead would
 * silently drop the ' - initial' suffix for long hostnames, and truncating
 * AFTER appending risks a label #5 rejects with 400, which would
 * permanently strand that device out of first-time provisioning).
 * Empty-after-truncation becomes 'unknown-host' BEFORE the suffix is
 * appended (W157: an empty string is otherwise interpreted server-side as
 * "omitted", which would silently drop the ' - initial' marker).
 * 🔴 W150b (D2 v2.2, 2026-09-11): the suffix was originally a
 * parenthesized " initial" marker — '(' and ')' are outside the server's
 * `label` value-domain regex, so
 * EVERY first-time provisioning call was rejected with 400 `invalid_label`.
 * ' - initial' uses only characters in ALLOWED_LABEL_CHAR above.
 * 🔴【2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §1.3 / §5 #2a・#54 D-12】
 * 旧記述「truncate to 54 code points」「so the composed label never exceeds
 * 64」は撤回する（52/42 に改訂）。⚠️ #5 は現契約では label を読まずに捨てる
 * （§9 G-12・G-17）ため、この関数の出力は事実上サーバーに効かないが、将来
 * #5 が label を読むよう戻った場合に備え値域を維持する。
 * @param {string} [hostname] defaults to os.hostname()
 * @returns {string}
 */
export function initialLabel(hostname = os.hostname()) {
  const truncated = truncateCodePoints(normalizeLabel(hostname), INITIAL_HOSTNAME_MAX_CODE_POINTS);
  const base = truncated || 'unknown-host';
  return `${base}${INITIAL_LABEL_SUFFIX}`;
}

/**
 * H4 / impl-blueprint.md §6.6 "(C-2) 一覧応答に必ず含めるもの": sanitize a
 * `label` string returned BY THE SERVER (GET #7 `listKeys`) before it is ever
 * stored, logged, or interpolated into user-facing text — control characters
 * removed, truncated to 64 Unicode code points. Unlike `normalizeLabel()`
 * (used when the CLIENT composes a label to send), this does NOT replace
 * non-ASCII with '_' — a server-stored label may legitimately contain
 * non-ASCII text a user entered elsewhere, and this function's only job is
 * to make the value safe to display, not to re-derive a hostname-shaped
 * value (R-W131 — this file's own contract; auth-guidance.js keeps its own
 * duplicate `sanitizeIdentityLabel` for the same reason as a leaf module).
 * 🔴【2026-09-23・台帳 #61 / R3】この 64 は LABEL_MAX_CODE_POINTS（52・request
 * label の送出側上限）を下げても連動させない — ここは他端末が付けた
 * label を「読む」側の表示安全化上限であり、送出側を下げても他端末由来の
 * 正当な長い label まで切り詰めすぎてはならない（非対称は意図的）。
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeLabel(raw) {
  const s = typeof raw === 'string' ? raw : String(raw ?? '');
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x1f || cp === 0x7f) continue;
    out += ch;
  }
  return truncateCodePoints(out, 64);
}

/**
 * Extract a well-formed keys array from either a bare-array or `{keys:[...]}`
 * response body, normalizing each entry to key_id/label/created_at/
 * last_used_at (P-7 allowlist — never forwards unrecognized fields). Used by
 * GET #7 (`listKeys`) only.
 * 🔴【2026-09-23 訂正・台帳 #61 / R3・spec v0.55 §9 G-12】旧記述「Shared by
 * GET #7 and #5's 200 response (既に採番済み" now returns the same list
 * shape as GET #7)」は撤回する — #5 は 201 / 200 とも鍵の配列を返さない
 * （`backend`/`tradingaccount`/`already_provisioned` の 3 鍵のみ）ため、
 * `provisionBt()` はこの関数を呼ばない。
 * @param {any} json
 * @returns {Array<{key_id: string|undefined, label: string|null, created_at: string|null, last_used_at: string|null}>}
 */
function extractKeysArray(json) {
  const arr = Array.isArray(json) ? json : Array.isArray(json?.keys) ? json.keys : [];
  return arr.map((entry) => ({
    key_id: typeof entry?.key_id === 'string' ? entry.key_id : undefined,
    // 🔴 H4: サーバー由来の label は制御文字除去・64 code point 切詰を経てから返す
    // （サーバーの検証に依存しない・impl-blueprint.md §6.6）。
    label: typeof entry?.label === 'string' ? sanitizeLabel(entry.label) : null,
    created_at: typeof entry?.created_at === 'string' ? entry.created_at : null,
    last_used_at: typeof entry?.last_used_at === 'string' ? entry.last_used_at : null,
  }));
}

// -- HTTP plumbing -----------------------------------------------------

class TradeosApiError extends Error {
  /**
   * @param {string} message never includes response body text (R-W23)
   * @param {{status?: number, code?: string, kind?: string, retryAfterSec?: number}} details
   *   retryAfterSec — 2026-09-26: #7b 429 `rate_limited` の `Retry-After`
   *   ヘッダ由来（parseRetryAfterSeconds()で正規化済み）。他の全 code では
   *   undefined。
   */
  constructor(message, { status, code, kind, retryAfterSec } = {}) {
    super(message);
    this.name = 'TradeosApiError';
    if (status !== undefined) this.status = status;
    if (code !== undefined) this.code = code;
    if (kind !== undefined) this.kind = kind;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

/**
 * @param {string} method
 * @param {URL} url
 * @param {{token?: string, body?: object, userAgent: string, rejectUnauthorized: boolean, connectMs: number, totalMs: number}} opts
 * @returns {Promise<{status: number, json: any, headers: Record<string,string|string[]|undefined>}>}
 */
function request(method, url, opts) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;

    const headers = {
      Accept: 'application/json',
      'User-Agent': opts.userAgent,
    };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (bodyStr !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const reqOptions = {
      method,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      headers,
    };
    if (isHttps) reqOptions.rejectUnauthorized = opts.rejectUnauthorized;

    let settled = false;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new TradeosApiError('TradeOS API へ接続できませんでした（接続タイムアウト）。', { kind: 'TRANSPORT' }));
    }, opts.connectMs);
    const totalTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new TradeosApiError('TradeOS API からの応答がタイムアウトしました。', { kind: 'TRANSPORT' }));
    }, opts.totalMs);

    const cleanup = () => {
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
    };

    const req = transport.request(reqOptions, (res) => {
      clearTimeout(connectTimer); // connected; only the total deadline still applies
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if (raw.length > 0) {
          try {
            json = JSON.parse(raw);
          } catch {
            // 🔴 never echo `raw` into the error/message (R-W23) — the #7b
            // response in particular can carry a raw key even on a
            // malformed/partial body.
            json = null;
          }
        }
        resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new TradeosApiError('TradeOS API からの応答読取中にエラーが発生しました。', { kind: 'TRANSPORT' }));
      });
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new TradeosApiError('TradeOS API への接続に失敗しました。', { kind: 'TRANSPORT' }));
    });

    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

/**
 * Parse the HTTP `Date` response header into a Date. Missing or unparsable
 * -> null (never substitute the local clock — W148 / R-W143: (C-0)'s
 * breadcrumb window must stay fail-safe-unavailable rather than silently
 * using a potentially-skewed local clock).
 * @param {Record<string,string|string[]|undefined>} headers
 * @returns {Date|null}
 */
function parseServerDate(headers) {
  const raw = headers?.date;
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

// 🔴 2026-09-26: #7b の 429 `rate_limited`（global_id 単位で1時間5回）が付ける
// `Retry-After` ヘッダ（spec: 秒の整数）。欠落・非数・非整数・0以下は
// undefined に落とす（呼び手 = login-flow.js の reissueFailure() は
// undefined を「しばらく」表示にフォールバックする）。RETRY_AFTER_MAX_SEC で
// 上限 clamp する（サーバーが異常に大きい値を返しても案内文言が壊れないよう
// 防御的に — R-W23 と同じ「サーバー応答をそのまま信用しない」原則）。
const RETRY_AFTER_MAX_SEC = 86_400;

/**
 * Parse the `Retry-After` response header into a positive integer number of
 * seconds, clamped to RETRY_AFTER_MAX_SEC. Missing/non-numeric/non-integer/
 * non-positive -> undefined (never NaN, never negative).
 * @param {Record<string,string|string[]|undefined>} headers
 * @returns {number|undefined}
 */
function parseRetryAfterSeconds(headers) {
  const raw = headers?.['retry-after'];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return undefined;
  return Math.min(n, RETRY_AFTER_MAX_SEC);
}

// 🔴 X-H9 / spec §5 #2a: the server's `error.code` is response-body content —
// it rides all the way to `structuredContent.code` in the tool response
// (local-tools.js's toToolResult() forwards `payload` verbatim, and
// login-flow.js's provisionFailure()/reissueFailure() pass `e.code` straight
// through on any branch they don't recognize). Only the 8 codes documented in
// spec §17.3, PLUS `rekeying` (GET #7's 409 "差し替え claim 中" variant — used
// by login-flow.js's provisionFailure() and this file's own listKeys() below;
// omitted from the §17.3 "8 種" headline count but a real, spec-referenced
// value, not free text), PLUS `account_disabled` / `rate_limited` (2026-09-26
// — #7b BtApiKeyController.java の確定済み契約: 409 account_disabled は G1
// 偽・口座無効、429 rate_limited は global_id 単位1時間5回の上限。いずれも
// #7b 専任で GET #7 / DELETE #7c からは返らない) are ever allowed through
// verbatim. Anything else — typo, proxy/WAF error page, a future
// undocumented code — is normalized to 'unknown_error' here, at the single
// choke point every caller in this file already goes through.
export const KNOWN_API_ERROR_CODES = new Set([
  'email_not_verified',
  'link_required',
  'key_id_required',
  'key_not_found',
  'not_provisioned',
  'invalid_label',
  'engine_unavailable',
  'not_linked',
  'rekeying',
  // 🔴 2026-09-26: #7b（POST /me/bt-apikey）専用の2種。account_disabled は
  // G1（rekeying判定）が偽で口座自体が無効なケース（409）。rate_limited は
  // global_id 単位で1時間5回の上限（429・Retry-Afterヘッダ付き）。GET #7 /
  // DELETE #7c からは返らない。
  'account_disabled',
  'rate_limited',
  // 🔴 0.7.0 (spec §1.5 / §5 #12 W6): the RT key contract (`/me/rt-apikey`).
  // `entitlement_inactive` (403 — lapsed: new issue / rotate stopped; BT
  // uses the same code) and `backend_not_linkable` (503 —
  // TRADEOS_LINK_RT_ENABLED is OFF). `not_linked` is already above. Adding
  // them here also lets index.js's KNOWN_UPSTREAM_ERROR_CODES echo them into
  // stderr `detail` (never to the user for a 403 — W-N2).
  'entitlement_inactive',
  'backend_not_linkable',
  // 利用規約への同意（tradeosapi LegalConsentInterceptor: 403 required / 503 unavailable）。
  'legal_consent_required',
  'legal_consent_unavailable',
]);

/**
 * Extract `{code, message}` from a §17.3 error body
 * (`{"error":{"code":...,"message":...}}`). Never returns the raw body.
 * `code` is normalized to the known set (X-H9) — `undefined` (no code in the
 * body at all) is preserved as `undefined`, not promoted to 'unknown_error'.
 * @param {any} json
 * @returns {{code: string|undefined, message: string|undefined}}
 */
function extractErrorCode(json) {
  const err = json && typeof json === 'object' ? json.error : undefined;
  if (!err || typeof err !== 'object') return { code: undefined, message: undefined };
  const rawCode = typeof err.code === 'string' ? err.code : undefined;
  return {
    code: rawCode === undefined ? undefined : (KNOWN_API_ERROR_CODES.has(rawCode) ? rawCode : 'unknown_error'),
    message: typeof err.message === 'string' ? err.message : undefined,
  };
}

/**
 * @param {{apiBase?: string, rejectUnauthorized?: boolean, userAgent: string, connectMs?: number, totalMs?: number}} config
 */
export function createTradeosApi({
  apiBase = DEFAULT_API_BASE,
  rejectUnauthorized = true,
  userAgent,
  connectMs = DEFAULT_CONNECT_MS,
  totalMs = DEFAULT_TOTAL_MS,
} = {}) {
  if (!userAgent) throw new Error('createTradeosApi: userAgent is required (D-13)');
  const base = apiBase.endsWith('/') ? apiBase.slice(0, -1) : apiBase;
  const httpOpts = { userAgent, rejectUnauthorized, connectMs, totalMs };

  /**
   * #5 POST /me/provision-bt.
   *
   * 🔴🔴【2026-09-23 訂正・台帳 #61 / R3・2026-09-22 に復元した §9 G-12 の
   * 回答（spec v0.55 §5 #2a）に合わせる】旧記述「201 (newly provisioned this
   * call) still returns `{key_id}` (32-hex). 200 (already provisioned) …
   * returns the SAME list shape as GET #7」は撤回する。
   *
   * 実サーバー（`atras.product.tradeosapi/.../auth/ProvisionBtController.java:89-95`）
   * は 201 / 200 のいずれも body が `backend` / `tradingaccount` /
   * `already_provisioned` の 3 項目のみで、`key_id` も鍵の配列も一切含まない
   * — #5 はもう鍵を発行しない（鍵の発行は #7b の専任）。よって戻り値は
   * 201 / 200 とも `{status, serverDate}` のみで、`key_id` / `keys` の形状
   * 検証は行わない（検証する対象が存在しない）。
   *
   * `label` は要求に付けても構わないが、サーバーは本体を一度も参照せずに
   * 捨てる（`ProvisionBtController.java:69` の `@RequestBody` は本体で未
   * 参照）— 鍵を作らないので label の行き先が無い。したがって理論上
   * `invalid_label` は #5 からは返らなくなったが、下記の一回リトライ機構は
   * 将来の再導入・別経路からの 400 に備えてそのまま残す（デグレなし）。
   *
   * 🔴 W-invalid-label (D2 v2.2): if the server rejects `label` itself (400
   * `invalid_label` — checked before `not_provisioned`), retry EXACTLY ONCE
   * with `label` omitted (server falls back to its own default). If the
   * retry ALSO comes back 400 `invalid_label`, terminate with
   * `err.code === 'invalid_label'` rather than retrying again.
   * @param {string} token access_token (never logged)
   * @param {{label?: string}} args
   * @returns {Promise<{status: 201|200, serverDate: Date|null}>}
   */
  async function provisionBt(token, { label } = {}) {
    const url = new URL(`${base}/me/provision-bt`);
    const doRequest = (lbl) => request('POST', url, {
      ...httpOpts,
      token,
      body: lbl !== undefined ? { label: lbl } : {},
    });

    let { status, json, headers } = await doRequest(label);

    if (status === 400) {
      const { code: badCode } = extractErrorCode(json);
      if (badCode === 'invalid_label') {
        ({ status, json, headers } = await doRequest(undefined));
        const retryErr = extractErrorCode(json);
        if (status === 400 && retryErr.code === 'invalid_label') {
          throw new TradeosApiError('TradeOS API #5 が label を拒否しました。', { status, code: 'invalid_label' });
        }
      }
    }

    const serverDate = parseServerDate(headers);

    // 🔴【2026-09-23 訂正・台帳 #61 / R3】201 / 200 とも body に key_id / keys
    // は無い（§9 G-12）ため、ここでは status と serverDate だけを返す。
    if (status === 201 || status === 200) {
      return { status, serverDate };
    }

    const { code } = extractErrorCode(json);
    if (status === 403 && code === 'email_not_verified') {
      throw new TradeosApiError('メール確認が済むまで利用できません。', { status, code });
    }
    if (status === 409 && code === 'link_required') {
      throw new TradeosApiError('既存の iTRADE アカウントが見つかりました。移行が完了するまでこのアカウントでは利用できません。', { status, code });
    }
    throw new TradeosApiError(`TradeOS API #5 provision-bt が失敗しました（status=${status}）。`, { status, code });
  }

  /**
   * #7 GET /me/bt-apikey. Extracts ONLY key_id/label/created_at/last_used_at
   * per entry — never forwards unrecognized fields (P-7).
   * @param {string} token
   * @returns {Promise<Array<{key_id: string, label: string|null, created_at: string|null, last_used_at: string|null}>>}
   */
  async function listKeys(token) {
    const url = new URL(`${base}/me/bt-apikey`);
    const { status, json } = await request('GET', url, { ...httpOpts, token });

    if (status === 200) {
      return extractKeysArray(json);
    }

    const { code } = extractErrorCode(json);
    if (status === 404) {
      // 🔴 D2 v2.2: 404 は `not_provisioned`（端末未 provision）と `not_linked`
      // （account_link 無し）の2種がある。サーバーが code を返さない場合のみ
      // 旧既定の `not_provisioned` にフォールバックする。
      throw new TradeosApiError('この端末はまだ TradeOS の鍵を発行していません。', { status, code: code ?? 'not_provisioned' });
    }
    if (status === 401) {
      throw new TradeosApiError('TradeOS API への認証に失敗しました。', { status, code });
    }
    if (status === 409 && code === 'rekeying') {
      throw new TradeosApiError('鍵の差し替え手続き中です。', { status, code });
    }
    throw new TradeosApiError(`TradeOS API #7 bt-apikey の取得が失敗しました（status=${status}）。`, { status, code });
  }

  /**
   * #7b POST /me/bt-apikey. `label` is REQUIRED on every call (H1 / R-H87 —
   * omitting it lets the server keep the old label, which leaves a
   * reclaimed dead key permanently marked with the " - initial" suffix).
   * Empty/whitespace `key_id` is treated as "not specified" (not sent) rather than sent
   * literally, matching server-side semantics (§1.3: "空文字・空白のみの
   * key_id は「未指定」").
   *
   * 🔴 W-invalid-label (D2 v2.2): same defensive one-shot retry as
   * `provisionBt` — if 400 `invalid_label`, retry once with `label` omitted
   * (server keeps/falls back to its own label; `key_id` is preserved across
   * the retry so a rotate still targets the same slot). If the retry ALSO
   * comes back 400 `invalid_label`, terminate with `err.code ===
   * 'invalid_label'`.
   * @param {string} token single-use — caller must take() it from
   *   token-store immediately before this call
   * @param {{key_id?: string, label: string}} args
   * @returns {Promise<{status: 201|200, api_key: string, key_id: string}>}
   */
  async function reissueKey(token, { key_id, label }) {
    if (!label) throw new Error('reissueKey: label is required on every #7b call (H1 / R-H87)');
    const url = new URL(`${base}/me/bt-apikey`);
    const trimmedKeyId = typeof key_id === 'string' ? key_id.trim() : '';
    const doRequest = (lbl) => {
      const body = {};
      if (trimmedKeyId !== '') body.key_id = trimmedKeyId;
      if (lbl !== undefined) body.label = lbl;
      return request('POST', url, { ...httpOpts, token, body });
    };

    let { status, json, headers } = await doRequest(label);

    if (status === 400) {
      const { code: badCode } = extractErrorCode(json);
      if (badCode === 'invalid_label') {
        ({ status, json, headers } = await doRequest(undefined));
        const retryErr = extractErrorCode(json);
        if (status === 400 && retryErr.code === 'invalid_label') {
          throw new TradeosApiError('TradeOS API #7b が label を拒否しました。', { status, code: 'invalid_label' });
        }
      }
    }

    if (status === 201 || status === 200) {
      const api_key = typeof json?.api_key === 'string' ? json.api_key : undefined;
      const respKeyId = typeof json?.key_id === 'string' ? json.key_id : undefined;
      // 🔴 W6: 形状検証（非空文字列 / key_id は 32 桁 hex）。欠落・不正形状は
      // MALFORMED として throw する（本文は載せない・R-W23 と同じ理由）。
      if (!api_key || !respKeyId || !/^[0-9a-f]{32}$/i.test(respKeyId)) {
        throw new TradeosApiError('TradeOS API #7b の応答形式が不正です。', { status, code: 'MALFORMED' });
      }
      return { status, api_key, key_id: respKeyId };
    }

    const { code } = extractErrorCode(json);
    if (status === 400 && code === 'key_id_required') {
      throw new TradeosApiError('TradeOS API #7b が key_id を要求しました（枠が上限に達しています）。', { status, code });
    }
    if (status === 404 && code === 'key_not_found') {
      throw new TradeosApiError('指定した鍵が見つかりませんでした（既に無効化されている可能性があります）。', { status, code });
    }
    if (status === 404 && code === 'not_provisioned') {
      throw new TradeosApiError('この端末はまだ TradeOS の鍵を発行していません。', { status, code });
    }
    // 🔴 2026-09-26（R3 レビュー①）: #7b でもチェック順序（email_verified →
    // label → key_id 形状 → username 解決 → G1 → 回数制限 → engine）の先頭2つ
    // （403 email_not_verified / 409 rekeying）が返り得る — provisionBt()
    // :482 / listKeys() :515 と同じ書き方で揃える。旧実装はここが無く汎用の
    // 失敗（末尾の catch-all）に落ちていた。
    if (status === 403 && code === 'email_not_verified') {
      throw new TradeosApiError('メール確認が済むまで利用できません。', { status, code });
    }
    if (status === 409 && code === 'rekeying') {
      throw new TradeosApiError('鍵の差し替え手続き中です。', { status, code });
    }
    // 🔴 2026-09-26: G1（rekeying 判定）が偽で口座自体が無効なケース。TMP →
    // 実口座の差し替え後の旧口座などで返る（再ログインすれば新しい口座へ
    // 解決されるのが通常）。#7b 専用（GET #7 / DELETE #7c からは返らない）。
    if (status === 409 && code === 'account_disabled') {
      throw new TradeosApiError('この口座は現在無効です。', { status, code });
    }
    // 🔴 2026-09-26: global_id 単位で1時間5回の上限（#7b の POST のみ・GET #7
    // / DELETE #7c には無い）。Retry-After ヘッダ（秒の整数）を
    // parseRetryAfterSeconds() で正規化して retryAfterSec として載せる —
    // 欠落・不正値は undefined（本文は載せない・R-W23 と同じ理由）。
    if (status === 429 && code === 'rate_limited') {
      const retryAfterSec = parseRetryAfterSeconds(headers);
      throw new TradeosApiError('TradeOS API #7b が発行回数の上限に達しました。', { status, code, retryAfterSec });
    }
    throw new TradeosApiError(`TradeOS API #7b bt-apikey の再発行が失敗しました（status=${status}）。`, { status, code });
  }

  // ---------------------------------------------------------------------
  // 0.7.0 — RT key endpoints (spec §1.5・確定 2026-10-02 吉田さん §9 R-1)
  //
  //   GET    {apiBase}/me/rt-apikey            — #7 と同形（enabled 全件・生値なし）
  //   POST   {apiBase}/me/rt-apikey            — #7b と同じ 5 分岐・label 必須・
  //                                               生値は応答 1 回だけ
  //   DELETE {apiBase}/me/rt-apikey/{key_id}   — #7c と同形（204 冪等・他人の /
  //                                               無い鍵は 404）
  //
  // RT 固有のエラー: 404 not_linked / 503 backend_not_linkable / 403
  // entitlement_inactive / 409 rekeying・account_disabled / 429 rate_limited。
  // 判定は status + error.code だけ（本文・message は使わない・R-W23）。
  // ---------------------------------------------------------------------

  /**
   * GET /me/rt-apikey.
   * @param {string} token
   * @returns {Promise<Array<{key_id: string, label: string|null, created_at: string|null, last_used_at: string|null}>>}
   */
  async function listRtKeys(token) {
    const url = new URL(`${base}/me/rt-apikey`);
    const { status, json } = await request('GET', url, { ...httpOpts, token });
    if (status === 200) return extractKeysArray(json);
    const { code } = extractErrorCode(json);
    if (status === 404) {
      // RT has no provisioning step (#5 相当は無い) — a 404 is "RT is not
      // linked" unless the server says otherwise.
      throw new TradeosApiError('リアルトレードが連携されていません。', { status, code: code ?? 'not_linked' });
    }
    throw rtCommonError(status, code, undefined, 'GET');
  }

  /**
   * POST /me/rt-apikey. Same 5 branches as #7b; `label` is REQUIRED.
   * @param {string} token single-use for the 'rt' purpose
   * @param {{key_id?: string, label: string}} args
   * @returns {Promise<{status: 201|200, api_key: string, key_id: string}>}
   */
  async function reissueRtKey(token, { key_id, label }) {
    if (!label) throw new Error('reissueRtKey: label is required on every POST /me/rt-apikey call');
    const url = new URL(`${base}/me/rt-apikey`);
    const trimmedKeyId = typeof key_id === 'string' ? key_id.trim() : '';
    const doRequest = (lbl) => {
      const body = {};
      if (trimmedKeyId !== '') body.key_id = trimmedKeyId;
      if (lbl !== undefined) body.label = lbl;
      return request('POST', url, { ...httpOpts, token, body });
    };

    let { status, json, headers } = await doRequest(label);
    if (status === 400) {
      const { code: badCode } = extractErrorCode(json);
      if (badCode === 'invalid_label') {
        ({ status, json, headers } = await doRequest(undefined));
        const retryErr = extractErrorCode(json);
        if (status === 400 && retryErr.code === 'invalid_label') {
          throw new TradeosApiError('TradeOS API rt-apikey が label を拒否しました。', { status, code: 'invalid_label' });
        }
      }
    }

    if (status === 201 || status === 200) {
      const api_key = typeof json?.api_key === 'string' ? json.api_key : undefined;
      const respKeyId = typeof json?.key_id === 'string' ? json.key_id : undefined;
      if (!api_key || !respKeyId || !/^[0-9a-f]{32}$/i.test(respKeyId)) {
        throw new TradeosApiError('TradeOS API rt-apikey の応答形式が不正です。', { status, code: 'MALFORMED' });
      }
      return { status, api_key, key_id: respKeyId };
    }

    const { code } = extractErrorCode(json);
    if (status === 400 && code === 'key_id_required') {
      throw new TradeosApiError('TradeOS API rt-apikey が key_id を要求しました（枠が上限に達しています）。', { status, code });
    }
    if (status === 404 && code === 'key_not_found') {
      throw new TradeosApiError('指定したリアルトレードの鍵が見つかりませんでした。', { status, code });
    }
    if (status === 404) {
      throw new TradeosApiError('リアルトレードが連携されていません。', { status, code: code ?? 'not_linked' });
    }
    throw rtCommonError(status, code, headers, 'POST');
  }

  /**
   * DELETE /me/rt-apikey/{key_id}. 204 is idempotent; another user's or a
   * missing key is 404.
   * @param {string} token
   * @param {string} keyId 32 hex — validated before it is put into the path
   * @returns {Promise<{status: 204}>}
   */
  async function revokeRtKey(token, keyId) {
    const id = typeof keyId === 'string' ? keyId.trim() : '';
    if (!/^[0-9a-f]{32}$/i.test(id)) {
      // Never let a caller-supplied string shape the request path.
      throw new TradeosApiError('key_id の形式が不正です。', { code: 'MALFORMED' });
    }
    const url = new URL(`${base}/me/rt-apikey/${id}`);
    const { status, json } = await request('DELETE', url, { ...httpOpts, token });
    if (status === 204 || status === 200) return { status: 204 };
    const { code } = extractErrorCode(json);
    if (status === 404) {
      throw new TradeosApiError('指定したリアルトレードの鍵が見つかりませんでした。', { status, code: code ?? 'key_not_found' });
    }
    throw rtCommonError(status, code, undefined, 'DELETE');
  }

  // The RT-specific refusals shared by GET / POST / DELETE (§1.5).
  function rtCommonError(status, code, headers, op) {
    if (status === 401) {
      return new TradeosApiError('TradeOS API への認証に失敗しました。', { status, code });
    }
    if (status === 503 && code === 'backend_not_linkable') {
      return new TradeosApiError('リアルトレードはまだ準備中です。', { status, code });
    }
    if (status === 403 && code === 'entitlement_inactive') {
      return new TradeosApiError('ご契約が有効でないため、リアルトレードの鍵を発行できません。', { status, code });
    }
    if (status === 403 && code === 'email_not_verified') {
      return new TradeosApiError('メール確認が済むまで利用できません。', { status, code });
    }
    if (status === 409 && code === 'rekeying') {
      return new TradeosApiError('鍵の差し替え手続き中です。', { status, code });
    }
    if (status === 409 && code === 'account_disabled') {
      return new TradeosApiError('この口座は現在無効です。', { status, code });
    }
    if (status === 429 && code === 'rate_limited') {
      const retryAfterSec = parseRetryAfterSeconds(headers);
      return new TradeosApiError('TradeOS API rt-apikey が発行回数の上限に達しました。', { status, code, retryAfterSec });
    }
    return new TradeosApiError(`TradeOS API rt-apikey (${op}) が失敗しました（status=${status}）。`, { status, code });
  }

  return { provisionBt, listKeys, reissueKey, listRtKeys, reissueRtKey, revokeRtKey };
}

export { TradeosApiError };
