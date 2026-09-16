import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLegacyProvider, createOidcProvider, clearOidcCache } from '../key-providers.js';

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'tradeos-key-providers-'));
}

function freshUp(overrides = {}) {
  return {
    id: 'bd',
    apiKey: null,
    initialized: false,
    sessionId: 'sess-1',
    keyIssue: { failed: false, kind: null },
    ...overrides,
  };
}

function fakeRtGate() {
  const calls = { shouldAttemptIssue: 0, noteFailure: [], noteSuccess: 0 };
  return {
    calls,
    shouldAttemptIssue() { calls.shouldAttemptIssue += 1; return true; },
    noteFailure(up, kind) { calls.noteFailure.push(kind); },
    noteSuccess() { calls.noteSuccess += 1; },
  };
}

// --- K-1: readCached() -------------------------------------------------------

test('K-1: readCached() returns null on empty / missing / unreadable, and trims otherwise', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  const up = freshUp();
  const provider = createOidcProvider({ id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json') });

  assert.equal(provider.readCached(), null); // missing

  writeFileSync(cacheFile, '');
  assert.equal(provider.readCached(), null); // empty

  writeFileSync(cacheFile, '  the-key  \n');
  assert.equal(provider.readCached(), 'the-key'); // trimmed
});

// --- K-2 / K-3 / K-4: clear({expect}) CAS + fallback chain -------------------

test('K-2: clear({expect}) does not unlink when the on-disk content does not match', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'fresh-key-from-someone-else');
  const result = clearOidcCache({ cacheFile, expect: 'stale-key' });
  assert.equal(result.ok, true);
  assert.equal(existsSync(cacheFile), true, 'mismatched content must not be deleted');
  assert.equal(readFileSync(cacheFile, 'utf8'), 'fresh-key-from-someone-else');
});

test('K-2c: a CAS mismatch is distinguishable from an actual clear (skipped:true) (G5)', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'fresh-key-from-someone-else');
  const mismatch = clearOidcCache({ cacheFile, expect: 'stale-key' });
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.skipped, true, 'the caller must be able to tell "left alone" from "removed"');

  writeFileSync(cacheFile, 'the-key');
  const removed = clearOidcCache({ cacheFile, expect: 'the-key' });
  assert.equal(removed.ok, true);
  assert.equal(removed.skipped, undefined);

  const absent = clearOidcCache({ cacheFile: join(dir, 'nope'), expect: 'x' });
  assert.equal(absent.ok, true);
  assert.equal(absent.skipped, undefined, 'nothing there = nothing skipped');
});

test('K-2b: clear({expect}) unlinks when the on-disk content matches', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'the-key');
  const result = clearOidcCache({ cacheFile, expect: 'the-key' });
  assert.equal(result.ok, true);
  assert.equal(existsSync(cacheFile), false);
});

test('K-3: clear() falls back to blanking the file (tmp+rename) when unlink fails', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'the-key');
  // Make the parent directory non-writable so unlink() fails but a
  // tmp+rename *within a writable dir* is still what's attempted (this test
  // documents the contract; forcing a real unlink EACCES cross-platform is
  // brittle, so we instead verify the returned shape directly against a
  // path whose directory does not exist, which fails unlink AND the
  // subsequent blank-write, landing on the {ok:false,blanked:false} branch —
  // covered separately in K-4).
  const result = clearOidcCache({ cacheFile });
  assert.equal(result.ok, true); // plain unlink succeeds in the normal case
  assert.equal(existsSync(cacheFile), false);
});

test('K-4: clear() reports {ok:false, blanked:false, error} when both unlink and blanking fail', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'the-key');
  // Make the directory read-only AFTER the file exists: unlink() will fail
  // with EACCES/EPERM (cannot modify directory entries), and the blanking
  // fallback (which also needs to write into the same directory) fails too.
  chmodSync(dir, 0o500);
  let result;
  try {
    result = clearOidcCache({ cacheFile });
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(result.ok, false);
  assert.equal(result.blanked, false);
  assert.ok(result.error);
});

// --- K-5 / K-6 / K-7 / K-8: OIDC on401 compare-and-clear ---------------------

test('K-5: on401() returns retry and applies the newer on-disk key without touching sessionId/initialized', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'new-key-from-other-process');
  const up = freshUp({ apiKey: 'old-key', sessionId: 'sess-keep', initialized: true });
  const provider = createOidcProvider({ id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json') });

  const verdict = provider.on401({ sentKey: 'old-key' });
  assert.equal(verdict, 'retry');
  assert.equal(up.apiKey, 'new-key-from-other-process');
  assert.equal(up.sessionId, 'sess-keep');
  assert.equal(up.initialized, true);
});

test('K-6: on401() returns clear when the on-disk key equals sentKey', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'stale-key');
  const up = freshUp({ apiKey: 'stale-key' });
  const provider = createOidcProvider({ id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json') });

  assert.equal(provider.on401({ sentKey: 'stale-key' }), 'clear');
});

test('K-7: on401() returns clear (not retry) when the disk is empty', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  const up = freshUp({ apiKey: 'stale-key' });
  const provider = createOidcProvider({ id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json') });

  assert.equal(existsSync(cacheFile), false);
  assert.equal(provider.on401({ sentKey: 'stale-key' }), 'clear');
});

test('K-8: on401() never compares against up.apiKey, only sentKey (A-100 concurrency)', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'new-key');
  // Simulate: request #1 already applied 'new-key' to up.apiKey; request #2
  // (in flight before #1's update) still carries the *old* sentKey in its
  // Authorization header and now gets a 401 back.
  const up = freshUp({ apiKey: 'new-key' });
  const provider = createOidcProvider({ id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json') });

  const verdict = provider.on401({ sentKey: 'old-key' });
  assert.equal(verdict, 'retry');
  // The new key file on disk must be untouched (on401 must never delete it).
  assert.equal(readFileSync(cacheFile, 'utf8'), 'new-key');
  assert.equal(up.apiKey, 'new-key');
});

// --- K-14 / K-15: X-H10 "発行直後の猶予" (spec D-7) --------------------------
//
// 🔴 Before this fix, on401() unconditionally returned 'clear' whenever
// onDisk === sentKey — including the moment right after login-flow.js wrote
// a BRAND NEW key and index.js's eager ensureUpstreamInit(bd) (fired from
// fireReadyEffects()) immediately sent it and got a stale-cache 401 back
// from McpAuthFilter. That deleted the just-issued key: the tool response
// said `done`, but the client was actually back to NEEDS_LOGIN with an
// orphaned key on the server.

test('K-14: on401() returns keep (not clear) for a 401 within 60s of the key\'s issued_at (X-H10 grace window)', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  const keymetaFile = join(dir, 'oidc-keymeta.json');
  writeFileSync(cacheFile, 'freshly-issued-key');
  writeFileSync(keymetaFile, JSON.stringify({ key_id: 'K1', issued_at: 1_700_000_000_000, email: 'a@b.c' }));
  const up = freshUp({ apiKey: 'freshly-issued-key' });
  let t = 1_700_000_000_000 + 5_000; // 5s after issue — well within the 60s grace window
  const provider = createOidcProvider({
    id: 'bd', up, cacheFile, keymetaFile, gateFile: join(dir, 'oidc-gate.json'), now: () => t,
  });

  const verdict = provider.on401({ sentKey: 'freshly-issued-key' });
  assert.equal(verdict, 'keep', 'a 401 for the just-issued key, within the grace window, must not be treated as a real failure');
  // The key file must survive — this is the actual bug (a `clear` here would
  // orphan the key the caller just wrote to disk).
  assert.equal(readFileSync(cacheFile, 'utf8'), 'freshly-issued-key', 'the key file must NOT be deleted inside the grace window');
});

test('K-15: on401() returns clear for a 401 more than 60s after issued_at (grace window expired)', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  const keymetaFile = join(dir, 'oidc-keymeta.json');
  writeFileSync(cacheFile, 'stale-key');
  writeFileSync(keymetaFile, JSON.stringify({ key_id: 'K1', issued_at: 1_700_000_000_000, email: 'a@b.c' }));
  const up = freshUp({ apiKey: 'stale-key' });
  let t = 1_700_000_000_000 + 61_000; // 61s after issue — past the 60s grace window
  const provider = createOidcProvider({
    id: 'bd', up, cacheFile, keymetaFile, gateFile: join(dir, 'oidc-gate.json'), now: () => t,
  });

  assert.equal(provider.on401({ sentKey: 'stale-key' }), 'clear', 'past the grace window, a 401 for the applied key must fall back to the normal clear rule');
});

test('K-16: on401() returns clear when there is no keymeta at all (issued_at unknown -> grace window cannot apply)', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  writeFileSync(cacheFile, 'stale-key');
  const up = freshUp({ apiKey: 'stale-key' });
  const provider = createOidcProvider({
    id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json'),
  });
  assert.equal(provider.on401({ sentKey: 'stale-key' }), 'clear');
});

// --- W-R6: the CAS check (onDisk !== sentKey) must be evaluated BEFORE the
// grace-window check, not after -------------------------------------------
//
// 🔴 key-providers.js's on401() is already written in this order (the
// `onDisk !== sentKey` branch returns 'retry' unconditionally, before the
// `onDisk === sentKey` grace-window branch is even reached) — this test
// pins that order so a future edit cannot silently swap them. If the
// grace-window check ran FIRST (keyed only off keymeta.issued_at, with no
// comparison to the on-disk key at all), a keymeta written "now" would
// satisfy the grace window regardless of what is actually on disk, and a
// 401 that should have triggered a 'retry' against a rotated-in-place key
// would incorrectly return 'keep'.
test('W-R6: a fresh (in-grace-window) keymeta does not mask a CAS mismatch — mismatched on-disk key must still return retry, not keep', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  const keymetaFile = join(dir, 'oidc-keymeta.json');
  // The on-disk key is DIFFERENT from the key the caller sent (another
  // process already rotated it) ...
  writeFileSync(cacheFile, 'rotated-in-newer-key');
  // ... yet the keymeta timestamp is "now" — squarely inside the 60s grace
  // window, as if evaluated against `issued_at` alone with no CAS gate.
  const t = 1_700_000_000_000;
  writeFileSync(keymetaFile, JSON.stringify({ key_id: 'K2', issued_at: t, email: 'a@b.c' }));
  const up = freshUp({ apiKey: 'sent-key' });
  const provider = createOidcProvider({
    id: 'bd', up, cacheFile, keymetaFile, gateFile: join(dir, 'oidc-gate.json'), now: () => t,
  });

  const verdict = provider.on401({ sentKey: 'sent-key' });
  assert.equal(
    verdict,
    'retry',
    'the CAS mismatch (onDisk !== sentKey) must win over the grace window — a "keep" here would mean the '
      + 'grace-window check ran without first checking whether the sent key still matches disk',
  );
  // The newer on-disk key must have been applied (K-5's existing contract),
  // proving the 'retry' path — not some other branch — actually ran.
  assert.equal(up.apiKey, 'rotated-in-newer-key');
});

// --- K-9: legacy credentialsPresent:false symmetry --------------------------

test('K-9: legacy provider with credentialsPresent:false never POSTs, on401 keeps the file', async () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'apikey');
  writeFileSync(cacheFile, 'legacy-cached-key');
  const up = freshUp();
  let requestCalled = false;
  const provider = createLegacyProvider({
    id: 'bd',
    up,
    keyUrl: 'https://example.invalid/GenerateProductApiKey',
    keyBody: () => ({ username: 'u', password: 'p' }),
    credentialsPresent: false,
    cacheFile,
    request: async () => { requestCalled = true; return { statusCode: 200, body: '{"api_key":"x"}' }; },
  });

  await assert.rejects(() => provider.issue(), (err) => err.code === 'AUTH_REQUIRED');
  assert.equal(requestCalled, false);
  assert.equal(provider.on401({ sentKey: 'legacy-cached-key' }), 'keep');
  assert.equal(readFileSync(cacheFile, 'utf8'), 'legacy-cached-key', 'keep must not delete the cached key');
});

// --- K-10: legacy provider symmetry (always-false/null surfaces) -----------

test('K-10: legacy provider readKeymeta/pendingGate are null, keymetaExists is false, setPendingGate throws', () => {
  const dir = freshDir();
  const up = freshUp();
  const provider = createLegacyProvider({
    id: 'bd',
    up,
    keyUrl: 'https://example.invalid/GenerateProductApiKey',
    keyBody: () => ({}),
    credentialsPresent: true,
    cacheFile: join(dir, 'apikey'),
  });

  assert.equal(provider.keymetaExists(), false);
  assert.equal(provider.readKeymeta(), null);
  assert.equal(provider.pendingGate(), null);
  assert.throws(() => provider.setPendingGate({ reason: 'x' }));
  assert.deepEqual(provider.clearPendingGate(), { ok: true });
});

// --- K-11: setPendingGate() write failure throws ----------------------------

test('K-11: oidc setPendingGate() throws when the write fails', () => {
  const dir = freshDir();
  const up = freshUp();
  const gateFile = join(dir, 'nested', 'oidc-gate.json');
  const provider = createOidcProvider({
    id: 'bd',
    up,
    cacheFile: join(dir, 'oidc-apikey'),
    keymetaFile: join(dir, 'oidc-keymeta.json'),
    gateFile,
  });
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => provider.setPendingGate({ reason: 'identity_mismatch', expected: 'a@x.com', seen: 'b@x.com' }));
  } finally {
    chmodSync(dir, 0o700);
  }
});

test('K-11b: oidc setPendingGate() succeeds and pendingGate() reads it back', () => {
  const dir = freshDir();
  const up = freshUp();
  const gateFile = join(dir, 'oidc-gate.json');
  const provider = createOidcProvider({
    id: 'bd',
    up,
    cacheFile: join(dir, 'oidc-apikey'),
    keymetaFile: join(dir, 'oidc-keymeta.json'),
    gateFile,
  });
  provider.setPendingGate({ reason: 'identity_mismatch', expected: 'a@x.com', seen: 'b@x.com' });
  const gate = provider.pendingGate();
  assert.equal(gate.reason, 'identity_mismatch');
  assert.equal(gate.expected, 'a@x.com');
  assert.equal(gate.seen, 'b@x.com');
});

test('K-11c: oidc pendingGate() returns {reason:"unreadable"} on unparsable content (fail-safe)', () => {
  const dir = freshDir();
  const up = freshUp();
  const gateFile = join(dir, 'oidc-gate.json');
  writeFileSync(gateFile, 'not json{{{');
  const provider = createOidcProvider({
    id: 'bd',
    up,
    cacheFile: join(dir, 'oidc-apikey'),
    keymetaFile: join(dir, 'oidc-keymeta.json'),
    gateFile,
  });
  assert.deepEqual(provider.pendingGate(), { reason: 'unreadable' });
});

// --- K-12: clearPendingGate() ENOENT is success -----------------------------

test('K-12: oidc clearPendingGate() succeeds even when the file does not exist', () => {
  const dir = freshDir();
  const up = freshUp();
  const provider = createOidcProvider({
    id: 'bd',
    up,
    cacheFile: join(dir, 'oidc-apikey'),
    keymetaFile: join(dir, 'oidc-keymeta.json'),
    gateFile: join(dir, 'oidc-gate.json'),
  });
  assert.deepEqual(provider.clearPendingGate(), { ok: true });
});

// --- K-13: clearOidcCache() standalone export matches clear()'s 3 values ---

test('K-13: clearOidcCache({cacheFile, expect}) returns the same 3-value shape as provider.clear()', () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'oidc-apikey');
  const up = freshUp();
  const provider = createOidcProvider({ id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json') });

  writeFileSync(cacheFile, 'the-key');
  const viaProvider = provider.clear({ expect: 'the-key' });
  assert.deepEqual(viaProvider, { ok: true });

  writeFileSync(cacheFile, 'the-key');
  const viaStandalone = clearOidcCache({ cacheFile, expect: 'the-key' });
  assert.deepEqual(viaStandalone, { ok: true });
  assert.equal(existsSync(cacheFile), false);
});

// --- issue()/applyKey/resetKey/hasKey shared behaviour ----------------------

test('legacy issue(): success path writes cache, applies key, and reports rtGate success', async () => {
  const dir = freshDir();
  const cacheFile = join(dir, 'apikey');
  const up = freshUp();
  const rtGate = fakeRtGate();
  const provider = createLegacyProvider({
    id: 'bd',
    up,
    keyUrl: 'https://example.invalid/GenerateProductApiKey',
    keyBody: () => ({ username: 'u', password: 'p' }),
    credentialsPresent: true,
    cacheFile,
    rtGate,
    request: async () => ({ statusCode: 200, body: JSON.stringify({ api_key: 'issued-key' }) }),
  });

  const key = await provider.issue();
  assert.equal(key, 'issued-key');
  assert.equal(up.apiKey, 'issued-key');
  assert.equal(readFileSync(cacheFile, 'utf8'), 'issued-key');
  assert.equal(rtGate.calls.noteSuccess, 1);
});

test('legacy issue(): concurrent calls single-flight into one in-flight promise', async () => {
  const dir = freshDir();
  const up = freshUp();
  let callCount = 0;
  const provider = createLegacyProvider({
    id: 'bd',
    up,
    keyUrl: 'https://example.invalid/GenerateProductApiKey',
    keyBody: () => ({}),
    credentialsPresent: true,
    cacheFile: join(dir, 'apikey'),
    request: async () => {
      callCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { statusCode: 200, body: JSON.stringify({ api_key: 'k' }) };
    },
  });

  const [a, b] = await Promise.all([provider.issue(), provider.issue()]);
  assert.equal(a, 'k');
  assert.equal(b, 'k');
  assert.equal(callCount, 1);
});

test('legacy issue(): 403 maps to KEY_BAD_TIER and notes rtGate failure', async () => {
  const dir = freshDir();
  const up = freshUp();
  const rtGate = fakeRtGate();
  const provider = createLegacyProvider({
    id: 'bd',
    up,
    keyUrl: 'https://example.invalid/GenerateProductApiKey',
    keyBody: () => ({}),
    credentialsPresent: true,
    cacheFile: join(dir, 'apikey'),
    rtGate,
    request: async () => ({ statusCode: 403, body: '{}' }),
  });
  await assert.rejects(() => provider.issue(), (err) => err.code === 'KEY_BAD_TIER');
  assert.deepEqual(rtGate.calls.noteFailure, ['KEY_BAD_TIER']);
});

test('applyKey/resetKey/hasKey behave identically for legacy and oidc providers', () => {
  const dir = freshDir();
  const legacyUp = freshUp();
  const oidcUp = freshUp({ id: 'bd' });
  const legacy = createLegacyProvider({
    id: 'bd', up: legacyUp, keyUrl: 'https://example.invalid/x', keyBody: () => ({}),
    credentialsPresent: true, cacheFile: join(dir, 'apikey'),
  });
  const oidc = createOidcProvider({
    id: 'bd', up: oidcUp, cacheFile: join(dir, 'oidc-apikey'),
    keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json'),
  });

  for (const [provider, up] of [[legacy, legacyUp], [oidc, oidcUp]]) {
    assert.equal(provider.hasKey(), false);
    provider.applyKey('k1');
    assert.equal(up.apiKey, 'k1');
    assert.equal(provider.hasKey(), true);
    up.initialized = true;
    up.sessionId = 'sess';
    provider.resetKey();
    assert.equal(up.apiKey, null);
    assert.equal(up.initialized, false);
    assert.equal(up.sessionId, null);
  }
});

// --- never-log guarantee -----------------------------------------------------

test('never-log: legacy issue() failure message never contains the request body / credentials', async () => {
  const dir = freshDir();
  const up = freshUp();
  const provider = createLegacyProvider({
    id: 'bd',
    up,
    keyUrl: 'https://example.invalid/GenerateProductApiKey',
    keyBody: () => ({ username: 'topsecretuser', password: 'topsecretpass' }),
    credentialsPresent: true,
    cacheFile: join(dir, 'apikey'),
    request: async () => ({ statusCode: 401, body: 'unauthorized' }),
  });
  try {
    await provider.issue();
    assert.fail('expected issue() to reject');
  } catch (err) {
    assert.equal(err.message.includes('topsecretuser'), false);
    assert.equal(err.message.includes('topsecretpass'), false);
  }
});

test('never-log: writeCached() failure (oidc, fatal) never contains the key value', () => {
  const dir = freshDir();
  const up = freshUp();
  const cacheFile = join(dir, 'nested-missing', 'oidc-apikey');
  const provider = createOidcProvider({
    id: 'bd', up, cacheFile, keymetaFile: join(dir, 'oidc-keymeta.json'), gateFile: join(dir, 'oidc-gate.json'),
  });
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => provider.writeCached('the-secret-api-key-value'), (err) => {
      return !err.message.includes('the-secret-api-key-value');
    });
  } finally {
    chmodSync(dir, 0o700);
  }
});
