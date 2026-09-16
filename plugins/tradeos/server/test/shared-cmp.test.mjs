// G6 / impl-blueprint.md §7.14 P-11: the shared modules must be BYTE
// IDENTICAL to the `.mcpb` build's copies. This test reads the list of
// filenames FROM THE `.mcpb` SERVER DIR ITSELF (every `*.js` file directly
// under it except `index.js` — the one file spec §5 #7 / impl-blueprint.md
// §1.1 explicitly excludes from byte-identity) and `cmp`s each one against
// the plugin's copy.
//
// 🔴 W27 (Round 3): this list used to be a hand-maintained array of 12
// literal filenames PLUS a hardcoded developer-machine absolute path
// (`/Users/aro/Developer/...`) as the only fallback when `TRADEOS_MCPB_DIR`
// was unset. Both were drift hazards: a NEW shared file added to `.mcpb`
// would silently NOT be checked here until someone remembered to also edit
// this array, and the hardcoded fallback path worked on exactly one
// developer's machine. The list is now DERIVED from the `.mcpb` dir's actual
// contents, and the fallback path is relative to this repo's own checkout
// location (assuming the sibling-clone layout both repos are normally
// checked out under), not any one person's home directory.
//
// 🔴 If this test fails, do NOT hand-edit the plugin copy to make it pass.
// Copy the `.mcpb` original over it instead (see plugins/tradeos/README.md
// "`.mcpb`（Claude Desktop 版）との関係").
//
// 🔴 W12 (Round 2): this used to `t.skip()` — rather than fail — when the
// `.mcpb` clone could not be found, or when one of its shared files did not
// import cleanly. Both were silent escape hatches: a CI/dev machine missing
// (or with a momentarily broken) `atras-j-jdk21` checkout would report GREEN
// while never actually running the P-11 byte-identity check it exists for.
// Both paths now FAIL instead. The `.mcpb` server dir is located via env
// `TRADEOS_MCPB_DIR` (set it if your checkout is not at the default relative
// path) or, failing that, the path relative to THIS repo's own checkout
// (W27) — no directory guessing/candidate search.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_SERVER = path.resolve(HERE, '..');

// 🔴 W27: relative to THIS repo's checkout (`plugins/tradeos/server`), not a
// hardcoded absolute developer-machine path — assumes the conventional
// sibling-clone layout (`.../tradeos-marketplace` and `.../atras-j-jdk21`
// checked out next to each other). `TRADEOS_MCPB_DIR` overrides this for any
// other layout.
const RELATIVE_MCPB_SERVER_DIR = path.resolve(
  PLUGIN_SERVER,
  '..', '..', '..', '..', 'atras-j-jdk21', 'mcpb', 'tradeos-mcp-client', 'server',
);

// `.mcpb` server dir: env `TRADEOS_MCPB_DIR` overrides, else the path
// relative to this repo's own checkout (W27). No directory guessing/
// candidate search — a missing dir is a hard failure below, not a skip.
function findMcpbServerDir() {
  const override = (process.env.TRADEOS_MCPB_DIR || '').trim();
  return override || RELATIVE_MCPB_SERVER_DIR;
}

const mcpbDir = findMcpbServerDir();

// 🔴 W27: derive the shared-file set from what actually lives in the `.mcpb`
// server dir (every `*.js` directly under it, `index.js` and the `test/`
// subdirectory excluded) instead of a hand-maintained literal list — a file
// added there is automatically picked up here on the next run.
// 🔴 W12: a missing `.mcpb` checkout is a hard FAILURE, not a skip — every
// caller of this must assert `existsSync(mcpbDir)` itself (readdirSync would
// otherwise throw an unhelpful ENOENT instead of the actionable message
// below).
function requireSharedFileList() {
  assert.ok(existsSync(mcpbDir), `.mcpb server dir not found at "${mcpbDir}" — set env TRADEOS_MCPB_DIR to the `
    + 'atras-j-jdk21/mcpb/tradeos-mcp-client/server checkout to run this check');
  return readdirSync(mcpbDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js') && e.name !== 'index.js')
    .map((e) => e.name)
    .sort();
}

test('the derived shared-file list is non-empty and every entry exists (non-empty) in the plugin copy', () => {
  const sharedFiles = requireSharedFileList();
  assert.ok(sharedFiles.length > 0, 'derived shared-file list must not be empty (is the .mcpb dir actually the server/ dir?)');
  for (const f of sharedFiles) {
    const p = path.join(PLUGIN_SERVER, f);
    assert.ok(existsSync(p), `missing shared module: ${f} (present in .mcpb but not in the plugin copy)`);
    assert.ok(readFileSync(p, 'utf8').length > 0, `${f} is empty`);
  }
});

test('the shared modules are byte-identical to the .mcpb build (P-11)', async () => {
  const sharedFiles = requireSharedFileList();

  // 🔴 W12: the `.mcpb` source can be mid-edit on a machine that has both
  // repos checked out (it is a live, separately-developed repo, not a
  // vendored snapshot). If ITS OWN copy of a shared module does not even
  // import cleanly right now, that is itself a real defect worth failing
  // loudly on — this used to be a silent `t.skip()`, which let a broken
  // upstream module pass unnoticed instead of surfacing the problem.
  const brokenUpstream = [];
  for (const f of sharedFiles) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await import(pathToFileURL(path.join(mcpbDir, f)).href);
    } catch (e) {
      brokenUpstream.push(`${f}: ${e.message}`);
    }
  }
  assert.deepEqual(brokenUpstream, [], `.mcpb source has module(s) that do not import cleanly:\n  ${brokenUpstream.join('\n  ')}`);

  const mismatches = [];
  for (const f of sharedFiles) {
    const a = readFileSync(path.join(PLUGIN_SERVER, f));
    const b = readFileSync(path.join(mcpbDir, f));
    if (!a.equals(b)) mismatches.push(f);
  }
  assert.deepEqual(mismatches, [], `these shared files drifted from the .mcpb build: ${mismatches.join(', ')} `
    + '— copy the .mcpb originals over the plugin copies (do not hand-edit).');
});

test('index.js is NOT in the derived shared-file list (it is the one file allowed to differ)', () => {
  const sharedFiles = requireSharedFileList();
  assert.ok(!sharedFiles.includes('index.js'));
});
