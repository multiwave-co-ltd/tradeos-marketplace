// A-H1 (impl Phase B Round 1) wiring regression guard.
//
// login-flow.test.mjs's "A-H1: eager ensureUpstreamInit(bd) + tools/prompts
// list_changed on done" describe block proves fireReadyEffects() itself is
// correct — but only by INJECTING `emit`/`ensureUpstreamInit` directly into
// createLoginFlow()'s deps. That never exercised whether index.js, the one
// real caller, actually passes them. It originally didn't (the describe
// block above literally says "grep confirms this was previously wired
// NOWHERE (0 call sites)") — a real login would silently skip both the eager
// BD warm-up and the two `list_changed` notifications, with every unit test
// still green.
//
// A full black-box login (device-flow OIDC over HTTPS + a mocked tradeos-api)
// through a spawned index.js is possible but heavy for what is fundamentally
// a "is this argument passed" question. This is the cheap, targeted guard:
// parse index.js's own `createLoginFlow({...})` call block and assert it
// wires both. Anyone who deletes the wiring again fails this test even
// though every mock-injected login-flow.test.mjs test still passes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX_SRC = readFileSync(join(HERE, '..', 'index.js'), 'utf8');

function createLoginFlowCallBlock(src) {
  const start = src.indexOf('createLoginFlow({');
  assert.ok(start !== -1, 'index.js must call createLoginFlow({...})');
  // Find the matching close of this specific `({ ... })` call by brace
  // counting from the opening `{` right after `createLoginFlow(`.
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let i = braceStart;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  assert.ok(depth === 0, 'unbalanced braces while scanning createLoginFlow({...}) call');
  return src.slice(braceStart, i + 1);
}

// 🔴 W-N1: matching the RAW block text let a *commented-out* wiring line
// (`// emit,`) satisfy the guard, because the regex only looks for the
// substring `emit,` — which a `//` comment still literally contains. Strip
// `//`-to-end-of-line comments before matching so only LIVE code can pass.
// (This block is a single well-formed object literal with no string/regex
// literals containing `//`, so a plain line-comment strip is exact here.)
// 🔴 W-N9: the line-comment strip alone left the same hole open for BLOCK
// comments — `/* emit, */` still contains the literal substring the guard
// looks for and was never removed. Strip `/* ... */` block comments FIRST
// (so a `//` inside a block comment can't hide a live wire on a later
// pass), then strip `//` line comments as before.
function stripLineComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

const rawBlock = createLoginFlowCallBlock(INDEX_SRC);
const block = stripLineComments(rawBlock);

const EMIT_RE = /(^|[^a-zA-Z0-9_])emit(\s*,|\s*:\s*emit\b)/m;
// 🔴 N-W4: the eager-init call now carries a { deadlineMs } second argument
// (EAGER_INIT_DEADLINE_MS) — match the bound-to-UPSTREAMS.bd prefix only, not
// an exact `)` close, so this guard survives that (and any future) trailing
// options object without going back to matching raw, un-stripped text.
const ENSURE_INIT_RE = /ensureUpstreamInit\s*:\s*\(\)\s*=>\s*ensureUpstreamInit\s*\(\s*UPSTREAMS\.bd\b/;

test('A-H1: index.js wires `emit` into createLoginFlow(...) so fireReadyEffects() can notify the real client', () => {
  assert.match(
    block,
    EMIT_RE,
    'createLoginFlow({...}) must pass `emit` (the real notification is a no-op without it)',
  );
});

test('A-H1: index.js wires `ensureUpstreamInit` into createLoginFlow(...), bound to the BD upstream', () => {
  assert.match(
    block,
    ENSURE_INIT_RE,
    'createLoginFlow({...}) must pass ensureUpstreamInit bound to UPSTREAMS.bd, matching login-flow.js\'s '
      + '"already bound to the BD upstream by index.js" contract',
  );
});

// 🔴 W-N1 sabotage test: prove the OLD (raw-text) matching behavior is gone.
// A commented-out `// emit,` line contains the exact substring the emit
// guard looks for — against raw (un-stripped) text this line would falsely
// PASS the guard while the real wiring is disabled. Run the same extraction
// + strip pipeline against a synthetic sabotaged block and assert the guard
// now correctly fails to find a live `emit` wire.
test('W-N1: a commented-out `// emit,` wiring line does not satisfy the emit guard (sabotage)', () => {
  const sabotaged = 'const x = createLoginFlow({\n  // emit,\n  ensureUpstreamInit: y,\n});';
  const sabotagedBlock = stripLineComments(createLoginFlowCallBlock(sabotaged));
  assert.doesNotMatch(
    sabotagedBlock,
    EMIT_RE,
    'a `//`-commented-out `emit` wire must not satisfy the guard (this must FAIL without the comment-strip fix)',
  );
});

// 🔴 W-N9 sabotage test: stripLineComments() only stripped `//` line comments
// — a `/* emit, */` BLOCK comment still contains the exact substring the
// emit guard looks for and was never stripped, so it fell through to the
// same false-PASS hole W-N1 fixed for `//`. Prove block comments are also
// stripped before matching.
test('W-N9: a `/* emit, */` block-commented-out wiring line does not satisfy the emit guard (sabotage)', () => {
  const sabotaged = 'const x = createLoginFlow({\n  /* emit, */\n  ensureUpstreamInit: y,\n});';
  const sabotagedBlock = stripLineComments(createLoginFlowCallBlock(sabotaged));
  assert.doesNotMatch(
    sabotagedBlock,
    EMIT_RE,
    'a `/* */`-commented-out `emit` wire must not satisfy the guard (this must FAIL without the block-comment-strip fix)',
  );
});
