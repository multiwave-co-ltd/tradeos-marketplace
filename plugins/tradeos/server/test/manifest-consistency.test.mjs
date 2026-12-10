// S-3-equivalent consistency test for the MARKETPLACE PLUGIN distribution
// (G6 adaptation of the `.mcpb` build's manifest-consistency.test.mjs).
//
// 🔴 This plugin has no `manifest.json` — Claude Code plugins declare no
// static tool catalog (`tools/list` is discovered live), so there is nothing
// analogous to the `.mcpb`'s `tools[]` array or `description` field to check.
// What DOES need to stay in lockstep across files in THIS distribution:
//   - version: plugin.json / marketplace.json (both entries) / server/package.json
//     / version.js's PLUGIN_VERSION all agree (D-12)
//   - `userConfig`: both credential keys stay optional with an empty default
//     (D-1: both empty -> OIDC by default) and no third key exists
//   - `.mcp.json` passes the 2 userConfig values through `env`, not `args`
//     (SAC 指摘②: a value in argv is readable via `ps` by any local user;
//     env vars are not) — the credential-resolution chain `index.js` relies
//     on treats this env pair as the primary source, argv as fallback only
//   - the tool-count arithmetic (BD 47 + RT 9 + local 3 = 59) that the docs
//     (root README.md) now advertise

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { PLUGIN_VERSION } from '../version.js';
import { BD_TOOL_COUNT } from '../bd-tools.js';
import { RT_TOOLS_FALLBACK } from '../rt-tools.js';
import { RT_RW_TOOLS } from '../rt-rw-tools.js';
import { LOCAL_TOOL_NAMES } from '../local-tools.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(HERE, '..', '..');
const MARKETPLACE_ROOT = join(PLUGIN_ROOT, '..', '..');

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

const pluginJson = readJson(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'));
const marketplaceJson = readJson(join(MARKETPLACE_ROOT, '.claude-plugin', 'marketplace.json'));
const serverPkg = readJson(join(PLUGIN_ROOT, 'server', 'package.json'));
const mcpJson = readJson(join(PLUGIN_ROOT, '.mcp.json'));

test('version: plugin.json / marketplace.json (both entries) / server/package.json / version.js all agree', () => {
  assert.equal(pluginJson.version, PLUGIN_VERSION);
  assert.equal(serverPkg.version, PLUGIN_VERSION);
  assert.equal(marketplaceJson.metadata.version, PLUGIN_VERSION);
  assert.equal(marketplaceJson.plugins.length, 1);
  assert.equal(marketplaceJson.plugins[0].version, PLUGIN_VERSION);
  assert.equal(marketplaceJson.plugins[0].name, 'tradeos');
});

test('userConfig: both credential keys are optional with an empty default (D-1)', () => {
  for (const key of ['tradeos_username', 'tradeos_password']) {
    const uc = pluginJson.userConfig[key];
    assert.ok(uc, `userConfig.${key} missing`);
    assert.equal(uc.required, false, `${key}.required must be false`);
    assert.equal(uc.default, '', `${key}.default must be ""`);
  }
});

test('userConfig has no third key (D-1: モードは 2 欄 + キャッシュで決まる)', () => {
  assert.deepEqual(Object.keys(pluginJson.userConfig).sort(), ['tradeos_password', 'tradeos_username']);
});

test('plugin.json references .mcp.json for the MCP server declaration', () => {
  assert.equal(pluginJson.mcpServers, './.mcp.json');
});

// 🔴 SAC 指摘②: args にパスワードを渡すと `ps` で他ユーザーから読める。
// 2 資格情報は env（TRADEOS_USERNAME / TRADEOS_PASSWORD）で渡し、args は
// server/index.js の path だけにする。
test('.mcp.json args carries only the server path — no credential ever sits in argv (SAC 指摘②)', () => {
  const args = mcpJson.mcpServers.tradeos.args;
  assert.equal(args.length, 1);
  assert.ok(args[0].includes('server/index.js'));
  for (const a of args) {
    assert.doesNotMatch(a, /user_config\.tradeos_(username|password)/, `args must not carry a credential: ${a}`);
  }
});

test('.mcp.json passes both userConfig credentials through env (SAC 指摘②)', () => {
  const env = mcpJson.mcpServers.tradeos.env;
  assert.equal(env.TRADEOS_USERNAME, '${user_config.tradeos_username}');
  assert.equal(env.TRADEOS_PASSWORD, '${user_config.tradeos_password}');
});

test('tool-count arithmetic matches what the docs advertise (BD 47 + RT 9 + local 3 = 59)', () => {
  assert.equal(BD_TOOL_COUNT, 47);
  assert.equal(RT_TOOLS_FALLBACK.length, 9);
  assert.equal(LOCAL_TOOL_NAMES.length, 3);
  assert.equal(BD_TOOL_COUNT + RT_TOOLS_FALLBACK.length + LOCAL_TOOL_NAMES.length, 59);
});

test('local tool names are exactly the 3 auth tools', () => {
  assert.deepEqual(
    [...LOCAL_TOOL_NAMES].sort(),
    ['tradeos_auth_status', 'tradeos_login', 'tradeos_logout'],
  );
});

// 0.5.0: the write leg (RT-RW) is 15 tools, so the full surface is 59 + 15 = 74,
// and the plugin description must no longer say "参照まで" (read-only).
test('0.5.0: RT-RW is 15 tools (59 + 15 = 74) and descriptions no longer claim read-only', () => {
  assert.equal(RT_RW_TOOLS.length, 15);
  assert.equal(BD_TOOL_COUNT + RT_TOOLS_FALLBACK.length + LOCAL_TOOL_NAMES.length + RT_RW_TOOLS.length, 74);
  for (const d of [pluginJson.description, marketplaceJson.plugins[0].description]) {
    assert.ok(!d.includes('参照まで'), d);
    assert.ok(d.includes('取引の操作'), d);
  }
});
