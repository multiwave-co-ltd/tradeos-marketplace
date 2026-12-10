// TradeOS MCP client — single source of truth for distribution versions.
//
// 🔴 Two distributions ship this module byte-identically (impl-blueprint.md
// §5 #7 / §1 "バイト一致対象 12 本"), but carry DIFFERENT effective versions
// (D-12 / D-13):
//   - `.mcpb`               (Claude Desktop extension) → VERSION
//   - marketplace plugin    (Claude Code / `/tradeos-setup`) → PLUGIN_VERSION
//
// This is ⚠️ U-1's resolution from impl-blueprint.md §0: since spec §5 #2g
// only pins `.mcpb` at 0.6.0 (0.7.0 since spec v0.62 §5 #12 — OIDC でも RT; 0.8.0 since
// 2026-11-28 Aro — RT の書き込み用 MCP を 3 本目の上流に) and
// D-12 separately pins the plugin at 0.3.0 (0.4.0 since spec v0.63 §5 #12 — plugin も OIDC で RT;
// 0.5.0 with the same RT write upstream),
// this module carries both constants rather than picking one. The consuming
// `index.js` (G5, not this module — this module does not read env or argv)
// imports whichever constant is "its" version directly (VERSION for
// `.mcpb`, PLUGIN_VERSION for the marketplace plugin) — 🔴 W16: there is no
// `versionFor(distribution)` selector function; both `index.js` builds
// import the constant they need by name, so a dispatch-by-string helper was
// dead code (never called by either distribution).
//
// S-3's one-line-per-file-family consistency test reads whichever constant
// matches the distribution under test:
//   .mcpb        : manifest.json .version        == package.json .version == VERSION
//   marketplace  : .claude-plugin/plugin.json .version == server/package.json .version == PLUGIN_VERSION
//
// D-13's User-Agent (`tradeos-mcp-client/<version> (auth=oidc-device |
// oidc-browser | legacy)`) is built by the OIDC/tradeos-api callers using the
// distribution's own effective version — never a hardcoded literal.

/** Effective version for the `.mcpb` (Claude Desktop) distribution. */
export const VERSION = '0.8.2';

/** Effective version for the marketplace plugin (Claude Code) distribution. */
export const PLUGIN_VERSION = '0.5.1';
