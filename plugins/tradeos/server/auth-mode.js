// TradeOS MCP client — auth mode decision (D-1).
//
// 🔴 Pure function, no I/O, no env reads (impl-blueprint.md §1.2: "env は
// index.js だけが読む" — this module never imports node:process, never reads
// argv/env directly; the caller resolves those first and passes plain
// values in).
//
// Judged by the SAME logic on both distributions (.mcpb and marketplace
// plugin) — this file is byte-identical across them (§5 #7 / A-106 / P-45).
// The only difference between distributions is what the CALLER passes for
// `legacyCacheExists`: 🔴 the `.mcpb` distribution has no `--setup` entry
// point and no "method 1" (Web-UI-issued key file) population path, so it
// MUST always pass `legacyCacheExists: false` (A-105). Only the marketplace
// plugin's `index.js` may pass a real value there, and only for the
// "resolve which key to use at MCP-server-startup" call — 🔴 NEVER for the
// `--setup` (TTY) mode decision, which must always pass both cache flags as
// `false` (A-108 / R-H66: this file cannot enforce that split itself since
// it takes the flags as opaque booleans; the caller — `index.js` argv
// dispatch vs `runSetup()` — is responsible for calling it correctly for
// each of the two call sites).

/**
 * @typedef {Object} DecideModeInput
 * @property {string|undefined} username
 * @property {string|undefined} password
 * @property {boolean} oidcCacheExists
 * @property {boolean} legacyCacheExists
 */

/**
 * @typedef {Object} DecideModeResult
 * @property {'oidc'|'legacy'} mode
 * @property {'argv'|'plugin-option'|'env'|'legacy-cache'|'oidc-cache'|'none'|undefined} modeSource
 * @property {string} [error]
 * @property {boolean} placeholderUnexpanded
 */

/**
 * Normalize one credential value per D-1 steps 1-3:
 *   1. `v = (argv[i] ?? '')` — never let `undefined` propagate (spec §189's
 *      D-1 row; an EARLIER spec-review-round "R-W3", not the impl Phase B
 *      Round 1 risks_tradeoffs_analyzer finding of the same name — R-W12:
 *      the id is reused across separate review lineages, so citing it bare
 *      here pointed a reader at the wrong finding when searching the
 *      CURRENT round's ledger)
 *   2. `v = v.trim()`
 *   3. a value that (after trim) starts with the literal `${` is an
 *      unexpanded shell/host placeholder (e.g. a Claude Desktop config that
 *      failed to substitute an env var reference) — normalize it to the
 *      empty string and flag `placeholderUnexpanded`. 🔴 P-48: treating an
 *      unexpanded placeholder as "present but garbage" (old, retracted
 *      reading) is a dead branch given step order — it must fall all the
 *      way through to "both empty", so a user who actually has an
 *      oidc-cache can still reach the OIDC branch instead of being forced
 *      into an unrecoverable legacy config-error exit.
 * @param {string|undefined} raw
 * @returns {{value: string, placeholderUnexpanded: boolean}}
 */
function normalize(raw) {
  let v = raw ?? '';
  v = v.trim();
  if (v.startsWith('${')) {
    return { value: '', placeholderUnexpanded: true };
  }
  return { value: v, placeholderUnexpanded: false };
}

/**
 * Decide OIDC vs legacy auth mode. Fixed decision order (impl-blueprint.md
 * §2.3 — do not reorder):
 *   1-3. normalize both credentials (placeholder handling above)
 *   4. both present -> legacy
 *   5. exactly one present -> error (fail-closed; caller does stderr+exit(1), W105)
 *   6. both empty -> oidcCacheExists ? oidc('oidc-cache')
 *                    : legacyCacheExists ? legacy('legacy-cache')
 *                    : oidc('none')                          # default
 *
 * @param {DecideModeInput} input
 * @param {string} [modeSourceHint] optional source label to use for the
 *   'both present' case (`'argv'` default). Distinguishes CLI argv from a
 *   plugin option or an env var when the caller knows which one supplied
 *   the credentials — purely cosmetic (shows up in `tradeos_auth_status`),
 *   never changes the decision.
 * @returns {DecideModeResult}
 */
export function decideMode({ username, password, oidcCacheExists, legacyCacheExists }, modeSourceHint) {
  const u = normalize(username);
  const p = normalize(password);
  const placeholderUnexpanded = u.placeholderUnexpanded || p.placeholderUnexpanded;

  const uPresent = u.value !== '';
  const pPresent = p.value !== '';

  if (uPresent && pPresent) {
    return {
      mode: 'legacy',
      modeSource: modeSourceHint ?? 'argv',
      placeholderUnexpanded,
    };
  }

  if (uPresent !== pPresent) {
    // 🔴 blueprint §2.3 step 5 specifies only `{error:'...'}` — no committed
    // mode. `mode` is left `undefined` deliberately rather than guessing
    // 'legacy' or 'oidc': the caller (index.js) must check `error` first and
    // fail closed (stderr + exit(1), W105) before ever consulting `mode`.
    return {
      mode: undefined,
      modeSource: undefined,
      error: 'username と password は両方指定するか、両方省略してください（片方だけの指定は不正な設定です）。',
      placeholderUnexpanded,
    };
  }

  // both empty
  if (oidcCacheExists) {
    return { mode: 'oidc', modeSource: 'oidc-cache', placeholderUnexpanded };
  }
  if (legacyCacheExists) {
    return { mode: 'legacy', modeSource: 'legacy-cache', placeholderUnexpanded };
  }
  return { mode: 'oidc', modeSource: 'none', placeholderUnexpanded };
}
