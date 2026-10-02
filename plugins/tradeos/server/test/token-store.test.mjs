import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, unlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTokenStore, bumpEpochFile } from '../token-store.js';

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'tradeos-token-store-'));
}

function epochPath(dir) {
  return join(dir, 'oidc-epoch');
}

function makeClock(startMs = 1_000_000) {
  let t = startMs;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function beginArgs(overrides = {}) {
  return {
    accessToken: 'tok-abc',
    expiresIn: 300,
    sub: 'sub-1',
    email: 'user@example.com',
    consented: true,
    ...overrides,
  };
}

// --- S-1 / S-2 / S-3 / S-4: prepare() epoch generation ----------------------

test('S-1: prepare() creates the epoch file with wx when absent', async () => {
  const dir = freshDir();
  assert.equal(existsSync(epochPath(dir)), false);
  const store = createTokenStore({ dir });
  await store.prepare();
  assert.equal(existsSync(epochPath(dir)), true);
  const content = readFileSync(epochPath(dir), 'utf8');
  assert.ok(content.length > 0);
});

test('S-2: prepare() rebuilds once when the epoch file is 0 byte after retries', async () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), '');
  const store = createTokenStore({ dir });
  await store.prepare();
  const content = readFileSync(epochPath(dir), 'utf8');
  assert.ok(content.length > 0, 'epoch file should be non-empty after rebuild');
});

test('S-3: prepare() rebuild racing an EEXIST reads the existing content instead of failing', async () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), ''); // will trigger the 3-retry path, then rebuild
  const store = createTokenStore({ dir });
  // Simulate a concurrent writer winning the rebuild race by pre-seeding a
  // valid value right as prepare() is about to run — prepare() should not
  // report EEXIST-on-rebuild as a failure (W49). We approximate this by just
  // asserting prepare() still succeeds even though the file existed (empty)
  // going in, which already exercises the wx-EEXIST-then-read branch on the
  // *first* create attempt.
  await assert.doesNotReject(() => store.prepare());
  assert.ok(readFileSync(epochPath(dir), 'utf8').length > 0);
});

test('S-4: prepare() throws PREPARE_FAILED when the directory cannot be written to', async () => {
  const dir = freshDir();
  const store = createTokenStore({ dir });
  // Make the directory read-only so both the initial wx create AND any
  // rebuild attempt fail with EACCES.
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(() => store.prepare(), (err) => err.code === 'PREPARE_FAILED');
  } finally {
    chmodSync(dir, 0o700); // restore so mkdtemp cleanup / other tests are unaffected
  }
});

// --- S-5 / S-6 / S-7: begin() baseline rules --------------------------------

test('S-5: begin() throws BASELINE_UNAVAILABLE when epoch file is missing (does not recreate)', () => {
  const dir = freshDir();
  const store = createTokenStore({ dir });
  assert.equal(existsSync(epochPath(dir)), false);
  assert.throws(() => store.begin(beginArgs()), (err) => err.code === 'BASELINE_UNAVAILABLE');
  assert.equal(existsSync(epochPath(dir)), false, 'begin() must not create the epoch file');
});

test('S-5b: begin() throws BASELINE_UNAVAILABLE when epoch file is 0 byte (does not recreate)', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), '');
  const store = createTokenStore({ dir });
  assert.throws(() => store.begin(beginArgs()), (err) => err.code === 'BASELINE_UNAVAILABLE');
  assert.equal(readFileSync(epochPath(dir), 'utf8'), '', 'begin() must not rewrite the epoch file');
});

test('S-6: begin() throws IN_PROGRESS when current() is non-null and within deadline', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const clock = makeClock();
  const store = createTokenStore({ dir, now: clock.now });
  store.begin(beginArgs());
  assert.throws(() => store.begin(beginArgs()), (err) => err.code === 'IN_PROGRESS');
});

test('S-7: begin() auto-ends a stale (deadline-exceeded) record and continues', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const clock = makeClock();
  const store = createTokenStore({ dir, now: clock.now });
  const first = store.begin(beginArgs({ expiresIn: 90 })); // deadline = clamp(60,...) = 60s
  clock.advance(61_000);
  assert.equal(store.remaining(first) <= 0, true);
  const second = store.begin(beginArgs());
  assert.notEqual(second, first);
  assert.equal(store.current(), second);
});

// --- S-8 / S-9: peek / take -------------------------------------------------

// 🔴 0.7.0 (D-9 ② / R2 N1): single-use is per purpose. The 0.6.0 assertion
// "peek() after take() throws" now holds only once BOTH purposes are spent.
test('S-8: take() is once per purpose; the token is dropped only after bt AND rt are taken', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  const token = store.take(attempt); // default purpose = 'bt'
  assert.equal(token, 'tok-abc');
  assert.throws(() => store.take(attempt), (e) => e.code === 'DISCARDED', 'a second bt take is refused');
  assert.throws(() => store.take(attempt, 'bt'), (e) => e.code === 'DISCARDED');
  assert.equal(store.peek(attempt), 'tok-abc', 'the RT stage still has a Bearer after the BT take');
  assert.equal(store.take(attempt, 'rt'), 'tok-abc', 'rt gets its own single take');
  assert.throws(() => store.take(attempt, 'rt'), (e) => e.code === 'DISCARDED', 'a second rt take is refused');
  assert.throws(() => store.peek(attempt), 'both purposes spent: the token is gone');
  assert.equal(store.tokenTakenFor(attempt, 'bt'), true);
  assert.equal(store.tokenTakenFor(attempt, 'rt'), true);
});

test('S-8b: rt may be taken first; bt then still gets exactly one take', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  assert.equal(store.take(attempt, 'rt'), 'tok-abc');
  assert.equal(store.take(attempt, 'bt'), 'tok-abc');
  assert.throws(() => store.take(attempt, 'bt'), (e) => e.code === 'DISCARDED');
});

test('S-8c: an unknown purpose is refused and does not consume anything', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  assert.throws(() => store.take(attempt, 'xx'), (e) => e.code === 'BAD_PURPOSE');
  assert.equal(store.take(attempt, 'bt'), 'tok-abc');
});

test('S-8d: the shared deadline also bounds the rt take (EXPIRED after the attempt deadline)', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  let t = 1_000_000;
  const store = createTokenStore({ dir, now: () => t });
  const attempt = store.begin(beginArgs({ expiresIn: 90 }));
  store.take(attempt, 'bt');
  t += 61_000;
  assert.throws(() => store.take(attempt, 'rt'), (e) => e.code === 'EXPIRED');
});

test('S-8e: discardToken() after a bt take also kills the rt purpose', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  store.take(attempt, 'bt');
  store.discardToken(attempt);
  assert.throws(() => store.take(attempt, 'rt'), (e) => e.code === 'DISCARDED');
});

test('S-9: matchesBaseline() still works after take()', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  store.take(attempt);
  assert.equal(store.matchesBaseline(attempt), true);
  // and it correctly flips to false when another process rewrites the file
  writeFileSync(epochPath(dir), 'epoch-v2');
  assert.equal(store.matchesBaseline(attempt), false);
});

// --- S-10: discardToken() must not touch the epoch --------------------------

test('S-10: discardToken() changes neither the in-memory counter nor the epoch file', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  store.discardToken(attempt);
  assert.equal(readFileSync(epochPath(dir), 'utf8'), 'epoch-v1');
  // matchesBaseline is still true (counter/file both unchanged) even though
  // the token itself is gone.
  assert.equal(store.matchesBaseline(attempt), true);
  assert.throws(() => store.peek(attempt));
});

// --- S-11 / S-12: endAttempt idempotency ------------------------------------

test('S-11: endAttempt() called twice is a no-op the second time', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  store.endAttempt(attempt);
  assert.equal(store.current(), null);
  assert.doesNotThrow(() => store.endAttempt(attempt));
});

test('S-12: matchesBaseline() on an ended record returns false, never throws', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  store.endAttempt(attempt);
  assert.equal(store.matchesBaseline(attempt), false);
});

// --- S-13 / S-14: invalidate() order and failure handling -------------------

test('S-13: invalidate() bumps the epoch, increments the counter, discards the token, and ends the attempt', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  const before = readFileSync(epochPath(dir), 'utf8');
  const result = store.invalidate();
  assert.equal(result.ok, true);
  assert.notEqual(readFileSync(epochPath(dir), 'utf8'), before);
  assert.equal(store.current(), null);
  assert.equal(attempt.ended, true);
  assert.throws(() => store.peek(attempt)); // token discarded
});

test('S-14: invalidate() returns {ok:false, fileError} when the epoch write fails, but still runs steps 2-4', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());

  // Make the directory read-only so the tmp+rename write in step ① fails.
  chmodSync(dir, 0o500);
  let result;
  try {
    result = store.invalidate();
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(result.ok, false);
  assert.ok(result.fileError);
  // ②③④⑤ still ran: attempt ended, token gone, current() cleared.
  assert.equal(store.current(), null);
  assert.equal(attempt.ended, true);
});

// --- S-15: read failures during matching are always "mismatch" -------------

test('S-15: matchesBaseline() treats missing/unreadable/empty epoch file as mismatch', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  assert.equal(store.matchesBaseline(attempt), true);

  writeFileSync(epochPath(dir), ''); // empty
  assert.equal(store.matchesBaseline(attempt), false);

  // Missing entirely.
  const dir2 = freshDir();
  writeFileSync(epochPath(dir2), 'epoch-v1');
  const store2 = createTokenStore({ dir: dir2 });
  const attempt2 = store2.begin(beginArgs());
  unlinkSync(epochPath(dir2));
  assert.equal(store2.matchesBaseline(attempt2), false);
});

// --- S-16: deadline clamp + counter/file untouched on expiry ---------------

test('S-16: deadline clamps into [60s, 300s] and expiry does not touch counter or file', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const clock = makeClock();
  const store = createTokenStore({ dir, now: clock.now });

  const low = store.begin(beginArgs({ expiresIn: 10 })); // 10-30 < 0 -> clamp to 60s
  assert.equal(store.remaining(low), 60_000);
  store.discardToken(low);
  store.endAttempt(low);

  const high = store.begin(beginArgs({ expiresIn: 3600 })); // 3600-30 -> clamp to 300s
  assert.equal(store.remaining(high), 300_000);

  const before = readFileSync(epochPath(dir), 'utf8');
  clock.advance(300_001);
  assert.ok(store.remaining(high) <= 0);
  assert.equal(readFileSync(epochPath(dir), 'utf8'), before, 'expiry must not touch the epoch file');
});

// --- S-17 / S-18 / S-19: discard reason + cross-process fallback -----------

test('S-17: noteDiscard() after this process\'s own invalidate() reports reason "self"', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  store.invalidate(); // bumps our own counter
  const { reason } = store.noteDiscard(attempt, { keyId: 'k1' });
  assert.equal(reason, 'self');
});

test('S-18: noteDiscard() after only the epoch *file* changed (another process) reports reason "other"', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  const attempt = store.begin(beginArgs());
  // Simulate another process's logout: file changes, our in-process counter
  // does not move.
  writeFileSync(epochPath(dir), 'epoch-v2-from-other-process');
  const { reason } = store.noteDiscard(attempt, { keyId: 'k1' });
  assert.equal(reason, 'other');
});

test('S-19: lastDiscard() prefers memory, falls back to keymeta.json across processes', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  assert.equal(store.lastDiscard(), null);

  // No in-memory record yet -> fall back to keymeta file.
  writeFileSync(
    join(dir, 'oidc-keymeta.json'),
    JSON.stringify({ key_id: 'k9', discarded_at: '2026-09-11T00:00:00.000Z', discard_reason: 'other' }),
  );
  const fromFile = store.lastDiscard();
  assert.deepEqual(fromFile, { at: '2026-09-11T00:00:00.000Z', reason: 'other', keyId: 'k9' });

  // In-memory record takes priority once set.
  const attempt = store.begin(beginArgs());
  store.noteDiscard(attempt, { keyId: 'kmem' });
  const fromMem = store.lastDiscard();
  assert.equal(fromMem.keyId, 'kmem');
});

// --- S-20: auth-failure memory clearing -------------------------------------

test('S-20: lastAuthFailure() is cleared by clearAuthFailure() but not by endAttempt()', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  store.noteAuthFailure({ code: 'key_state_changed', at: '2026-09-11T00:00:00.000Z' });
  assert.deepEqual(store.lastAuthFailure(), { code: 'key_state_changed', at: '2026-09-11T00:00:00.000Z' });

  const attempt = store.begin(beginArgs());
  store.endAttempt(attempt);
  assert.notEqual(store.lastAuthFailure(), null, 'endAttempt() must not clear auth-failure memory (W158)');

  store.clearAuthFailure();
  assert.equal(store.lastAuthFailure(), null);
});

test('S-20b: invalidate() also clears lastAuthFailure()', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const store = createTokenStore({ dir });
  store.noteAuthFailure({ code: 'key_state_changed', at: '2026-09-11T00:00:00.000Z' });
  store.invalidate();
  assert.equal(store.lastAuthFailure(), null);
});

// --- S-21: bumpEpochFile() module export ------------------------------------

test('S-21: bumpEpochFile({dir}) creates a 0600 file inside dir, and matches invalidate()\'s step 1', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  const result = bumpEpochFile({ dir });
  assert.equal(result.ok, true);
  const content = readFileSync(epochPath(dir), 'utf8');
  assert.notEqual(content, 'epoch-v1');
  assert.ok(content.length > 0);
  const mode = statSync(epochPath(dir)).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('S-21b: bumpEpochFile({dir}) reports {ok:false, error} when the write fails', () => {
  const dir = freshDir();
  writeFileSync(epochPath(dir), 'epoch-v1');
  chmodSync(dir, 0o500);
  let result;
  try {
    result = bumpEpochFile({ dir });
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(result.ok, false);
  assert.ok(result.error);
});

// --- never-log guarantee -----------------------------------------------------

test('never-log: thrown errors never contain the access_token value', () => {
  const dir = freshDir();
  const store = createTokenStore({ dir });
  const secret = 'super-secret-access-token-value';
  try {
    store.begin(beginArgs({ accessToken: secret }));
    assert.fail('expected begin() to throw BASELINE_UNAVAILABLE');
  } catch (err) {
    assert.equal(err.message.includes(secret), false);
    assert.equal(JSON.stringify(err).includes(secret), false);
  }
});
