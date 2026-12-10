// TradeOS MCP Proxy — stdio ↔ Streamable HTTP
// Node.js built-ins only. No npm dependencies required.
//
// Usage (server, legacy / 従来方式, manual run): node index.js <USERNAME> <PASSWORD>
// Usage (server, legacy / 従来方式, plugin): `.mcp.json` passes user_config
//   through `env` (TRADEOS_USERNAME / TRADEOS_PASSWORD), not `args` — see
//   the credential-resolution comment below (SAC 指摘②).
// Usage (server, TradeOS ログイン / OIDC): node index.js          ← 資格情報を渡さない
// Usage (interactive setup): node index.js --setup [--legacy]
//
// 🔴 This file is DERIVED from mcpb/tradeos-mcp-client/server/index.js in the
// atras-j-jdk21 repo (docs/proposals/mcp-client-tradeos-oidc-auth-spec.md §5 #7 /
// impl-blueprint.md §1.3 G6). The multiplexer + OIDC wiring logic below is
// intentionally byte-for-byte the SAME shape as the `.mcpb` build — the ONLY
// differences are:
//   (a) credential resolution (TRADEOS_* env > CLAUDE_PLUGIN_OPTION_* > positional
//       argv — same order as plugin v0.2.2 on main — vs. the `.mcpb`'s
//       TRADEOS_* env > argv; SAC 指摘② 2026-09-25), and
//   (b) the `--setup` / `--setup --legacy` interactive CLI entry point, which
//       has no equivalent in `.mcpb` (Claude Desktop has no CLI).
// There is no sync script, so re-derive rather than hand-editing when the
// `.mcpb` index.js changes. The 12 modules imported below (oidc.js through
// handshake.js) ARE byte-identical with the `.mcpb` build — see
// impl-blueprint.md §1.1 "バイト一致対象は 12 本" — and are verified by
// `test/shared-cmp.test.mjs`. Never hand-edit them here; copy over the
// `.mcpb` originals instead.
//
// Phase C (multiplexer): fronts THREE upstreams behind a single stdio server —
// BD (backtest), RT (realtrade read) and, since 0.8.0, RT-RW (realtrade write:
// stop / cancel / close / resume / money / enable / basket transfer / SIM・FWD
// variants — `/mcp/jp-rw`). A single process
// with one `command` line cannot register two MCP servers, so multiplexing
// has to live here. See design spec §5.2 and
// docs/proposals/tradeos-mcpb-rt-multiplexer-spec.md.
//
// Routing (spec §4.3):
//   initialize / notifications/initialized  -> BD only (BD is primary; the
//                                              handshake is cached and replayed
//                                              to RT on first RT use)
//   tools/list                              -> fan out to BD + RT, merge,
//                                              always add the 3 local tools
//   tools/call for a write tool (rt-rw.js)  -> RT-RW (0.8.0; checked BEFORE the
//                                              "rt_" prefix rule — write tools
//                                              share the prefix)
//   tools/call with a name starting "rt_"   -> RT
//   tools/call for a local tool             -> handled here (never forwarded)
//   everything else                         -> BD (fail-safe default)
//
// 🔴 This file is WIRING ONLY (docs/proposals/mcp-client-tradeos-oidc-auth-spec.md
// §5 #1 / #7). It is the ONLY module that:
//   - reads environment variables (D-10 / A-64 / W-A28)
//   - resolves plugin-specific credential sources (argv / CLAUDE_PLUGIN_OPTION_* / env)
//   - assembles the key providers (`createOidcProvider` の 3 パスはここだけ)
//   - substitutes `UPSTREAMS.bd.mcpUrl` / `UPSTREAMS.rt.mcpUrl` (before the derive loop — A-90 / D-15)
//   - dispatches `--setup` / `--setup --legacy`
// Every policy decision lives in the modules it wires together; a 401 verdict,
// for instance, comes from `provider.on401()` and is only *executed* here.
//
// 🔴 The key minted for RT carries scope='rt', which under the single-scope ADR
// is the ONE RT scope covering read + all mutation. 0.8.0 reuses that same key
// for RT-RW (no second key, no second cache file): RT-RW is a *follower* of
// the RT key — it never mints, never deletes, and a 401 from RT-RW never
// touches the RT key (an RT-RW problem must not cost the user RT read).

import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { request as httpReq } from 'node:http';
import { request as httpsReq } from 'node:https';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  chmodSync,
} from 'node:fs';

import { RT_TOOLS_FALLBACK, RT_TOOL_PREFIX } from './rt-tools.js';
import { isRwToolName, filterRwCollisions, rewriteEntitlementDenial, rwToolErrorText } from './rt-rw.js';
import { RT_RW_TOOL_NAMES } from './rt-rw-tools.js';
import {
  BD_TOOLS_FALLBACK,
  BD_INSTRUCTIONS_FALLBACK,
  BD_CAPABILITIES_FALLBACK,
  BD_PROTOCOL_VERSION,
  BD_SNAPSHOT_META,
} from './bd-tools.js';
import { PLUGIN_VERSION } from './version.js';
import { decideMode } from './auth-mode.js';
import { guidance } from './auth-guidance.js';
import { createTokenStore, bumpEpochFile } from './token-store.js';
import { createLegacyProvider, createOidcProvider, clearOidcCache } from './key-providers.js';
import { createOidcClient, KNOWN_OIDC_ERROR_CODES } from './oidc.js';
import { createTradeosApi, KNOWN_API_ERROR_CODES } from './tradeos-api.js';
import { createLoginFlow } from './login-flow.js';
import { createLocalTools } from './local-tools.js';
import { createHandshake, mergeToolLists, bdToolsForFailure } from './handshake.js';

const LOG = '[tradeos-mcp-proxy]';
const VERSION = PLUGIN_VERSION;   // D-12 / D-13: this build's effective version.

// --- Cache layout ----------------------------------------------------------
// 🔴 §5 #1 / W-A97: the three OIDC paths are fixed here and nowhere else
// (this is one of the two places allowed to build providers — the other is
// the `.mcpb` index.js. `--setup` reuses these SAME three paths, never a
// fourth one of its own).

const CACHE_DIR = join(homedir(), '.tradeos');
const OIDC_CACHE_FILE = join(CACHE_DIR, 'oidc-apikey');
const OIDC_KEYMETA_FILE = join(CACHE_DIR, 'oidc-keymeta.json');
const OIDC_GATE_FILE = join(CACHE_DIR, 'oidc-gate.json');
const LEGACY_BD_CACHE_FILE = join(CACHE_DIR, 'apikey');
const LEGACY_RT_CACHE_FILE = join(CACHE_DIR, 'rt-apikey');
// 🔴 0.7.0（新 D-9）: OIDC の RT 鍵は OIDC 専用の別キャッシュ。legacy の
// `rt-apikey` は OIDC では引き続き読まない（混線防止）。
const OIDC_RT_CACHE_FILE = join(CACHE_DIR, 'oidc-rt-apikey');
const OIDC_RT_KEYMETA_FILE = join(CACHE_DIR, 'oidc-rt-keymeta.json');

function fileNonEmpty(path) {
  try {
    return readFileSync(path, 'utf8').trim() !== '';
  } catch {
    return false;
  }
}

// --- Credential resolution: CLAUDE_PLUGIN_OPTION_* env > plain env > argv --
// (Claude Code plugin variant. `.mcp.json` now substitutes `user_config`
// through `env` — TRADEOS_USERNAME / TRADEOS_PASSWORD — NOT through `args`,
// so a value in argv sits in this process's command line and is readable by
// any local user via `ps`; env vars are not (R-9 #? SAC 指摘②). Positional
// argv is kept ONLY as a fallback for manual `node index.js <user> <pass>`
// runs and older `.mcp.json`/manifest configs that still substitute through
// `args`. The `.mcpb` variant mirrors this same env > argv order — see the
// `.mcpb` index.js header for why `legacyCacheExists` is always false there
// but not here.)
//
// `--setup` / `--legacy` are flags, not credential positionals: they are
// stripped before USERNAME/PASSWORD are read off the remaining argv.

const rawArgs = process.argv.slice(2);
const SETUP_MODE = rawArgs.includes('--setup');
const LEGACY_FLAG = rawArgs.includes('--legacy');
// 🔴 W22: an unrecognized `--`-style option (e.g. a typo like `--setu`) must
// fail loud, not fall through to `positional` below and get silently read as
// USERNAME — that used to produce a confusing "login failed" instead of a
// legible "you typo'd the flag". Scoped to `--`-prefixed tokens specifically
// (NOT every `-`-leading token) so it does not re-introduce the W15 bug this
// sits next to: a single-dash credential like `-bob` must still fall through
// to `positional` as a real username, per the W15 comment below.
const UNKNOWN_FLAGS = rawArgs.filter((a) => a.startsWith('--') && a !== '--setup' && a !== '--legacy');
if (UNKNOWN_FLAGS.length > 0) {
  process.stderr.write(`${LOG} 不明なオプション: ${UNKNOWN_FLAGS.join(' ')}（使えるのは --setup / --legacy）\n`);
  process.exit(1);
}
// 🔴 W15: only strip the two KNOWN flags — `--setup` / `--legacy` — rather
// than every token that starts with `-`. The old `!a.startsWith('-')` filter
// silently dropped a `-`-leading username/password (e.g. `-bob`) instead of
// treating it as a positional credential, shifting PASSWORD into the
// USERNAME slot and leaving PASSWORD empty (a `.mcpb` build takes
// `process.argv[2]`/`[3]` directly with no such filtering — see the header
// comment above — so this asymmetry was plugin-only).
const positional = rawArgs.filter((a) => a !== '--setup' && a !== '--legacy');

const USERNAME = process.env.TRADEOS_USERNAME
  || process.env.CLAUDE_PLUGIN_OPTION_TRADEOS_USERNAME
  || positional[0]
  || '';
const PASSWORD = process.env.TRADEOS_PASSWORD
  || process.env.CLAUDE_PLUGIN_OPTION_TRADEOS_PASSWORD
  || positional[1]
  || '';

// --- D-1: auth mode --------------------------------------------------------
// 🔴 Unlike the `.mcpb` build, `legacyCacheExists` here is a REAL measurement
// (A-105 / A-106): this distribution DOES have a `--setup` entry point and a
// "method 1" population (a cached BD key with no credentials configured), so
// the MCP-server-startup mode decision must be able to fall back to it.
//
// 🔴 R-H66 / A-108: this flag is ONLY for the server-startup decision below.
// `runSetup()` computes its OWN, separate `decideMode()` call with BOTH cache
// flags forced to `false` — see runSetup() for why.

const IS_PLUGIN_BUILD = true;
const oidcCacheExists = fileNonEmpty(OIDC_CACHE_FILE);
const legacyKeyPresent = fileNonEmpty(LEGACY_BD_CACHE_FILE);
const legacyCacheExists = IS_PLUGIN_BUILD ? legacyKeyPresent : false;
const canReturnToLegacy = IS_PLUGIN_BUILD && legacyKeyPresent; // P-60

// 🔴 The hint is cosmetic (it only shows up in `tradeos_auth_status`), but it
// has to be honest about WHERE the credentials came from: in the `.mcpb` they
// are argv values substituted from `user_config`, whereas here they may come
// from a plugin option OR a plain env var. `decideMode` treats the hint as
// opaque and cosmetic (auth-mode.js docstring), so a single 'plugin-option'
// label for all three sources is the same simplification the `.mcpb` build
// already makes for its own single source.
const modeDecision = decideMode(
  { username: USERNAME, password: PASSWORD, oidcCacheExists, legacyCacheExists },
  IS_PLUGIN_BUILD ? 'plugin-option' : 'argv',
);

if (modeDecision.error) {
  // 🔴 fail-closed (W105). Never guess a mode when the configuration is
  // half-filled: guessing legacy would fire a doomed key issuance every start.
  process.stderr.write(`${LOG} 設定エラー: ${modeDecision.error}\n`);
  process.exit(1);
}

const MODE = modeDecision.mode;
const MODE_SOURCE = modeDecision.modeSource;
const PLACEHOLDER_UNEXPANDED = !!modeDecision.placeholderUnexpanded;
const IS_OIDC = MODE === 'oidc';
const CREDENTIALS_PRESENT = MODE === 'legacy' && MODE_SOURCE !== 'legacy-cache';

if (PLACEHOLDER_UNEXPANDED) {
  process.stderr.write(`${LOG} WARNING: ${guidance('block.placeholder', 'mcp')}\n`);
}

// --- TLS certificate verification ------------------------------------------
// The legacy bootstrap requests carry the PASSWORD, so an unverified TLS
// connection would let a network MITM present a rogue certificate and steal the
// credentials. Verify server certificates by DEFAULT.
//
// 🔴 D-10 / A-7: the OIDC leg gets its OWN switch. An access_token is stronger
// than an api_key, so `TRADEOS_ALLOW_SELF_SIGNED` must not silently widen it.
const ALLOW_SELF_SIGNED = process.env.TRADEOS_ALLOW_SELF_SIGNED === 'true';
const REJECT_UNAUTHORIZED = !ALLOW_SELF_SIGNED;
if (ALLOW_SELF_SIGNED) {
  process.stderr.write(`${LOG} WARNING: TLS certificate verification is DISABLED `
    + '(TRADEOS_ALLOW_SELF_SIGNED=true). Your password could be intercepted on an untrusted '
    + 'network. Use only against a trusted dev server.\n');
}

const OIDC_ALLOW_SELF_SIGNED = process.env.TRADEOS_OIDC_ALLOW_SELF_SIGNED === 'true';
const OIDC_REJECT_UNAUTHORIZED = !OIDC_ALLOW_SELF_SIGNED;
if (OIDC_ALLOW_SELF_SIGNED) {
  process.stderr.write(`${LOG} WARNING: TLS certificate verification is DISABLED for the TradeOS `
    + 'login leg (TRADEOS_OIDC_ALLOW_SELF_SIGNED=true). トークン・API キーが傍受されうるため、'
    + '信頼できる開発サーバー以外では使わないでください。\n');
}

// --- D-2 / D-10: OIDC endpoints and flow -----------------------------------

const DEFAULT_ISSUER = 'https://auth.tradeos.tokyo/realms/tradeos';
const DEFAULT_API_BASE = 'https://tradeos.tokyo/api/v1';

const OIDC_ISSUER = (process.env.TRADEOS_OIDC_ISSUER || '').trim() || DEFAULT_ISSUER;
if (IS_OIDC && !OIDC_ISSUER.startsWith('https://')) {
  // R-M1: an http issuer would hand the authorization code to the network.
  process.stderr.write(`${LOG} 設定エラー: TRADEOS_OIDC_ISSUER は https でなければなりません。\n`);
  process.exit(1);
}
const TRADEOS_API_BASE = (process.env.TRADEOS_API_BASE || '').trim() || DEFAULT_API_BASE;

// 🔴 D-2 / A-68: the `.mcpb` supplies `browser` through manifest
// server.mcp_config.env. `.mcp.json` DOES have an `env` block now (SAC 指摘②
// added one to carry TRADEOS_USERNAME/TRADEOS_PASSWORD), but it deliberately
// does NOT also set TRADEOS_OIDC_FLOW there — that remains a distribution
// design choice (spec §4.2 D-2), not a technical limitation, so this build
// still falls through to the shared fallback `device` unless an operator
// sets TRADEOS_OIDC_FLOW explicitly.
const FLOW_ENV = (process.env.TRADEOS_OIDC_FLOW || '').trim();
let OIDC_FLOW = 'device';
if (FLOW_ENV === 'browser' || FLOW_ENV === 'device') {
  OIDC_FLOW = FLOW_ENV;
} else if (FLOW_ENV) {
  process.stderr.write(`${LOG} WARNING: TRADEOS_OIDC_FLOW="${FLOW_ENV}" は不正です（browser / device）。device を使います。\n`);
}

// D-13: `tradeos-mcp-client/<version> (auth=oidc-device | oidc-browser | legacy)`
const USER_AGENT = `tradeos-mcp-client/${VERSION} (auth=${IS_OIDC ? `oidc-${OIDC_FLOW}` : 'legacy'})`;

// --- D-10 / D-15: TRADEOS_BD_MCP_URL / TRADEOS_RT_MCP_URL (loopback only, OIDC only)
// 🔴 The point of this env is the ⑥ local e2e: a key minted against a local API
// base must reach a LOCAL atrasbtmcp. Allowing an arbitrary host would let
// whoever controls the environment redirect an api_key. Prefix matching is not
// enough — `127.0.0.1.evil.example` and `127.0.0.1@evil.example` both start
// with the loopback literal (R-W53).

// 🔴 0.7.0（D-15）: BD と RT で同じ検証を共用する（セキュリティ判断を 2 つに
// 複製しない・D-10）。
function validateMcpUrlOverride(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { error: 'URL として解釈できません' };
  }
  if (url.username || url.password) return { error: 'ユーザー情報 (user:pass@) を含む URL は受理できません' };
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    return { error: 'ホストは 127.0.0.1 または localhost に完全一致する必要があります' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: 'http / https 以外のスキームは受理できません' };
  }
  return { url };
}

function readMcpUrlOverride(envName) {
  const raw = (process.env[envName] || '').trim();
  if (!raw) return null;
  if (!IS_OIDC) {
    // W37 / A-88: never let an env change where a legacy api_key is sent.
    process.stderr.write(`${LOG} WARNING: ${envName} は従来方式（ユーザー名/パスワード）では無視されます。\n`);
    return null;
  }
  const verdict = validateMcpUrlOverride(raw);
  if (verdict.error) {
    process.stderr.write(`${LOG} 設定エラー: ${envName} が不正です（${verdict.error}）。\n`);
    process.exit(1);
  }
  return verdict.url;
}

const bdMcpUrlOverride = readMcpUrlOverride('TRADEOS_BD_MCP_URL');
const rtMcpUrlOverride = readMcpUrlOverride('TRADEOS_RT_MCP_URL');
// 0.8.0: the write upstream. Same validation (loopback only, OIDC only).
const rtRwMcpUrlOverride = readMcpUrlOverride('TRADEOS_RT_RW_MCP_URL');

// --- D-15: MCP endpoints ---------------------------------------------------
// OIDC モードの既定は新 MCP。🔴 legacy は旧 URL のまま（従来方式の鍵の送り先を
// 変えない）。上書き env は OIDC のときだけ効く（上の readMcpUrlOverride）。
const LEGACY_BD_MCP_URL = 'https://bd01.atrasweb.com/atras.product.atrasbtmcp/mcp';
const LEGACY_RT_MCP_URL = 'https://rt01.atrasweb.com/atras.product.atrasrtmcp/mcp';
const OIDC_BD_MCP_URL = 'https://bd.tradeos.tokyo/mcp/jp';
const OIDC_RT_MCP_URL = 'https://rt.tradeos.tokyo/mcp/jp';
// 0.8.0: RT の書き込み用 MCP（tradeosjprtrw）。🔴 TradeOS ログイン（OIDC）だけで
// 使う。従来方式の鍵の送り先は旧ホストのまま変えない（D-15）— 旧ホストに書き込み用の
// 入口は無いので、従来方式では書き込みのツールを出さず、呼ばれたら案内を返す。
const RT_RW_MCP_URL = 'https://rt.tradeos.tokyo/mcp/jp-rw';
const RT_RW_ENABLED = IS_OIDC;

// --- Upstreams -------------------------------------------------------------
// Everything that used to be a module-scope singleton (url / apiKey / sessionId
// / in-flight promises) now lives per upstream. Getting this wrong is not a
// cosmetic bug: if the cache helpers kept closing over one shared CACHE_FILE, a
// 401 from RT would delete the *BD* key and take backtesting down with it.

const UPSTREAMS = {
  bd: {
    id: 'bd',
    label: 'BD',
    mcpUrl: IS_OIDC ? OIDC_BD_MCP_URL : LEGACY_BD_MCP_URL,
    keyUrl: 'https://bd01.atrasweb.com/atras.product.atrasbtweb/Services/GenerateProductApiKey',
    keyBody: () => ({ username: USERNAME, password: PASSWORD }),
    cacheFile: LEGACY_BD_CACHE_FILE,
    connectMs: 10_000,
    totalMs: 120_000,   // BD tools can legitimately take minutes-ish; see spec §4.4
  },
  rt: {
    id: 'rt',
    label: 'RT',
    mcpUrl: IS_OIDC ? OIDC_RT_MCP_URL : LEGACY_RT_MCP_URL,
    keyUrl: 'https://rt01.atrasweb.com/atras.product.atrasweb/Services/GenerateRtApiKey',
    // 🔴 label is version-independent on purpose: the release-time allowlist in
    // spec §7.2 stays a single constant instead of forking per client version.
    // Generation gating is done by rotating the `tier` value, not the label.
    keyBody: () => ({ username: USERNAME, password: PASSWORD, tier: 'rt-full', label: 'TradeOS client' }),
    cacheFile: LEGACY_RT_CACHE_FILE,
    connectMs: 10_000,
    totalMs: 30_000,
  },
  // 0.8.0: RT write. 🔴 `followsKeyOf: 'rt'` — no provider of its own; the key
  // is always the RT key (see ensureApiKey / the 401 branch of sendTo).
  // totalMs is long on purpose: a write that is still running server-side must
  // not be reported as a failure the user then retries (basket transfer goes
  // through the server's slow-command lane).
  rtrw: {
    id: 'rtrw',
    label: 'RT-RW',
    mcpUrl: RT_RW_MCP_URL,
    followsKeyOf: 'rt',
    connectMs: 10_000,
    totalMs: 120_000,
  },
};

// 🔴 A-90: substitute BEFORE the derive loop. Rewriting `mcpUrl` afterwards
// would leave `url` / `doRequest` pointing at BD01 while only the stderr banner
// showed the override — a false green.
if (bdMcpUrlOverride) UPSTREAMS.bd.mcpUrl = bdMcpUrlOverride.href;
if (rtMcpUrlOverride) UPSTREAMS.rt.mcpUrl = rtMcpUrlOverride.href;
if (rtRwMcpUrlOverride) UPSTREAMS.rtrw.mcpUrl = rtRwMcpUrlOverride.href;

for (const up of Object.values(UPSTREAMS)) {
  const u = new URL(up.mcpUrl);
  up.url = u;
  up.isHttps = u.protocol === 'https:';
  up.doRequest = up.isHttps ? httpsReq : httpReq;
  up.apiKey = null;
  up.sessionId = null;
  up.reinitPromise = null;
  up.initPromise = null;
  up.initialized = false;
  // 🔴 A-109: `keyIssue` stays on `up` — rtGate reads and writes it.
  up.keyIssue = { failed: false, kind: null };
}

// The client's own handshake. NOT per-upstream: `initialize` is routed to BD
// only, and this cached copy is what gets replayed to RT. Storing it per
// upstream would leave rt.lastInitialize permanently null and make RT init
// impossible.
const SHARED = { lastInitialize: null, lastInitialized: null };

const FAN_OUT_DEADLINE_MS = 8_000;   // tools/list RT leg (warm path; see ensureUpstreamInit eager start)

// 🔴 N-W4: the eager ensureUpstreamInit(bd) that fires right after `done`
// (login-flow.js's fireReadyEffects()) replays BOTH `initialize` AND
// `notifications/initialized` with NO deadlineMs override, so it inherits
// BD's full up.totalMs (120_000) TWICE — a genuinely unreachable BD could
// hold the `tradeos_login` MCP response open for ~240s. This call is
// best-effort (X-H10: its failure is swallowed and just appended as a
// warning to `done`'s message) — it should fail fast and let the ordinary
// pre-await guard on the next real BD tool call retry with the full budget.
const EAGER_INIT_DEADLINE_MS = 10_000;

// --- rtGate: is it OK to (re)mint an RT key, and how do we explain failures --
//
// The server-side issuance endpoint locks a username out after 5 failed
// attempts in 15 minutes. A BT-only user (no RT01 account, or a different RT01
// password) fails EVERY time, so without a cross-process memory we would burn
// one attempt per Claude Code start and lock them out during a single
// troubleshooting session. An in-process flag is not enough for that — hence
// the file.

const BACKOFF_FILE = join(CACHE_DIR, 'rt-keyissue-backoff');
const BACKOFF_MS = 16 * 60 * 1000;   // > the server's 15-minute lockout window

function readBackoffUntil() {
  try {
    const at = Number(readFileSync(BACKOFF_FILE, 'utf8').trim());
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;   // unreadable/missing => no backoff. Never block on bookkeeping.
  }
}

function writeBackoff() {
  try {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(BACKOFF_FILE, String(Date.now()), { mode: 0o600 });
    chmodSync(BACKOFF_FILE, 0o600);
  } catch {
    // Best-effort only.
  }
}

function clearBackoff() {
  try {
    unlinkSync(BACKOFF_FILE);
  } catch {
    // Nothing to clear.
  }
}

const rtGate = {
  // Only authoritative server rejections (401/429/...) are remembered.
  // Transport hiccups must NOT put RT to sleep for 16 minutes.
  shouldAttemptIssue(up) {
    if (up.id !== 'rt') return true;
    // KEY_AUTH  : wrong/absent RT credentials — the server will keep saying no,
    //             and five of those inside 15 minutes locks the account out.
    //             Remembered across processes (see BACKOFF_FILE).
    // KEY_BAD_TIER: this client build is older than the server contract. Also
    //             deterministic, but harmless to the account (the tier check
    //             runs before authentication, so it costs no lockout budget) —
    //             so it is only remembered for this process, and the tools stay
    //             advertised via the static bundle either way.
    if (up.keyIssue.failed) return false;
    return Date.now() - readBackoffUntil() >= BACKOFF_MS;
  },
  noteFailure(up, kind) {
    if (up.id !== 'rt') return;
    // A transport blip must not put RT to sleep — only authoritative refusals
    // are worth remembering. 🔴 0.7.0（§1.5 / レビュー R1 H1）: this is the
    // LEGACY RT's memory only. OIDC RT failures never come through here (they
    // go to rtOidcFailure below) — KEY_AUTH would write the 16-minute backoff
    // file and stall legacy RT issuance too.
    if (kind !== 'KEY_AUTH' && kind !== 'KEY_BAD_TIER') return;
    up.keyIssue = { failed: true, kind };
    if (kind === 'KEY_AUTH') writeBackoff();
  },
  noteSuccess(up) {
    if (up.id !== 'rt') return;
    up.keyIssue = { failed: false, kind: null };
    clearBackoff();
  },
  // What the user sees when an RT tool cannot run. The cause matters: telling
  // someone to buy a plan when the real problem is a stale client (or vice
  // versa) sends them down the wrong path.
  userMessage(kind) {
    switch (kind) {
      case 'KEY_BAD_TIER':
        return 'TradeOS クライアントの更新が必要です。最新版をインストールしてください。';
      case 'MCP_DENIED':
        return 'リアルトレード機能のご利用には対応プランのご契約が必要です。';
      default:
        return 'リアルトレード情報の取得に失敗しました。しばらくしてから再度お試しください。';
    }
  },
};

// --- rtOidcFailure: the OIDC RT's own failure record (§1.5 / D-9) ----------
//
// 🔴 Process memory only, never a file, and never routed through
// rtGate.noteFailure (review R1 H1): `entitlement_inactive` must not be mapped
// to KEY_BAD_TIER / KEY_AUTH. 🔴 W-N1: OIDC RT availability looks only at this
// record (and the OIDC RT key cache — W1), never at the legacy backoff file
// (`readBackoffUntil`).
let rtOidcFailure = null; // { code, at, retryAfterSec? } | null

function noteRtOidcOutcome(outcome) {
  if (!outcome || outcome.status === 'ok') {
    rtOidcFailure = null;
    return;
  }
  rtOidcFailure = { code: outcome.code || 'server_error', at: Date.now() };
  if (typeof outcome.retryAfterSec === 'number') rtOidcFailure.retryAfterSec = outcome.retryAfterSec;
}

function rtOidcMessage() {
  return guidance('aux.rt', 'mcp', rtOidcFailure
    ? { code: rtOidcFailure.code, retryAfterSec: rtOidcFailure.retryAfterSec }
    : {});
}

const rtStatus = {
  get: () => rtOidcFailure,
  clear: () => { rtOidcFailure = null; },
  message: rtOidcMessage,
};

class UpstreamError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

function errKind(err) {
  if (err instanceof UpstreamError) return err.kind;
  // KeyProviderError / TokenStoreError carry `code`.
  if (err && typeof err.code === 'string') return err.code;
  return 'TRANSPORT';
}

// --- Key providers ---------------------------------------------------------
// 🔴 §5 #1 / W-A97: the ONLY place providers are assembled (the `--setup
// --legacy` flow below builds its own one-off legacy providers bound to
// interactively-entered credentials, but through this SAME factory function).

// The legacy issuance transport has to honour TRADEOS_ALLOW_SELF_SIGNED, which
// key-providers.js cannot read (env is ours alone), so we inject it.
function legacyIssueRequest({ url, method, headers, body, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const doRequest = isHttps ? httpsReq : httpReq;
    const req = doRequest(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: { ...headers, 'User-Agent': USER_AGENT },
        rejectUnauthorized: REJECT_UNAUTHORIZED,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: raw }));
        res.on('error', (e) => reject(e));
      },
    );
    req.setTimeout(timeoutMs);
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', (err) => reject(err));
    if (body != null) req.write(body);
    req.end();
  });
}

const bdLegacyProvider = createLegacyProvider({
  id: 'bd',
  up: UPSTREAMS.bd,
  keyUrl: UPSTREAMS.bd.keyUrl,
  keyBody: UPSTREAMS.bd.keyBody,
  credentialsPresent: CREDENTIALS_PRESENT,
  cacheFile: LEGACY_BD_CACHE_FILE,
  rtGate,
  request: legacyIssueRequest,
});

const bdOidcProvider = createOidcProvider({
  id: 'bd',
  up: UPSTREAMS.bd,
  cacheFile: OIDC_CACHE_FILE,
  keymetaFile: OIDC_KEYMETA_FILE,
  gateFile: OIDC_GATE_FILE,
});

const rtLegacyProvider = createLegacyProvider({
  id: 'rt',
  up: UPSTREAMS.rt,
  keyUrl: UPSTREAMS.rt.keyUrl,
  keyBody: UPSTREAMS.rt.keyBody,
  credentialsPresent: CREDENTIALS_PRESENT,
  cacheFile: LEGACY_RT_CACHE_FILE,
  rtGate,
  request: legacyIssueRequest,
});

// 🔴 0.7.0（W1）: OIDC では RT も OIDC provider（RT 用のキャッシュ）。
// `gateFile` は BT と同じファイルを渡す — identity gate はアカウント単位で
// あり、RT provider から書かれることは無い（login-flow の検出器は BT の
// provider だけを使う）。
const rtOidcProvider = createOidcProvider({
  id: 'rt',
  up: UPSTREAMS.rt,
  cacheFile: OIDC_RT_CACHE_FILE,
  keymetaFile: OIDC_RT_KEYMETA_FILE,
  gateFile: OIDC_GATE_FILE,
});

const providers = {
  bd: IS_OIDC ? bdOidcProvider : bdLegacyProvider,
  rt: IS_OIDC ? rtOidcProvider : rtLegacyProvider,
};
const providerKind = { bd: IS_OIDC ? 'oidc' : 'legacy', rt: IS_OIDC ? 'oidc' : 'legacy' };

// --- OIDC login machinery --------------------------------------------------
//
// 🔴 `oidcClient` / `tradeosApiClient` are named (rather than inlined into the
// `createLoginFlow(...)` call, as the `.mcpb` build does) so that `runSetup()`
// below can build a SECOND, `--setup`-specific `loginFlow` that shares the
// same IdP/API clients but a different `mode` — see runSetup() for why a
// second instance is required (R-H66 / A-108: the server-startup `mode` may
// be 'legacy' via `legacy-cache` while `--setup`'s default must still reach
// OIDC).

const oidcClient = createOidcClient({
  issuer: OIDC_ISSUER,
  rejectUnauthorized: OIDC_REJECT_UNAUTHORIZED,
  userAgent: USER_AGENT,
});

const tradeosApiClient = createTradeosApi({
  apiBase: TRADEOS_API_BASE,
  rejectUnauthorized: OIDC_REJECT_UNAUTHORIZED,
  userAgent: USER_AGENT,
  connectMs: 10_000,
  totalMs: 30_000,
});

const tokenStore = createTokenStore({ dir: CACHE_DIR });

const loginFlow = createLoginFlow({
  oidc: oidcClient,
  tradeosApi: tradeosApiClient,
  tokenStore,
  keyProvider: providers.bd,
  guidance,
  dir: CACHE_DIR,
  flow: OIDC_FLOW,
  mode: MODE,
  modeSource: MODE_SOURCE,
  legacyKeyPresent,
  canReturnToLegacy,
  hostname: hostname(),
  // 🔴 A-H1 (impl Phase B Round 1, mirrored from the .mcpb build): without
  // these, login-flow.js's fireReadyEffects() is a no-op — the eager BD
  // ensureUpstreamInit() never fires and the two `list_changed` notifications
  // never reach the client after a real login. Both are function
  // DECLARATIONS below (hoisted), so referencing them here is safe.
  emit,
  // 🔴 N-W4: short, injectable deadline — see EAGER_INIT_DEADLINE_MS above.
  // Every OTHER caller of ensureUpstreamInit(UPSTREAMS.bd) in this file
  // (the real pre-await guards on actual tool calls) intentionally keeps the
  // full up.totalMs budget; only this eager, best-effort warm-up shortens it.
  ensureUpstreamInit: () => ensureUpstreamInit(UPSTREAMS.bd, { deadlineMs: EAGER_INIT_DEADLINE_MS }),
  // 🔴 0.7.0（新 D-9 / W5）: OIDC のときだけ RT 段を有効にする。
  rtKeyProvider: IS_OIDC ? providers.rt : undefined,
  rtKeymetaFile: OIDC_RT_KEYMETA_FILE,
  onRtOutcome: noteRtOidcOutcome,
});

const envInfo = {
  mode: MODE,
  modeSource: MODE_SOURCE,
  placeholderUnexpanded: PLACEHOLDER_UNEXPANDED,
  bdMcpUrlOverride: bdMcpUrlOverride
    ? {
      host: bdMcpUrlOverride.hostname,
      port: bdMcpUrlOverride.port,
      protocol: bdMcpUrlOverride.protocol,
    }
    : null,
  rtMcpUrlOverride: rtMcpUrlOverride
    ? {
      host: rtMcpUrlOverride.hostname,
      port: rtMcpUrlOverride.port,
      protocol: rtMcpUrlOverride.protocol,
    }
    : null,
  rtRwMcpUrlOverride: rtRwMcpUrlOverride
    ? {
      host: rtRwMcpUrlOverride.hostname,
      port: rtRwMcpUrlOverride.port,
      protocol: rtRwMcpUrlOverride.protocol,
    }
    : null,
};

// --- Key access ------------------------------------------------------------

async function ensureApiKey(up) {
  if (up.followsKeyOf) return ensureFollowerKey(up);
  if (up.apiKey) return up.apiKey;
  const provider = providers[up.id];
  const hadKey = provider.readCached();
  if (!hadKey && providerKind[up.id] === 'legacy') {
    process.stderr.write(`${LOG} No cached ${up.label} API key — requesting one from server...\n`);
  }
  try {
    const key = await provider.issue();
    if (providerKind[up.id] === 'legacy') {
      process.stderr.write(`${LOG} ${up.label} API key issued and cached locally (${up.cacheFile}).\n`);
    }
    return key;
  } catch (err) {
    const kind = errKind(err);
    if (kind !== 'AUTH_REQUIRED') {
      process.stderr.write(`${LOG} ${up.label} key issuance failed [${kind}]: ${err.message}\n`);
    }
    throw new UpstreamError(kind, err.message);
  }
}

// 0.8.0: RT-RW follows the RT key. The leader's key is re-read on every call
// (in-memory first, then its cache file) so a logout / an RT 401 that removed
// the RT key also stops RT-RW immediately, and a rotated RT key is picked up
// (with a fresh RT-RW session — the old one was opened under the old key).
async function ensureFollowerKey(up) {
  const leader = UPSTREAMS[up.followsKeyOf];
  let key = leader.apiKey || providers[leader.id].readCached();
  if (!key) {
    up.apiKey = null;
    up.sessionId = null;
    up.initialized = false;
    // legacy: mints the RT key (rtGate applies). OIDC: throws AUTH_REQUIRED.
    key = await ensureApiKey(leader);
  }
  if (key !== up.apiKey) {
    if (up.apiKey) {
      up.sessionId = null;
      up.initialized = false;
    }
    up.apiKey = key;
  }
  return key;
}

// --- Session recovery ------------------------------------------------------

function rememberHandshake(msg) {
  if (msg && msg.method === 'initialize') SHARED.lastInitialize = msg;
  else if (msg && msg.method === 'notifications/initialized') SHARED.lastInitialized = msg;
}

// A-9 / D-4: `tradeos_auth_status` shows the LIVE BD `serverInfo.version` next
// to `bd-tools.js`'s capture date, so a stale static bundle is visible instead
// of merely suspected. The only place that number ever appears on the wire is
// an `initialize` reply, so it is harvested wherever one is observed.
function rememberServerInfo(up, messages) {
  for (const m of messages || []) {
    const info = m && m.result && m.result.serverInfo;
    if (info && typeof info === 'object') {
      up.serverInfo = info;
      return;
    }
  }
}

function reinitSession(up) {
  if (up.reinitPromise) return up.reinitPromise;
  up.reinitPromise = (async () => {
    up.sessionId = null;
    if (!SHARED.lastInitialize) throw new Error('cannot re-initialize: no cached initialize request');
    await sendTo(up, SHARED.lastInitialize, { sessionRetry: true, internal: true });
    if (SHARED.lastInitialized) await sendTo(up, SHARED.lastInitialized, { sessionRetry: true, internal: true });
  })().finally(() => { up.reinitPromise = null; });
  return up.reinitPromise;
}

// Bring an upstream to a usable state: mint a key if needed, then replay the
// client's handshake so the server hands us a session. Single-flight because
// Claude routinely fires several calls in one turn, and two concurrent
// `initialize` calls would leave us holding a session that never got its
// `notifications/initialized`.
//
// 🔴 D-14: this used to be RT-only (`ensureRtInit`). BD needs it too now, since
// in OIDC mode the BD session is established AFTER login rather than during the
// client's own handshake.
function ensureUpstreamInit(up, { deadlineMs } = {}) {
  if (up.initialized) return Promise.resolve();
  if (up.initPromise) return up.initPromise;
  // 🔴 N-W4: deadlineMs (when given) overrides up.totalMs for BOTH replayed
  // messages — see EAGER_INIT_DEADLINE_MS above. Single-flight means a
  // second concurrent caller with a DIFFERENT deadlineMs just awaits this
  // in-flight promise and gets the first caller's deadline; that is the same
  // trade-off `sendTo`'s existing single-flight guards already make.
  const sendOpts = { sessionRetry: true, internal: true, ...(deadlineMs != null ? { deadlineMs } : {}) };
  up.initPromise = (async () => {
    await ensureApiKey(up);
    if (!SHARED.lastInitialize) throw new UpstreamError('TRANSPORT', 'no cached initialize to replay');
    const initRes = await sendTo(up, SHARED.lastInitialize, sendOpts);
    // 🔴 X-H11: sendTo() RESOLVES (never rejects) even when the upstream
    // refused the replayed `initialize` — a grace-window 401 (X-H10's
    // provider.on401() 'keep' verdict) or any other >=400 both come back as
    // `{status, messages: [], failure}` here, not as a thrown error. Marking
    // `up.initialized = true` on that shape would make the very next
    // non-handshake request skip this function's own `if (up.initialized)
    // return` guard and go straight to `sendTo` with no real session —
    // exactly the "looks logged in, isn't" state fireReadyEffects()
    // (login-flow.js) exists to catch. Only a genuine JSON-RPC `result` for
    // the replayed request id counts as a successful init.
    const initReply = initRes.messages
      && initRes.messages.find((m) => m && m.id === SHARED.lastInitialize.id && m.result);
    if (initRes.failure || !initReply) {
      throw new UpstreamError(
        initRes.failure?.kind || 'TRANSPORT',
        initRes.failure?.detail || `initialize replay to ${up.label} returned no result`,
      );
    }
    rememberServerInfo(up, initRes.messages);
    if (SHARED.lastInitialized) await sendTo(up, SHARED.lastInitialized, sendOpts);
    up.initialized = true;
  })().finally(() => { up.initPromise = null; });
  return up.initPromise;
}

// 🔴 0.7.0（W1）: legacy = 従来どおり常に true。OIDC = RT 鍵のキャッシュ
// （`oidc-rt-apikey`）が空でないこと。鍵が無い間は RT ツールを静的な一覧で
// 見せ、呼ぶと rtOidcFailure の理由（無ければ再ログインの案内）を返す。
function rtUsable() {
  if (!IS_OIDC) return true;
  return !!providers.rt.readCached();
}

// 🔴 N-W5: X-H8 stopped forwarding the BD/RT upstream's response body at all
// (status + byte count only) — a strict superset fix, but it also hid the
// short, genuinely useful `code` a well-behaved upstream error carries (BD/RT
// speak the same OIDC / TradeOS-API vocabulary this client already treats as
// safe to echo verbatim — see oidc.js's KNOWN_OIDC_ERROR_CODES and
// tradeos-api.js's KNOWN_API_ERROR_CODES, X-H9). Recover that diagnosability
// WITHOUT reopening X-H8: parse the body as JSON and surface `code` in
// `detail` only when it is one of those already-vetted values. The body
// itself, `message`/`error_description`, and any code NOT in this list never
// reach `detail` — this only ever narrows what X-H8 already hides, never
// widens it.
// 🔴 W-N8: this used to be 19 codes hand-copied from oidc.js's
// KNOWN_OIDC_ERROR_CODES (10) and tradeos-api.js's KNOWN_API_ERROR_CODES (9)
// — a 3rd place that had to be kept in sync by hand whenever either source
// set changed. Both are now exported and unioned here instead, so this file
// can never drift from the sets it is echoing.
const KNOWN_UPSTREAM_ERROR_CODES = new Set([
  ...KNOWN_OIDC_ERROR_CODES,
  ...KNOWN_API_ERROR_CODES,
]);

function extractKnownUpstreamErrorCode(raw) {
  if (!raw) return null;
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object') return null;
  const candidate =
    (typeof json.code === 'string' && json.code)
    || (json.error && typeof json.error === 'object' && typeof json.error.code === 'string' && json.error.code)
    || (typeof json.error === 'string' && json.error) // OIDC-shaped {"error":"..."}
    || null;
  return candidate && KNOWN_UPSTREAM_ERROR_CODES.has(candidate) ? candidate : null;
}

// --- Transport -------------------------------------------------------------
//
// Returns what came back rather than writing to stdout, because tools/list has
// to merge two responses into one. `status` alone is not enough to explain a
// failure: a 403 from the MCP endpoint (entitlement) and a 403 from the key
// endpoint (stale client) need opposite advice, so the classification travels
// alongside as `failure.kind`.

function sendTo(up, msg, opts = {}) {
  const { isRetry = false, sessionRetry = false, internal = false } = opts;

  return (async () => {
    // Wait out an in-flight re-init so this request uses the fresh session id.
    // The re-init's own replays pass internal/sessionRetry and must not wait on
    // themselves — that would be a deadlock, not a delay.
    if (!internal && !sessionRetry) {
      if (up.reinitPromise) await up.reinitPromise.catch(() => {});
      if (up.initPromise) await up.initPromise.catch(() => {});
    }

    let key;
    try {
      key = await ensureApiKey(up);
    } catch (err) {
      return { status: 0, messages: [], failure: { kind: errKind(err), detail: err.message } };
    }

    const body = JSON.stringify(msg);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: `Bearer ${key}`,
      Accept: 'application/json, text/event-stream',
      'User-Agent': USER_AGENT,   // D-13
    };
    if (up.sessionId) headers['Mcp-Session-Id'] = up.sessionId;

    let abortRequest = () => {};
    const attempt = new Promise((resolve) => {
      const opt = {
        hostname: up.url.hostname,
        port: up.url.port || (up.isHttps ? 443 : 80),
        path: up.url.pathname,
        method: 'POST',
        headers,
        rejectUnauthorized: REJECT_UNAUTHORIZED,
      };

      const req = up.doRequest(opt, (res) => {
        if (res.headers['mcp-session-id']) up.sessionId = res.headers['mcp-session-id'];

        // A 401 means the key we sent was rotated or revoked.
        //
        // 🔴 A-101 / A-104 / P-43: the POLICY lives in `provider.on401()`; this
        // block only executes the verdict.
        // 🔴 A-100: the comparison input is `key` — the value this very request
        // put in the Authorization header — NOT `up.apiKey`. `rl.on('line')` is
        // not awaited, so two requests can be in flight; comparing against
        // `up.apiKey` would let a late 401 from the OLD key delete the NEW
        // key file that a concurrent response just installed.
        // 🔴 0.8.0: a 401 from RT-RW is RT-RW's own failure. It never deletes
        // or resets the shared RT key (that would take RT read down with it);
        // it only drops RT-RW's session so the next call starts over.
        if (res.statusCode === 401 && up.followsKeyOf) {
          res.resume();
          up.apiKey = null;
          up.sessionId = null;
          up.initialized = false;
          resolve({ status: 401, messages: [], failure: { kind: 'RW_UNAUTHORIZED', detail: `${up.label} HTTP 401` } });
          return;
        }

        if (res.statusCode === 401) {
          const provider = providers[up.id];
          const verdict = provider.on401({ sentKey: key });

          if (verdict === 'retry' && !isRetry) {
            res.resume();
            process.stderr.write(`${LOG} Got 401 from ${up.label} — re-authenticating...\n`);
            if (providerKind[up.id] === 'legacy') {
              // Legacy keeps its current behaviour: drop the cached key and let
              // ensureApiKey mint a new one. 🔴 A-37: sessionId / initialized
              // are NOT cleared — legacy re-mints inside the same session.
              provider.clear();
              up.apiKey = null;
              if (!rtGate.shouldAttemptIssue(up)) {
                resolve({ status: 401, messages: [], failure: { kind: up.keyIssue.kind || 'KEY_AUTH', detail: 'reissue suppressed' } });
                return;
              }
            }
            // OIDC 'retry': the provider already applied the newer on-disk key.
            // 🔴 W88: sessionId is deliberately preserved — the SDK rejects a
            // non-initialize POST without `Mcp-Session-Id`.
            sendTo(up, msg, { ...opts, isRetry: true }).then(resolve);
            return;
          }

          if (verdict === 'clear') {
            res.resume();
            // CAS: only clear if the key this request sent is still the applied
            // one. If a concurrent response already installed a newer key, do
            // nothing at all.
            if (up.apiKey === key) {
              const cleared = provider.clear({ expect: key });
              if (cleared && cleared.ok === false && cleared.blanked === false) {
                process.stderr.write(`${LOG} WARNING: ${up.label} の鍵ファイルを削除できませんでした。\n`);
              }
              provider.resetKey();   // apiKey=null / initialized=false / sessionId=null (A-29)
              // 🔴 0.7.0（W1）: OIDC の RT の 401 は BT の OIDC と同じ方針 — その場で
              // 再発行しない（access_token が無い）。rtOidcFailure に記録して
              // 再ログインを案内する（rtGate.noteFailure は通さない）。
              // 🔴 0.7.0 残差 W4: 記録はこの鍵を実際に外したときだけ。CAS が何も
              // しなかった（新しい鍵が既に適用されている）401 は記録しない
              // — 使える新しい鍵があるのに「鍵が無効になりました」と案内しないため。
              if (up.id === 'rt' && providerKind.rt === 'oidc') noteRtOidcOutcome({ status: 'failed', code: 'unauthorized' });
            }
            resolve({ status: 401, messages: [], failure: { kind: 'AUTH_REQUIRED', detail: 'login required' } });
            return;
          }

          if (verdict === 'keep') {
            res.resume();
            if (providerKind[up.id] === 'legacy') {
              // legacy-cache (D-1 (ii) / R-W91): never delete the only key
              // material we have — just stop and explain.
              // 🔴 W-N2: `reason` lets the generic AUTH_REQUIRED text below
              // pick auth-guidance.js's `block.keep401` (which correctly says
              // "no credentials configured") instead of the generic case.1
              // "run tradeos_login" text, which was backwards advice here —
              // this account has no OIDC login to retry either.
              provider.resetKey();
              resolve({ status: 401, messages: [], failure: { kind: 'AUTH_REQUIRED', detail: 'login required', reason: 'legacy_keep401' } });
              return;
            }
            // 🔴 X-H10: OIDC grace-window 'keep' — provider.on401() has already
            // confirmed the key we sent IS the on-disk key and it was issued
            // within the last 60s. Do NOT resetKey()/clear anything: the key
            // is fine, this 401 is most likely the eager post-login init
            // racing the server's own cache/tx catch-up. Leaving state alone
            // lets the next tool call (or fireReadyEffects' own best-effort
            // catch) retry with the SAME still-valid key instead of forcing a
            // re-login for a key that was never actually revoked.
            resolve({ status: 401, messages: [], failure: { kind: 'AUTH_REQUIRED', detail: 'login required', reason: 'oidc_grace_401' } });
            return;
          }
          // verdict 'retry' on an already-retried request: fall through to the
          // generic 4xx handling below (unchanged legacy behaviour).
        }

        // A 404 on a request that carried a session id means the upstream
        // session expired. Re-initialize once and replay.
        if (res.statusCode === 404 && up.sessionId && !sessionRetry) {
          res.resume();
          process.stderr.write(`${LOG} Got 404 from ${up.label} (session expired) — re-initializing...\n`);
          reinitSession(up)
            .then(() => sendTo(up, msg, { ...opts, sessionRetry: true }))
            .then(resolve)
            .catch((e) => resolve({ status: 404, messages: [], failure: { kind: 'TRANSPORT', detail: e.message } }));
          return;
        }

        const status = res.statusCode;
        const ct = res.headers['content-type'] || '';
        const messages = [];

        // Anything that is not a 2xx is a refusal, and its body is NOT
        // JSON-RPC — forwarding it verbatim would hand the client a message
        // with no `id`, leaving the original request waiting forever.
        if (status >= 400) {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            const kind = status === 403 ? 'MCP_DENIED' : 'TRANSPORT';
            // 🔴 X-H8 (impl Phase B Round 1, mirrored from the .mcpb build):
            // `detail` fans out into the JSON-RPC error message sent to the
            // client AND into stderr (fallbackToolsFor / emitToolError). The
            // old build copied the upstream response body verbatim (the
            // first 200 characters) into it — an upstream error page (stack
            // trace, internal path, a proxy's auth header echo, ...) would
            // ride along into both. Carry only shape (status + byte count),
            // never body content.
            let detail = `HTTP ${status}, ${raw.length} bytes`;
            // 🔴 N-W5: append a known-safe `code` if present — see
            // extractKnownUpstreamErrorCode() above.
            const knownCode = extractKnownUpstreamErrorCode(raw);
            if (knownCode) detail += `, code=${knownCode}`;
            resolve({ status, messages, failure: { kind, detail } });
          });
          res.on('error', () => resolve({ status, messages, failure: { kind: 'TRANSPORT', detail: 'response error' } }));
          return;
        }

        if (status === 202 || status === 204) {
          res.resume();
          resolve({ status, messages });
          return;
        }

        if (ct.includes('text/event-stream')) {
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString();
            let nl;
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl).replace(/\r$/, '');
              buf = buf.slice(nl + 1);
              if (line.startsWith('data: ')) {
                const d = line.slice(6).trim();
                if (d && d !== '[DONE]') {
                  try { messages.push(JSON.parse(d)); } catch { /* ignore malformed SSE data */ }
                }
              }
            }
          });
          // Hand back whatever arrived before the stream broke; discarding it
          // would strand the client on a request that had already been answered.
          res.on('end', () => resolve({ status, messages }));
          res.on('error', (e) => resolve({ status, messages, error: e.message }));
        } else {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            if (raw.trim()) {
              try {
                messages.push(JSON.parse(raw));
              } catch {
                // 🔴 R-W23: never echo a response body that might carry a token
                // or a key. The old build printed the first 200 characters of the raw body here.
                process.stderr.write(`${LOG} Non-JSON response from ${up.label} (${status}), ${raw.length} bytes\n`);
              }
            }
            resolve({ status, messages });
          });
          res.on('error', (e) => resolve({ status, messages, error: e.message }));
        }
      });

      abortRequest = () => req.destroy(new Error('deadline exceeded'));

      // `setTimeout` here is a socket IDLE timer, so it has to be cleared the
      // moment the connection is up. Leaving it armed would cut off a healthy
      // but slow response — and this server sends nothing at all until the tool
      // finishes, so "idle" and "still working" look identical on the wire.
      req.setTimeout(up.connectMs);
      req.on('timeout', () => req.destroy(new Error(`${up.label} connect timeout`)));
      req.on('socket', (sock) => {
        const clear = () => req.setTimeout(0);
        if (sock.connecting) sock.once(up.isHttps ? 'secureConnect' : 'connect', clear);
        else clear();
      });

      req.on('error', (err) => {
        resolve({ status: 0, messages: [], failure: { kind: 'TRANSPORT', detail: err.message } });
      });

      req.write(body);
      req.end();
    });

    // Promise.race does not cancel the loser, so the socket is torn down
    // explicitly — otherwise a stalled upstream would hold it until the OS
    // gives up.
    let timer;
    // 🔴 W-N10 / W-R2: the message must name the deadline that was ACTUALLY
    // armed. `opts.deadlineMs` (e.g. EAGER_INIT_DEADLINE_MS's 10s) overrides
    // `up.totalMs` for this one call — reporting `up.totalMs` unconditionally
    // here was misleading for every caller that passes a shorter override.
    const appliedDeadlineMs = opts.deadlineMs || up.totalMs;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        abortRequest();
        resolve({ status: 0, messages: [], failure: { kind: 'TRANSPORT', detail: `${up.label} deadline ${appliedDeadlineMs}ms exceeded` } });
      }, appliedDeadlineMs);
    });

    try {
      return await Promise.race([attempt, deadline]);
    } finally {
      clearTimeout(timer);
    }
  })();
}

// --- stdout ----------------------------------------------------------------

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function emitAll(messages) {
  for (const m of messages) emit(m);
}

// --- Local tools + NEEDS_LOGIN handshake (D-4 / D-14) ----------------------

const localTools = createLocalTools({
  loginFlow,
  tokenStore,
  keyProvider: providers.bd,
  guidance,
  envInfo,
  upstreams: UPSTREAMS,
  bdSnapshotMeta: BD_SNAPSHOT_META,
  // 🔴 keymeta is owned by login-flow.js; logout ⑮ borrows its writer instead
  // of growing a 14th function on the provider面.
  markClearFailed: loginFlow.markClearFailed,
  // 🔴 0.7.0（新 D-9 ① / N2）: logout は RT の鍵ファイルも消して両 upstream を
  // resetKey する（RT の keymeta は残す）。auth_status は BT / RT を分けて出す。
  rtKeyProvider: IS_OIDC ? providers.rt : null,
  rtStatus,
});

const handshake = createHandshake({
  emit,
  keyProvider: providers.bd,
  providers,
  upstreams: UPSTREAMS,
  shared: SHARED,
  version: VERSION,
  tokenStore,
  envInfo,
  localTools,
  guidance, // A-W1 (mirrored from .mcpb): authRequiredResult() renders case.1 through the single source
  bdTools: {
    BD_TOOLS_FALLBACK,
    BD_INSTRUCTIONS_FALLBACK,
    BD_CAPABILITIES_FALLBACK,
    BD_PROTOCOL_VERSION,
    BD_SNAPSHOT_META,
  },
});

// --- Handlers --------------------------------------------------------------

// tools/list has to look like ONE server to the client, so all legs are asked
// and their tool arrays merged.
//
// The asymmetry between the legs is deliberate: BD is the primary product, so
// an RT problem must never cost the user their backtesting tools. But "drop RT
// on any failure" is too blunt — if RT refuses us with a 403 we still advertise
// the tools (from the static bundle) so that calling one produces an
// explanation instead of the feature silently not existing.
//
// 🔴 D-14 / A-4 / A-32: the 3 local tools are composed regardless of what the
// BD leg did, and a failing BD leg no longer turns the whole response into an
// error — being logged out must not cost the user the very tool that logs in.
async function handleToolsList(msg) {
  const bd = UPSTREAMS.bd;

  // pre-await (D-14): make sure a keyed-but-not-yet-initialized BD has a
  // session before we ask it for tools.
  try {
    await ensureUpstreamInit(bd);
  } catch {
    // classified below through sendTo's own failure shape
  }

  const bdRes = await sendTo(bd, msg);
  const bdReply = bdRes.messages.find((m) => m && m.id === msg.id && m.result);
  let bdTools;
  let bdResultBase = {};
  if (bdReply) {
    bdResultBase = bdReply.result;
    bdTools = bdReply.result.tools || [];
  } else {
    const kind = bdRes.failure?.kind;
    bdTools = bdToolsForFailure(kind, BD_TOOLS_FALLBACK);
    process.stderr.write(`${LOG} BD tools/list unavailable [${kind || 'TRANSPORT'}] — `
      + `${bdTools.length ? 'advertising the static bundle' : 'continuing without BD tools'}\n`);
  }

  // RT read and RT-RW are asked concurrently: each has its own deadline and
  // its own failure handling, and neither can hold the other up.
  const [rtTools, rwToolsRaw] = await Promise.all([rtToolsLeg(msg), rwToolsLeg(msg)]);

  // 🔴 0.8.0: a write tool whose name collides with any other leg's tool is
  // dropped (never shadows BD / RT read / local) and reported.
  // The static BD bundle is included so an empty live BD list can not let a
  // BD-named write tool through.
  const otherLists = [rtTools, bdTools, BD_TOOLS_FALLBACK, localTools.LOCAL_TOOLS];
  const { kept: keptRaw, collisions } = filterRwCollisions(rwToolsRaw, otherLists);
  // W6b: also judge every name the write side is ROUTED by (learned + static),
  // so a read-side name added later is blocked even when this round's write
  // list failed.
  const routed = [...rwLearnedNames, ...RT_RW_TOOL_NAMES].map((name) => ({ name }));
  const { collisions: routedCollisions } = filterRwCollisions(routed, otherLists);
  for (const n of [...collisions, ...routedCollisions]) { rwBlockedNames.add(n); rwLearnedNames.delete(n); }
  const allCollisions = [...new Set([...collisions, ...routedCollisions])];
  if (allCollisions.length) {
    process.stderr.write(`${LOG} RT-RW tool name collision — dropped: ${allCollisions.join(', ')}\n`);
  }
  // W6a: a name blocked in an earlier round is not listed from the write side.
  const rwTools = keptRaw.filter((t) => !rwBlockedNames.has(t.name));
  for (const t of rwTools) rwLearnedNames.add(t.name);

  // Order matters: later lists win on a duplicate name, so BD beats RT (the
  // pre-existing rule) and the local tools beat both (A-24).
  const merged = mergeToolLists([rwTools, rtTools, bdTools, localTools.LOCAL_TOOLS]);
  emit({ jsonrpc: '2.0', id: msg.id, result: { ...bdResultBase, tools: merged } });
}

async function rtToolsLeg(msg) {
  if (!rtUsable()) return fallbackToolsFor('RT_OIDC_NO_KEY', 'TradeOS login: no RT key yet');
  try {
    const rt = UPSTREAMS.rt;
    await ensureUpstreamInit(rt);
    const rtRes = await sendTo(rt, msg, { deadlineMs: FAN_OUT_DEADLINE_MS });
    const rtReply = rtRes.messages.find((m) => m && m.id === msg.id && m.result);
    if (rtReply) return rtReply.result.tools || [];
    return fallbackToolsFor(rtFallbackKind(rtRes.failure?.kind), rtRes.failure?.detail);
  } catch (err) {
    return fallbackToolsFor(rtFallbackKind(errKind(err)), err.message);
  }
}

// 0.8.0: names RT-RW has advertised in this process (routing for tools the
// server adds after this client was built).
const rwLearnedNames = new Set();
// Names that collided with another leg: never routed to RT-RW (sticky).
const rwBlockedNames = new Set(localTools.LOCAL_TOOL_NAMES);

// 🔴 0.8.0: the write leg advertises ONLY what RT-RW itself returned. On any
// failure (403 outside the allowlist / 401 / unreachable / no RT key) the
// write tools are simply absent — there is no static fallback, so a user who
// cannot write is not shown 15 tools that would all fail.
async function rwToolsLeg(msg) {
  if (!RT_RW_ENABLED || !rtUsable()) return [];
  const rw = UPSTREAMS.rtrw;
  try {
    await ensureFollowerKey(rw);
    await ensureUpstreamInit(rw, { deadlineMs: FAN_OUT_DEADLINE_MS });
    const res = await sendTo(rw, msg, { deadlineMs: FAN_OUT_DEADLINE_MS });
    const reply = res.messages.find((m) => m && m.id === msg.id && m.result);
    if (reply) return reply.result.tools || [];
    process.stderr.write(`${LOG} RT-RW unavailable [${res.failure?.kind || 'TRANSPORT'}]: ${res.failure?.detail || ''} — write tools omitted\n`);
  } catch (err) {
    process.stderr.write(`${LOG} RT-RW unavailable [${errKind(err)}]: ${err.message} — write tools omitted\n`);
  }
  return [];
}

// 🔴 0.7.0（W1）: in OIDC mode an AUTH_REQUIRED from the RT leg (the key was
// just cleared by a 401, or never applied) is the same "no RT key yet"
// situation as rtUsable() === false — keep the tools visible.
function rtFallbackKind(kind) {
  return IS_OIDC && kind === 'AUTH_REQUIRED' ? 'RT_OIDC_NO_KEY' : kind;
}

function fallbackToolsFor(kind, detail) {
  // 🔴 0.7.0（W1）: the allowlist's former OIDC-mode kind is replaced by
  // RT_OIDC_NO_KEY (OIDC, RT key not obtained yet) — the RT tools stay
  // visible so that calling one explains why (rtOidcFailure).
  if (kind === 'MCP_DENIED' || kind === 'KEY_BAD_TIER' || kind === 'RT_OIDC_NO_KEY') {
    // Keep the tools visible so the user can find out why they don't work.
    process.stderr.write(`${LOG} RT refused us [${kind}]: ${detail || ''} — advertising RT tools from the static bundle\n`);
    return RT_TOOLS_FALLBACK;
  }
  process.stderr.write(`${LOG} RT unavailable [${kind}]: ${detail || ''} — continuing with BD tools only\n`);
  return [];
}

// Every rt_* call must produce exactly one response. The client has no timeout
// of its own here; an unanswered id is a conversation that never resumes.
async function handleRtToolCall(msg) {
  if (!rtUsable()) {
    emitToolError(msg, 'RT_OIDC_NO_KEY', 'TradeOS login: no RT key yet');
    return;
  }
  const rt = UPSTREAMS.rt;
  try {
    await ensureUpstreamInit(rt);
    const res = await sendTo(rt, msg);
    // 🔴 §1.5 / D-9: a reply that came back (HTTP 200 — including an
    // `isError: true` result and a JSON-RPC error) is handed through verbatim.
    const reply = res.messages.find((m) => m && m.id === msg.id);
    if (reply) { emitAll(res.messages); return; }
    emitToolError(msg, res.failure?.kind, res.failure?.detail, res.failure?.reason);
  } catch (err) {
    emitToolError(msg, errKind(err), err.message);
  }
}

// What the user reads when an rt_* call produced no reply of its own.
// 🔴 W-N2 / X-H8: an upstream HTTP 403 (MCP_DENIED) gets a FIXED text — its
// body is never forwarded, and a known `code` only ever reaches stderr via
// `detail`. 403 is a failure of this upstream only: no key deletion, no
// reissue, BT untouched.
function rtToolErrorText(kind, reason) {
  if (IS_OIDC) {
    if (reason === 'oidc_grace_401') return guidance('aux.grace401Retry', 'mcp');
    if (kind === 'RT_OIDC_NO_KEY' || kind === 'AUTH_REQUIRED') return rtOidcMessage();
  }
  return rtGate.userMessage(kind);
}

function emitToolError(msg, kind, detail, reason) {
  process.stderr.write(`${LOG} RT tool call failed [${kind || 'TRANSPORT'}]: ${detail || ''}\n`);
  emit({
    jsonrpc: '2.0',
    id: msg.id,
    result: {
      content: [{ type: 'text', text: rtToolErrorText(kind, reason) }],
      isError: true,
    },
  });
}

// 0.8.0: every write-tool call produces exactly one response, like rt_*.
// A reply that came back is handed through, except that an
// entitlement_inactive refusal gets a text the user can act on.
async function handleRwToolCall(msg) {
  if (!RT_RW_ENABLED) {
    emitRwToolError(msg, 'RW_LEGACY_MODE', 'legacy mode: RT-RW is TradeOS-login only');
    return;
  }
  if (!rtUsable()) {
    emitRwToolError(msg, 'RT_OIDC_NO_KEY', 'TradeOS login: no RT key yet');
    return;
  }
  const rw = UPSTREAMS.rtrw;
  // The session is opened BEFORE the tool call is sent, so a failure here
  // means the operation was certainly not executed — say so (RW_UNREACHABLE),
  // unlike a transport failure of the call itself, whose outcome is unknown.
  try {
    await ensureFollowerKey(rw);
    await ensureUpstreamInit(rw);
  } catch (err) {
    const k = errKind(err);
    emitRwToolError(msg, k === 'TRANSPORT' ? 'RW_UNREACHABLE' : k, err.message);
    return;
  }
  try {
    const res = await sendTo(rw, msg);
    const reply = res.messages.find((m) => m && m.id === msg.id);
    if (reply) {
      for (const m of res.messages) emit(m && m.id === msg.id ? rewriteEntitlementDenial(m) : m);
      return;
    }
    emitRwToolError(msg, res.failure?.kind, res.failure?.detail);
  } catch (err) {
    emitRwToolError(msg, errKind(err), err.message);
  }
}

function emitRwToolError(msg, kind, detail) {
  process.stderr.write(`${LOG} RT-RW tool call failed [${kind || 'TRANSPORT'}]: ${detail || ''}\n`);
  emit({
    jsonrpc: '2.0',
    id: msg.id,
    result: {
      content: [{ type: 'text', text: rwToolErrorText(rtFallbackKind(kind), (k) => rtToolErrorText(k)) }],
      isError: true,
    },
  });
}

function isRwToolCall(msg) {
  return msg
    && msg.method === 'tools/call'
    && isRwToolName(msg.params?.name, rwLearnedNames, rwBlockedNames);
}

function isRtToolCall(msg) {
  return msg
    && msg.method === 'tools/call'
    && typeof msg.params?.name === 'string'
    && msg.params.name.startsWith(RT_TOOL_PREFIX);
}

// 🔴 A-3 / A-51: the handshake methods and the 3 local tool calls are excluded
// from the pre-await. Including `initialize` would replay the very handshake we
// are forwarding (two BD sessions); including the local tools would make
// `tradeos_login` itself unreachable while logged out.
// 0.8.2: "BD did not answer at all" — status 0 (sendTo's network error /
// deadline; also the ensureApiKey catch, hence the TRANSPORT kind check) or a
// front-proxy 502/503/504. Never 401/403/404/other 4xx/500.
function isBdUnreachable(res) {
  return !!res && !!res.failure && res.failure.kind === 'TRANSPORT'
    && (res.status === 0 || res.status === 502 || res.status === 503 || res.status === 504);
}

function skipsPreAwait(msg) {
  if (msg.method === 'initialize' || msg.method === 'notifications/initialized') return true;
  if (msg.method === 'tools/call' && localTools.LOCAL_TOOL_NAMES.includes(msg.params?.name)) return true;
  return false;
}

// 0.8.0: eager RT-RW session, best-effort. It waits for the RT key first
// (legacy mints it in the RT eager init) instead of racing a second mint.
function warmRw() {
  if (!RT_RW_ENABLED) return;
  const rt = UPSTREAMS.rt;
  const after = rt.initPromise || Promise.resolve();
  after.catch(() => {})
    .then(() => ensureFollowerKey(UPSTREAMS.rtrw))
    .then(() => ensureUpstreamInit(UPSTREAMS.rtrw))
    .catch(() => { /* the next write-tool call / tools/list reports it */ });
}

// --- Interactive setup (plugin-only; D-4 / spec §5 #7 / impl-blueprint §7.14) --
//
// 🔴 §4.1 / R-W76: the mode decision happens BEFORE any prompt is shown — the
// OLD (pre-OIDC) `runSetup()` asked for username/password first and only then
// looked at what it got. Asking first meant a user who left both fields empty
// (wanting OIDC) was interactively pestered for iTRADE credentials before ever
// reaching that possibility.
//
// 🔴 A-108 / R-H66: this is a SEPARATE `decideMode()` call from the
// server-startup one above, with BOTH cache flags forced `false`. If it reused
// the module-scope `MODE` (which may have resolved to 'legacy' via
// `legacyCacheExists` — i.e. a cached BT key with no configured credentials),
// the default `--setup` would fall into the legacy mint branch with
// `credentialsPresent:false` and exit(1) immediately, permanently blocking
// that population from ever reaching OIDC through `--setup`.
//
// 🔴 W-A38 / W-A48 / pitfall #19 (impl-blueprint §9): this function has NO
// consent/warning path of its own. The OIDC branch calls `enter()` and prints
// its `message` verbatim — the safety boundary (the (2') consent gate and its
// consequences text) lives in `login-flow.js` alone.

// 🔴 W14: the masked prompt used to override `rl._writeToOutput`, an
// unofficial private API (`readline.Interface` has no public masked-input
// hook). On this environment's Node build that override interacted badly
// with a second sequential `Interface` and silently never resolved (see the
// retired "finding" test this replaced). Instead of touching readline
// internals, hand it an actual `Writable` as `output`: readline only ever
// writes THROUGH `output.write(...)`, so a stream that passes the question
// text through once and swallows everything else (the per-keystroke
// re-render + the trailing newline) suppresses the echo using only
// documented stream/readline behaviour.
function maskedOutputStream(question) {
  let promptWritten = false;
  return new Writable({
    write(chunk, _enc, callback) {
      const str = chunk.toString();
      if (!promptWritten && str === question) {
        process.stdout.write(str);
        promptWritten = true;
      }
      // else: swallow (per-keystroke echo / readline's own trailing newline —
      // `ask()` below writes its own newline once the answer is resolved).
      callback();
    },
  });
}

// 🔴 plugin 0.4.0 残差 W4: 入力が閉じている（Claude の Bash など TTY でない環境で
// stdin が空）と、旧版は readline が答えを返さないまま event loop が空になり、
// 何も出さずに exit 0 していた。答えを読めないときは null を返し、呼び手が
// 「確認できない理由と取れる手段」を出して終える。
// - 待っている間に入力が閉じた → readline の 'close'
// - 既に閉じていた（'end' は二度と来ない）→ event loop が空になった時点の
//   'beforeExit'。setImmediate で仕事を積むのは、次の ask() の後にも
//   'beforeExit' が再び来るようにするため（積まないとそのまま終了する）。
function ask(question, { mask = false } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: mask ? maskedOutputStream(question) : process.stdout,
      terminal: true,
    });
    let settled = false;
    const onBeforeExit = () => { if (!settled) setImmediate(() => rl.close()); };
    process.once('beforeExit', onBeforeExit);
    rl.on('close', () => {
      if (settled) return;
      settled = true;
      process.removeListener('beforeExit', onBeforeExit);
      process.stdout.write('\n');
      resolve(null);
    });
    rl.question(question, (ans) => {
      settled = true;
      process.removeListener('beforeExit', onBeforeExit);
      rl.close();
      if (mask) process.stdout.write('\n');
      resolve(ans.trim());
    });
  });
}

function g(key, surface, params) {
  try {
    return guidance(key, surface, params);
  } catch {
    return key;
  }
}

function isYes(answer) {
  return /^y(es)?$/i.test((answer || '').trim());
}

// 🔴 H6 (Round 2): `surface:'tty'` device flow (`login-flow.js`'s
// `runDeviceFlow`) awaits `run()` directly and never returns a
// `started{userCode,...}` result the CLI could print — that shape is
// `surface:'mcp'`-only. `onDevicePrompt` is the ONLY channel that can show a
// human the code/URL before the (possibly long) polling begins. D-5 / R-M5
// require the URL and code to be shown VERBATIM — no summarizing, no
// reformatting.
function printDevicePrompt(info) {
  const url = info.verificationUriComplete || info.verificationUri;
  // 🔴 W28: oidc.js's R-M1 check (sameHost()) can legitimately drop BOTH
  // verification_uri and verification_uri_complete when the IdP returns a
  // URL that does not match the configured issuer host — printing `URL:
  // ${url}` in that case rendered the literal string "URL: undefined"
  // instead of explaining why no URL is shown.
  const urlLine = url != null
    ? `URL: ${url}\n`
    : '確認 URL は表示できません（issuer と一致しないため）。`user_code` のみ表示します。\n';
  process.stdout.write(
    'ブラウザで以下の URL を開き、表示されたコードを入力してください（🔴 上記の URL / コードはそのまま（要約せず）表示しています）。\n'
    + urlLine
    + `コード: ${info.userCode}\n`
    + (info.expiresIn != null ? `有効期限: ${info.expiresIn} 秒\n` : '')
    + 'ログインが完了するまでこのままお待ちください…\n',
  );
}

// --- `--setup --legacy`: interactive user/pass mint, password never saved --
//
// 🔴 invariant (impl-blueprint §8.1 #10 / R-W82): this branch's user-facing
// behaviour (interactive prompt, BD mandatory + RT optional, password
// discarded) must stay the one `commands/tradeos-setup.md` "方法 1" describes.
// What is NEW versus the pre-OIDC build is what happens AFTER a successful
// mint: bump the cross-process epoch (so an in-flight OIDC settle in another
// process cannot silently resurrect `oidc-apikey`), then delete
// `oidc-apikey` — this is the explicit "switch back to legacy" kill switch
// (D-1 (iii) / A-120 / A-121 / R-H80).
async function runSetupLegacyFlag() {
  // 🔴 W14: `--setup --legacy` can prompt for a masked password (`ask(...,
  // { mask: true })`), and masked readline input over a non-TTY (a plain
  // pipe) is unreliable (see `maskedOutputStream()` above) — on a non-TTY it
  // used to hang the second prompt forever and silently exit(0) once the
  // pipe closed, with nothing minted and no error shown (W19's retired
  // characterization test pinned exactly this). Fail closed and loud instead
  // of leaving that trap in place: `commands/tradeos-setup.md` already
  // requires running this in the user's own terminal.
  // 🔴 W23: this guard exists to stop the masked-password prompt from
  // hanging on a non-TTY (W14 above) — it must fire ONLY when a prompt would
  // actually be needed. When both credentials are already resolved (argv /
  // `CLAUDE_PLUGIN_OPTION_*` / plain env — see USERNAME/PASSWORD above),
  // `ask()` is never reached at all (`username = USERNAME || await ask(...)`
  // short-circuits), so a non-interactive `--setup --legacy` with full
  // credentials pre-configured must still mint without a prompt, exactly as
  // it did before W14 (fixing the hang must not regress this case).
  if (!process.stdin.isTTY && (!USERNAME || !PASSWORD)) {
    process.stderr.write('非対話環境では実行できません。ユーザー自身のターミナルで `--setup --legacy` を実行してください。\n');
    process.exit(1);
    return;
  }
  process.stdout.write(
    'TradeOS setup（従来方式・再発行）— iTRADE の認証情報を入力してください'
    + '（パスワードは保存されず、スコープ付き API キーだけがローカルに保存されます）。\n',
  );
  const username = USERNAME || await ask('iTRADE username: ');
  const password = PASSWORD || await ask('iTRADE password: ', { mask: true });
  if (!username || !password) {
    process.stderr.write('username/password が空です。中止します。\n');
    process.exit(1);
  }

  // 🔴 A one-off provider bound to the INTERACTIVELY entered credentials —
  // NOT `bdLegacyProvider`/`rtLegacyProvider`, whose `keyBody` closes over the
  // module-scope `USERNAME`/`PASSWORD` consts captured at process start (which
  // may be empty, exactly the case this flag exists to handle).
  const creds = { username, password };
  const mintProvider = (up) => createLegacyProvider({
    id: up.id,
    up,
    keyUrl: up.keyUrl,
    keyBody: () => ({ ...up.keyBody(), ...creds }),
    credentialsPresent: true,
    cacheFile: up.cacheFile,
    rtGate,
    request: legacyIssueRequest,
  });

  try {
    await mintProvider(UPSTREAMS.bd).issue();
    process.stdout.write(`✓ バックテスト用 API キーを保存しました（${UPSTREAMS.bd.cacheFile}）。\n`);
  } catch (err) {
    process.stderr.write(`✗ セットアップ失敗: ${err.message}\n`);
    process.exit(1);
  }

  // RT is optional: a BT-only account has no RT01 user row, and that must not
  // fail the whole setup.
  try {
    await mintProvider(UPSTREAMS.rt).issue();
    process.stdout.write(`✓ リアルトレード用 API キーを保存しました（${UPSTREAMS.rt.cacheFile}）。\n`);
  } catch (err) {
    process.stdout.write(`- リアルトレードは今回スキップしました（${err.message}）。バックテストはそのままご利用いただけます。\n`);
  }

  // 🔴 A-121 / R-H80: bump BEFORE delete, and if the bump fails, do NOT
  // delete — an in-flight OIDC login in another process could otherwise
  // settle after the delete and silently write `oidc-apikey` back.
  const bump = bumpEpochFile({ dir: CACHE_DIR });
  if (!bump.ok) {
    process.stdout.write(`${g('block.setupLegacyDone', 'tty', { variant: 'epoch_failed' })}\n`);
    process.exit(1);
  }

  const cleared = clearOidcCache({ cacheFile: OIDC_CACHE_FILE });
  if (cleared && cleared.ok === false && cleared.blanked === false) {
    // 🔴 P-38 / R-W68: record the failure in keymeta so `tradeos_auth_status`'s
    // residual-key warning picks it up on the next MCP-server run.
    try { loginFlow.markClearFailed(); } catch { /* best-effort */ }
    process.stdout.write(`${g('block.setupLegacyDone', 'tty', { variant: 'clear_failed' })}\n`);
    process.exit(1);
  }

  // 0.4.0 (spec v0.63 / review W1): `--setup` now also writes the OIDC RT key,
  // which can move real money. Switching back to legacy must not leave it on
  // disk. Same rule as logout (N2): delete the key file, keep the RT keymeta.
  const rtCleared = clearOidcCache({ cacheFile: OIDC_RT_CACHE_FILE });
  if (rtCleared && rtCleared.ok === false && rtCleared.blanked === false) {
    process.stdout.write(`${g('block.setupLegacyDone', 'tty', { variant: 'clear_failed' })}\n`);
    process.exit(1);
  }

  process.stdout.write(`${g('block.setupLegacyDone', 'tty', { variant: 'success' })}\n`);
  process.exit(0);
}

// --- `--setup` default: direct legacy mint (creds already known) -----------
//
// Reached only when `decideMode` resolves 'legacy' WITHOUT `--legacy` — i.e.
// plugin-option/env already carries both credentials (rule 4 of D-1 fires
// before any cache flag is even consulted), so there is nothing to prompt for.
async function runSetupLegacyDirect() {
  try {
    await bdLegacyProvider.issue();
    process.stdout.write(`✓ バックテスト用 API キーを保存しました（${LEGACY_BD_CACHE_FILE}）。\n`);
  } catch (err) {
    process.stderr.write(`✗ セットアップ失敗: ${err.message}\n`);
    process.exit(1);
  }
  try {
    await rtLegacyProvider.issue();
    process.stdout.write(`✓ リアルトレード用 API キーを保存しました（${LEGACY_RT_CACHE_FILE}）。\n`);
  } catch (err) {
    process.stdout.write(`- リアルトレードは今回スキップしました（${err.message}）。バックテストはそのままご利用いただけます。\n`);
  }
  process.stdout.write('✓ セットアップ完了。\n');
  process.exit(0);
}

// --- `--setup` default: TradeOS ログイン (OIDC), via a DEDICATED loginFlow --
//
// 🔴 R-H66 / A-108: uses `bdOidcProvider` directly (not `providers.bd`, which
// may be the LEGACY provider if the server-startup `MODE` resolved to
// 'legacy' via `legacy-cache`) and a fresh `createLoginFlow({..., mode:
// 'oidc'})` instance, so this branch reaches OIDC regardless of what a cached
// legacy key on disk would otherwise decide for the MCP-server path.
function buildSetupLoginFlow() {
  return createLoginFlow({
    oidc: oidcClient,
    tradeosApi: tradeosApiClient,
    tokenStore,
    keyProvider: bdOidcProvider,
    guidance,
    dir: CACHE_DIR,
    flow: OIDC_FLOW,
    mode: 'oidc',
    modeSource: 'none',
    legacyKeyPresent,
    canReturnToLegacy,
    hostname: hostname(),
    onDevicePrompt: printDevicePrompt, // 🔴 H6
    // 🔴 plugin 0.4.0（spec §5 #12 / 新 D-9 / W5）: `--setup`（tty）でも BT の鍵の
    // 後に同じ試行の中で RT 段を回す。`providers.rt` ではなく `rtOidcProvider`
    // を直接渡す（`bdOidcProvider` と同じ理由 — 起動時の MODE が legacy でも
    // この枝は OIDC・R-H66）。tty の「既にログイン済み」判定は BT / RT とも
    // ファイル基準（login-flow.js の rtReady）。案内文は surface:'tty'（`--setup`）。
    // `onRtOutcome` は渡さない（rtOidcFailure は MCP サーバー側のプロセス記録で、
    // `--setup` のプロセスでは読む者がいない）。
    rtKeyProvider: rtOidcProvider,
    rtKeymetaFile: OIDC_RT_KEYMETA_FILE,
  });
}

// 🔴 W11: this used to re-implement §6.6's (C-2) presentation (header + per-key
// line + `- initial` hint + consequence + grace) itself, as a SECOND
// implementation alongside `login-flow.js`'s `formatAwaitReplaceKeys()` /
// `buildAwaitReplaceMessage()` (which already builds exactly this and hands
// it back as `result.message`). Two implementations of the same D-11 (C-2)
// text drift — e.g. this copy skipped `sanitizeLabel()` and called
// `aux.awaitReplaceGrace` with a raw number instead of the canonical
// `{remainingMs}` shape. Print `result.message` verbatim instead: it lists
// the keys in the SAME order as `result.keys`, so the 1-based position in
// that listing is still a valid index into `result.keys` for the selection
// below.
async function printAwaitReplaceAndChoose(setupLoginFlow, result, { printed = false, rt = false } = {}) {
  if (!printed) process.stdout.write(`${result.message}\n`);
  const keys = result.keys || [];
  const answer = await ask('上に表示された順に、1 から始まる番号で選択してください（何も入力せず Enter で中止）: ');
  // 🔴 plugin 0.4.0 残差 W5: 全角数字（「１」）も受け付ける（NFKC で半角へ）。
  const choice = answer == null ? '' : answer.normalize('NFKC').trim();
  const idx = choice ? Number(choice) - 1 : NaN;
  const valid = Number.isInteger(idx) && idx >= 0 && idx < keys.length;
  if (!valid && rt) {
    // 🔴 plugin 0.4.0 残差 W3: RT の置き換えだけの中止（BT は完了済み）は、初回の
    // RT 段の失敗と同じく exit 0（RT だけの失敗で BT のログインを失敗にしない）。
    if (choice) process.stderr.write('無効な選択です。中止しました。\n');
    else process.stdout.write('中止しました。\n');
    process.stdout.write('リアルトレードの鍵の置き換えは行いませんでした（バックテストはそのままご利用いただけます）。\n');
    process.stdout.write(`${g('block.setupDone', 'tty')}\n`);
    process.exit(0);
  }
  if (!choice) {
    process.stdout.write('中止しました。\n');
    process.exit(1);
  }
  if (!valid) {
    process.stderr.write('無効な選択です。中止しました。\n');
    process.exit(1);
  }
  // 🔴 H7: picking a number here IS the tty equivalent of answering "y" to
  // "取り直しますか" — the user just made an explicit, informed choice from a
  // list `login-flow.js` printed verbatim. `confirm:true` records that. Without
  // it, `enter()`'s (0) READY check could swallow this reentry call whenever a
  // stale cached key made `readCached()` non-empty (see login-flow.js's (0)
  // block for the other half of this fix), bouncing the user back to "ready"
  // in a loop that never reaches `completeReplace()`.
  return setupLoginFlow.enter({ surface: 'tty', replace_key_id: keys[idx].key_id, confirm: true });
}

async function runSetupOidc() {
  process.stdout.write(`${g('block.oidcIntro', 'tty')}\n`);
  const setupLoginFlow = buildSetupLoginFlow();

  let result = await setupLoginFlow.enter({ surface: 'tty' });
  // eslint-disable-next-line no-constant-condition
  for (;;) {
    switch (result.kind) {
      case 'ready': {
        process.stdout.write(`${result.message}\n`);
        const ans = await ask('この端末の鍵を取り直しますか？ [y/N]: ');
        if (isYes(ans)) {
          result = await setupLoginFlow.enter({ surface: 'tty', confirm: true });
          continue;
        }
        process.exit(0);
        return; // unreachable — keeps lint happy about fallthrough
      }
      case 'confirm_required': {
        process.stdout.write(`${result.message}\n`);
        const ans = await ask('[y/N]: ');
        if (isYes(ans)) {
          result = await setupLoginFlow.enter({ surface: 'tty', confirm: true });
          continue;
        }
        process.exit(0);
        return;
      }
      case 'await_replace': {
        result = await printAwaitReplaceAndChoose(setupLoginFlow, result, { rt: result.purpose === 'rt' });
        continue;
      }
      case 'started': {
        // 🔴 surface:'tty' always completes device flow synchronously
        // (login-flow.js runDeviceFlow) — this is a defensive fallback only.
        process.stdout.write(`ログインコード: ${result.userCode}\nURL: ${result.verificationUri}\n`);
        process.exit(1);
        return;
      }
      case 'done': {
        if (result.message) process.stdout.write(`${result.message}\n`);
        // 🔴 plugin 0.4.0: BT は完了したが RT の鍵が上限（2 本）で AWAIT_REPLACE に
        // 入った。login-flow は試行を生かしたまま、RT の一覧を done の message に
        // 添えて返す（`result.rt.keys` がその一覧と同じ順）。tty はこの場で番号を
        // 選ばせる — 試行はこのプロセスのメモリにしか無く、`--setup` を
        // 再実行しても続きからは再開できないため。選ばなければ BT だけ完了
        // （RT は次回の `--setup` / `tradeos_login`）で exit 0。
        if (result.rt && result.rt.status === 'await_replace' && Array.isArray(result.rt.keys) && result.rt.keys.length) {
          const ans = await ask('リアルトレードの鍵を置き換えますか？ [y/N]: ');
          if (ans == null) {
            // 🔴 plugin 0.4.0 残差 W4: 答えを読めない（TTY でない環境）。黙って終えず、
            // 理由と取れる手段を出す。BT は完了しているので exit 0。
            process.stdout.write('入力を受け付けられない環境のため、リアルトレードの鍵を置き換えるかどうかを確認できませんでした（バックテストはそのままご利用いただけます）。'
              + '置き換える場合は、ご自身のターミナルで `--setup` を実行してください。\n');
          } else if (isYes(ans)) {
            result = await printAwaitReplaceAndChoose(setupLoginFlow, { keys: result.rt.keys }, { printed: true, rt: true });
            continue;
          } else {
            process.stdout.write('リアルトレードの鍵の置き換えは行いませんでした（バックテストはそのままご利用いただけます）。\n');
          }
        }
        process.stdout.write(`${g('block.setupDone', 'tty')}\n`);
        process.exit(0);
        return;
      }
      case 'legacy': {
        // Unreachable given mode:'oidc' above; defensive fallback.
        process.stderr.write(`${result.message}\n`);
        process.exit(1);
        return;
      }
      default: {
        // 🔴 plugin 0.4.0 残差 W3: RT の置き換えだけの失敗（BT は完了済み・
        // login-flow が purpose:'rt' を付ける — 'failed' / 'expired' / 'busy'）は、
        // 初回の RT 段の失敗（done に一文を添えて exit 0）と揃えて exit 0。
        if (result.purpose === 'rt') {
          process.stdout.write(`${result.message}\n`);
          process.stdout.write(`${g('block.setupDone', 'tty')}\n`);
          process.exit(0);
          return;
        }
        // 'failed' | 'prepare_failed' | 'expired' | 'busy'
        process.stderr.write(`${result.message}\n`);
        process.exit(1);
        return;
      }
    }
  }
}

async function runSetup() {
  if (LEGACY_FLAG) {
    await runSetupLegacyFlag();
    return;
  }
  // 🔴 A-108 / R-H66: independent decision, BOTH cache flags forced false.
  const setupDecision = decideMode(
    { username: USERNAME, password: PASSWORD, oidcCacheExists: false, legacyCacheExists: false },
    'plugin-option',
  );
  if (setupDecision.error) {
    process.stderr.write(`${setupDecision.error}\n`);
    process.exit(1);
    return;
  }
  if (setupDecision.mode === 'legacy') {
    await runSetupLegacyDirect();
    return;
  }
  await runSetupOidc();
}

if (SETUP_MODE) {
  runSetup().catch((err) => {
    process.stderr.write(`Unexpected setup error: ${err.message}\n`);
    process.exit(1);
  });
} else {
  // --- Main loop -------------------------------------------------------------

  const rl = createInterface({ input: process.stdin, terminal: false });

  rl.on('line', async (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try {
      msg = JSON.parse(t);
    } catch (err) {
      process.stderr.write(`Proxy error: bad JSON from client: ${err.message}\n`);
      return;
    }
    rememberHandshake(msg);

    try {
      // D-14: local terminations (NEEDS_LOGIN handshake, the 3 local tools,
      // AUTH_REQUIRED short-circuits). Anything it does not claim falls through.
      if (await handshake.tryHandle(msg)) {
        // The RT eager start still happens on `notifications/initialized`, even
        // when we answered it locally (A-19 — 0.7.0: in OIDC mode only once an RT key
        // has been obtained, i.e. rtUsable() — W1 ③④).
        if (msg.method === 'notifications/initialized' && rtUsable()) {
          ensureUpstreamInit(UPSTREAMS.rt).catch(() => { /* reported by ensureApiKey */ });
          warmRw();
        }
        return;
      }

      if (msg.method === 'tools/list' && msg.id !== undefined) {
        await handleToolsList(msg);
        return;
      }
      // 🔴 0.8.0: write tools first — they share the "rt_" prefix.
      if (isRwToolCall(msg)) {
        await handleRwToolCall(msg);
        return;
      }
      if (isRtToolCall(msg)) {
        await handleRtToolCall(msg);
        return;
      }

      if (!skipsPreAwait(msg)) {
        try {
          await ensureUpstreamInit(UPSTREAMS.bd);
        } catch {
          // sendTo below reports it in the shape the client understands
        }
      }

      const res = await sendTo(UPSTREAMS.bd, msg);

      // 0.8.2: a keyed `initialize` that could not REACH BD (network failure /
      // timeout = status 0, or a front-proxy 502/503/504) is answered from the
      // same local copy as the no-key case instead of -32603. BD is deliberately
      // NOT marked initialized: the next tools/list or tools/call runs
      // ensureUpstreamInit and relays normally once BD is reachable.
      if (msg.method === 'initialize' && msg.id !== undefined && !res.messages.length
          && isBdUnreachable(res)) {
        process.stderr.write(`${LOG} BD unreachable at initialize (${res.failure.detail}) — answering from the local copy\n`);
        handshake.answerInitializeLocally(msg);
        return;
      }
      emitAll(res.messages);

      // 🔴 D-14 / A-34: a pass-through `initialize` that came back 200 means BD
      // handed us a session — mark it initialized REGARDLESS OF MODE. Making this
      // legacy-only would have every OIDC start with a cached key replay the
      // handshake internally and open a second BD session.
      if (msg.method === 'initialize' && res.status >= 200 && res.status < 300 && res.messages.length) {
        UPSTREAMS.bd.initialized = true;
        rememberServerInfo(UPSTREAMS.bd, res.messages);
      }

      if (!res.messages.length && msg.id !== undefined && res.failure) {
        // 🔴 W-N2: `reason: 'legacy_keep401'` (set only by the legacy 'keep'
        // verdict above) is this account having no credentials configured at
        // all — `case.1` ("run tradeos_login") is the wrong instruction there
        // (there is no OIDC login to run); `block.keep401` is the guidance
        // block written for exactly this situation and previously had 0 call
        // sites.
        // 🔴 W-N7 / W-R3: `reason: 'oidc_grace_401'` (set only by the OIDC
        // 'keep' verdict — X-H10's grace window) is NOT a login problem
        // either: the on-disk key is fine and was deliberately left alone.
        // Falling through to `case.1` ("tradeos_login を実行してください") told
        // an already-logged-in user to log in again. This used to reuse
        // `aux.readyInitFailed` (the text fireReadyEffects() appends to a
        // successful `done` when the eager post-login init fails —
        // X-H10/X-H11), but spec v0.53 §D-7 is explicit that these are two
        // separate concepts: (a) a warning appended alongside a *successful*
        // `done` right after login, vs (b) the response to a tool call that
        // was itself rejected by the grace window. Collapsing them into one
        // wording was never decided — `aux.grace401Retry` carries its own
        // text ("接続確認中です。数秒待って再実行してください。").
        const text = res.failure.kind === 'AUTH_REQUIRED'
          ? (res.failure.reason === 'legacy_keep401' ? guidance('block.keep401', 'mcp')
            : res.failure.reason === 'oidc_grace_401' ? guidance('aux.grace401Retry', 'mcp')
              : guidance('case.1', 'mcp'))
          : `接続に問題が発生しました (${res.failure.detail || res.failure.kind})`;
        emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: text } });
      }

      // Once the client finishes its handshake, start RT provisioning in the
      // background. Doing it lazily inside tools/list would put a key mint plus
      // three round-trips inside that leg's 8s budget, and a cold start would
      // routinely blow it — leaving the user with no RT tools for the whole
      // session.
      if (msg.method === 'notifications/initialized' && rtUsable()) {
        ensureUpstreamInit(UPSTREAMS.rt).catch(() => { /* reported by ensureApiKey */ });
        warmRw();
      }
    } catch (err) {
      process.stderr.write(`Proxy error: ${err.message}\n`);
    }
  });

  rl.on('close', () => process.exit(0));

  // --- Startup ---------------------------------------------------------------
  // 🔴 The cached keys are read SYNCHRONOUSLY here: `rl.on('line')` can fire
  // before an async IIFE's first await resumes, and a NEEDS_LOGIN misread at that
  // moment would answer the client's `initialize` locally even though a perfectly
  // good key was sitting on disk.

  UPSTREAMS.bd.apiKey = providers.bd.readCached();
  // 🔴 0.7.0（W1 ⑤）: OIDC でも RT のキャッシュを同期で読む — ただし OIDC の
  // provider が読むのは `oidc-rt-apikey` だけで、legacy の `rt-apikey` は
  // 読まない（W-A10 の混線防止は維持）。
  UPSTREAMS.rt.apiKey = providers.rt.readCached();

  process.stderr.write(`${LOG} tradeos-mcp-client/${VERSION} mode=${MODE} source=${MODE_SOURCE}`
    + `${IS_OIDC ? ` flow=${OIDC_FLOW}` : ''}\n`);
  process.stderr.write(`${LOG} BD ${UPSTREAMS.bd.mcpUrl}${bdMcpUrlOverride ? ' (TRADEOS_BD_MCP_URL override)' : ''}\n`);
  process.stderr.write(`${LOG} RT ${UPSTREAMS.rt.mcpUrl}${rtMcpUrlOverride ? ' (TRADEOS_RT_MCP_URL override)' : ''}`
    + `${IS_OIDC && !rtUsable() ? ' (TradeOS ログイン: RT 鍵は未取得)' : ''}\n`);
  if (RT_RW_ENABLED) {
    process.stderr.write(`${LOG} RT-RW ${UPSTREAMS.rtrw.mcpUrl}${rtRwMcpUrlOverride ? ' (TRADEOS_RT_RW_MCP_URL override)' : ''} (RT の鍵を共用)\n`);
  } else {
    process.stderr.write(`${LOG} RT-RW off (従来方式では取引の操作は使えません)\n`);
  }

  (async () => {
    // Warm the BD key at startup so bad credentials surface immediately rather
    // than on the first tool call. Non-fatal: ensureApiKey retries on demand.
    //
    // 🔴 D-3: in OIDC mode we do NOT do this. There is nothing to warm without a
    // login, and calling issue() would only throw AUTH_REQUIRED — the client is
    // told to run `tradeos_login` when it actually asks for something.
    if (IS_OIDC) return;
    try {
      await ensureApiKey(UPSTREAMS.bd);
    } catch (err) {
      process.stderr.write(`${LOG} Failed to obtain BD API key: ${err.message}\n`);
      process.stderr.write(`${LOG} Check the TradeOS username/password in Claude Desktop settings.\n`);
    }
  })();
}
