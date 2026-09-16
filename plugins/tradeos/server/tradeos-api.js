// TradeOS MCP client — TradeOS product API (#5 provision-bt / #7 GET / #7b
// POST bt-apikey).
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
//   #5  POST {apiBase}/me/provision-bt   — idempotent provision + first key.
//        201 = newly provisioned this call (K0) / 200 = already provisioned.
//        Response body never carries a raw key (G-3, 2026-09-09 decision).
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
const ALLOWED_LABEL_CHAR = /^[A-Za-z0-9 ._-]$/;

/**
 * Normalize a raw hostname per the shared rule:
 *   - strip control characters (0x00-0x1F, 0x7F) entirely (not replaced)
 *   - replace every character outside the ASCII allow-list (letters,
 *     digits, space, '.', '_', '-') with '_' — see ALLOWED_LABEL_CHAR above
 * Does NOT truncate and does NOT substitute 'unknown-host' — callers do
 * that at their own length (54 for #5, 64 for #7b).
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
 * #7b label: normalize(hostname), truncate to 64 code points, 'unknown-host'
 * if empty after that.
 * @param {string} [hostname] defaults to os.hostname()
 * @returns {string}
 */
export function reissueLabel(hostname = os.hostname()) {
  const truncated = truncateCodePoints(normalizeLabel(hostname), 64);
  return truncated || 'unknown-host';
}

/**
 * #5 label: normalize(hostname), truncate to 54 code points BEFORE
 * appending ' - initial' (10 chars) so the composed label never exceeds 64
 * (A-131 / N-3 / R-W140 — truncating the composed string instead would
 * silently drop the ' - initial' suffix for long hostnames, and truncating
 * AFTER appending risks a 74-char label that #5 rejects with 400, which
 * would permanently strand that device out of first-time provisioning).
 * Empty-after-truncation becomes 'unknown-host' BEFORE the suffix is
 * appended (W157: an empty string is otherwise interpreted server-side as
 * "omitted", which would silently drop the ' - initial' marker).
 * 🔴 W150b (D2 v2.2, 2026-09-11): the suffix was originally a
 * parenthesized " initial" marker — '(' and ')' are outside the server's
 * `label` value-domain regex, so
 * EVERY first-time provisioning call was rejected with 400 `invalid_label`.
 * ' - initial' uses only characters in ALLOWED_LABEL_CHAR above.
 * @param {string} [hostname] defaults to os.hostname()
 * @returns {string}
 */
export function initialLabel(hostname = os.hostname()) {
  const truncated = truncateCodePoints(normalizeLabel(hostname), 54);
  const base = truncated || 'unknown-host';
  return `${base} - initial`;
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
 * last_used_at (P-7 allowlist — never forwards unrecognized fields). Shared
 * by GET #7 (`listKeys`) and #5's 200 response (D2 v2.2, 2026-09-11 — "既に
 * 採番済み" now returns the same list shape as GET #7 instead of a bare
 * `{key_id}`).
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
   * @param {{status?: number, code?: string, kind?: string}} details
   */
  constructor(message, { status, code, kind } = {}) {
    super(message);
    this.name = 'TradeosApiError';
    if (status !== undefined) this.status = status;
    if (code !== undefined) this.code = code;
    if (kind !== undefined) this.kind = kind;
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

// 🔴 X-H9 / spec §5 #2a: the server's `error.code` is response-body content —
// it rides all the way to `structuredContent.code` in the tool response
// (local-tools.js's toToolResult() forwards `payload` verbatim, and
// login-flow.js's provisionFailure()/reissueFailure() pass `e.code` straight
// through on any branch they don't recognize). Only the 8 codes documented in
// spec §17.3, PLUS `rekeying` (GET #7's 409 "差し替え claim 中" variant — used
// by login-flow.js's provisionFailure() and this file's own listKeys() below;
// omitted from the §17.3 "8 種" headline count but a real, spec-referenced
// value, not free text) are ever allowed through verbatim. Anything else —
// typo, proxy/WAF error page, a future undocumented code — is normalized to
// 'unknown_error' here, at the single choke point every caller in this file
// already goes through.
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
   * 🔴 D2 v2.2 (2026-09-11): 201 (newly provisioned this call) still returns
   * `{key_id}` (32-hex). 200 (already provisioned) NO LONGER returns a bare
   * `key_id` — it returns the SAME list shape as GET #7 (bare array or
   * `{keys:[...]}`, enabled keys only, `created_at DESC`). Callers must NOT
   * assume `key_id` is present on a 200 response (G-3 — the response body
   * never carries a raw key either way).
   *
   * 🔴 W-invalid-label (D2 v2.2): if the server rejects `label` itself (400
   * `invalid_label` — checked before `not_provisioned`), retry EXACTLY ONCE
   * with `label` omitted (server falls back to its own default). If the
   * retry ALSO comes back 400 `invalid_label`, terminate with
   * `err.code === 'invalid_label'` rather than retrying again.
   * @param {string} token access_token (never logged)
   * @param {{label?: string}} args
   * @returns {Promise<{status: 201, key_id: string, serverDate: Date|null}
   *   | {status: 200, keys: Array<{key_id: string|undefined, label: string|null, created_at: string|null, last_used_at: string|null}>, serverDate: Date|null}>}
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

    if (status === 201) {
      const key_id = json && typeof json.key_id === 'string' ? json.key_id : undefined;
      // 🔴 W10: #7b（reissueKey）と同じ形状検証。key_id は 32 桁 hex でなければ
      // MALFORMED として throw する（本文は載せない・R-W23 と同じ理由）。
      if (!key_id || !/^[0-9a-f]{32}$/i.test(key_id)) {
        throw new TradeosApiError('TradeOS API #5 の応答形式が不正です。', { status, code: 'MALFORMED' });
      }
      return { status, key_id, serverDate };
    }
    if (status === 200) {
      // 🔴 GET #7 と同じ抽出（bare array / {keys:[...]} 両対応）。中身が配列で
      // ありさえすれば成功として扱う — 空配列・key_id 欠落要素があっても
      // MALFORMED にしない（一覧の正は GET #7 が持つ・この応答の keys は
      // 参考情報）。
      const keys = extractKeysArray(json);
      return { status, keys, serverDate };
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

    let { status, json } = await doRequest(label);

    if (status === 400) {
      const { code: badCode } = extractErrorCode(json);
      if (badCode === 'invalid_label') {
        ({ status, json } = await doRequest(undefined));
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
    throw new TradeosApiError(`TradeOS API #7b bt-apikey の再発行が失敗しました（status=${status}）。`, { status, code });
  }

  return { provisionBt, listKeys, reissueKey };
}

export { TradeosApiError };
