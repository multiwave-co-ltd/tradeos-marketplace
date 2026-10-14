// token-store.js — OIDC login epoch / attempt-record / discard-and-auth-failure memory.
//
// This module is a security boundary: it is the single place that decides
// whether an in-flight OIDC access_token is still "ours" to use. See
// .steering/2026-09-09_mcp-client-tradeos-oidc-auth/impl-blueprint.md §2.7 /
// §3.1 / §3.2 (this module's export face and file contract) and
// docs/proposals/mcp-client-tradeos-oidc-auth-spec.md §4.1 "login epoch" for
// the why. Do not change the export names.
//
// 🔴 Never write the access_token itself to stderr, into an Error message, or
// into anything JSON.stringify-able that could leak into a tool response or a
// log line. `peek()` / `take()` are the only ways to read it back out.
//
// env: none — this module never reads process.env (D-10 / A-64 / W-A28: env is
// read by index.js only).

import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  chmodSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';

const EPOCH_FILE_NAME = 'oidc-epoch';
const KEYMETA_FILE_NAME = 'oidc-keymeta.json';

// clamp(expires_in - 30s, 60s, 300s) — see blueprint §2.7 `attempt.deadline`.
const DEADLINE_MIN_MS = 60_000;
const DEADLINE_MAX_MS = 300_000;
const DEADLINE_SAFETY_MARGIN_MS = 30_000;

// 0.7.0: the purposes an access_token may be spent on, once each (D-9 ②).
const TAKE_PURPOSES = ['bt', 'rt'];

class TokenStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TokenStoreError';
    this.code = code;
  }
}

function randomHex(bytes) {
  return randomBytes(bytes).toString('hex');
}

function epochPath(dir) {
  return join(dir, EPOCH_FILE_NAME);
}

function keymetaPath(dir) {
  return join(dir, KEYMETA_FILE_NAME);
}

function ensureDir(dir) {
  // 🔴 Only applies `mode` when actually creating the directory — mkdirSync
  // is a no-op on an already-existing dir and must NOT reset its permission
  // bits. An explicit `chmodSync(dir, 0o700)` here would silently override a
  // directory an operator (or a test) deliberately locked down, since chmod
  // succeeds for the owner regardless of the directory's current mode.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// tmp + rename inside `dir`, mode 0600. Failed tmp files are always unlinked
// (§3.1: "すべての tmp ファイルは ~/.tradeos/ 内に置き、失敗時も必ず unlink する").
function writeEpochAtomic(dir) {
  ensureDir(dir);
  const path = epochPath(dir);
  const tmp = join(dir, `.${EPOCH_FILE_NAME}.tmp-${process.pid}-${randomHex(4)}`);
  const value = randomHex(16);
  try {
    writeFileSync(tmp, value, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best-effort
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // best-effort cleanup only
    }
    throw err;
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort
  }
  return value;
}

function bumpEpochInternal(dir) {
  try {
    writeEpochAtomic(dir);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// 🔴 module-level export (A-121 / W-A80). `invalidate()` ① calls the exact
// same code path via this function so the two never drift apart (S-21).
export function bumpEpochFile({ dir }) {
  return bumpEpochInternal(dir);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Read once; return '' on any failure (missing / unreadable / 0 byte). Never
// throws — callers decide what "unreadable" means in context.
function readEpochOnce(path) {
  try {
    const content = readFileSync(path, 'utf8');
    return content || '';
  } catch {
    return '';
  }
}

async function readEpochRetrying(path, times, delayMs) {
  for (let i = 0; i < times; i += 1) {
    const content = readEpochOnce(path);
    if (content) return content;
    if (i < times - 1) await sleep(delayMs);
  }
  return '';
}

function clampDeadlineMs(expiresIn) {
  const secs = Number(expiresIn);
  const baseMs = (Number.isFinite(secs) ? secs * 1000 : 0) - DEADLINE_SAFETY_MARGIN_MS;
  return Math.min(DEADLINE_MAX_MS, Math.max(DEADLINE_MIN_MS, baseMs));
}

export function createTokenStore({ dir, now = Date.now }) {
  // §2.7 内部状態: プロセス内カウンタ（進めるのは invalidate() だけ）+ 現在の attempt
  // レコード + discard / auth-failure のプロセス内メモリ。
  let counter = 0;
  let currentAttempt = null;
  let lastDiscardMem = null;
  let lastAuthFailMem = null;

  function remaining(attempt) {
    return attempt.deadline - now();
  }

  function endAttempt(attempt) {
    if (!attempt) return;
    if (attempt.ended) return; // 🔴 idempotent (S-11 / A-92 / P-35)
    attempt.ended = true;
    if (currentAttempt === attempt) currentAttempt = null;
  }

  function matchesBaseline(attempt) {
    // 🔴 fail-safe: an ended record is never "matches" but also never throws
    // (S-12 / A-92 / P-35).
    if (!attempt || attempt.ended) return false;
    if (attempt.counter !== counter) return false;
    const fileValue = readEpochOnce(epochPath(dir));
    if (!fileValue) return false; // read failure / missing / empty => mismatch
    return fileValue === attempt.epochFileValue;
  }

  function assertLive(attempt) {
    if (!attempt || attempt.ended) {
      throw new TokenStoreError('ENDED', 'login attempt has already ended');
    }
    if (attempt.accessToken == null) {
      throw new TokenStoreError('DISCARDED', 'access_token has already been discarded');
    }
    if (remaining(attempt) <= 0) {
      throw new TokenStoreError('EXPIRED', 'login attempt deadline has passed');
    }
  }

  // 🔴 R-H1 (impl Phase B Round 1): the return value is a BASELINE
  // ({counter, epochFileValue}) taken at prepare() time, shaped exactly like
  // the fields matchesBaseline() reads off an `attempt` object. This lets
  // login-flow.js pass `shouldContinue: () => matchesBaseline(baseline)` into
  // oidc.js's pollDevice()/waitForToken() BEFORE a real `attempt` exists (that
  // only comes into being once a token is obtained — see token-store.js's
  // begin()) — closing the gap where a logout during IdP wait/polling was
  // never observed because `shouldContinue` was hardcoded to `() => true`.
  async function prepare() {
    ensureDir(dir);
    const path = epochPath(dir);

    try {
      writeFileSync(path, randomHex(16), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw new TokenStoreError('PREPARE_FAILED', `cannot create epoch file: ${err.message}`);
      }
      // EEXIST => someone else already created it; fall through to read it.
    }

    let content = await readEpochRetrying(path, 3, 10);
    if (content) return { counter, epochFileValue: content };

    // 0 byte / unreadable after 3 retries => rebuild once (§3.1 epoch generation rule).
    try {
      unlinkSync(path);
    } catch {
      // best-effort; the file may already be gone.
    }
    try {
      writeFileSync(path, randomHex(16), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw new TokenStoreError('PREPARE_FAILED', `cannot rebuild epoch file: ${err.message}`);
      }
      // EEXIST on rebuild => not a failure; read whatever is there now (W49).
    }

    content = await readEpochRetrying(path, 1, 0);
    if (!content) {
      throw new TokenStoreError('PREPARE_FAILED', 'epoch file unreadable after rebuild');
    }
    return { counter, epochFileValue: content };
  }

  function begin({ accessToken, expiresIn, sub, email, consented }) {
    if (currentAttempt && !currentAttempt.ended) {
      if (remaining(currentAttempt) > 0) {
        throw new TokenStoreError('IN_PROGRESS', 'a login attempt is already in progress');
      }
      // Stale record left behind (defensive double layer — S-7 / A-91 / R-W60).
      endAttempt(currentAttempt);
    }

    // 🔴 W65: begin() never recreates the epoch file. Missing / 0 byte aborts
    // the whole login (⑯ at the login-flow layer).
    const epochFileValue = readEpochOnce(epochPath(dir));
    if (!epochFileValue) {
      throw new TokenStoreError(
        'BASELINE_UNAVAILABLE',
        'epoch file is missing or empty; aborting login',
      );
    }

    const attempt = {
      counter,
      epochFileValue,
      deadline: now() + clampDeadlineMs(expiresIn),
      tokenTaken: false,
      takenPurposes: [],
      consented: !!consented,
      ended: false,
      accessToken,
      snapshot: null,
      sub,
      email,
    };
    currentAttempt = attempt;
    return attempt;
  }

  function peek(attempt) {
    assertLive(attempt);
    return attempt.accessToken;
  }

  // 🔴 0.7.0 (spec D-7 注記 / D-9 ② / レビュー R2 N1): single-use is now "once
  // per PURPOSE" — `take(attempt, 'bt')` and `take(attempt, 'rt')` are each
  // allowed exactly once; a second take for the same purpose throws
  // DISCARDED. The token string itself is only dropped once EVERY purpose has
  // been taken (or discardToken() / invalidate() / endAttempt runs), so the
  // RT stage that follows a successful BT #7b in the same attempt still has a
  // Bearer for its GET / POST. The deadline stays shared by the whole attempt
  // (assertLive checks it on every peek / take). A missing purpose means
  // 'bt' (the 0.6.0 call shape).
  function take(attempt, purpose = 'bt') {
    if (!TAKE_PURPOSES.includes(purpose)) {
      throw new TokenStoreError('BAD_PURPOSE', `unknown token purpose: ${String(purpose)}`);
    }
    assertLive(attempt);
    if (!attempt.takenPurposes) attempt.takenPurposes = [];
    if (attempt.takenPurposes.includes(purpose)) {
      throw new TokenStoreError('DISCARDED', `access_token has already been used for ${purpose}`);
    }
    attempt.takenPurposes.push(purpose);
    attempt.tokenTaken = true;
    const token = attempt.accessToken;
    if (TAKE_PURPOSES.every((p) => attempt.takenPurposes.includes(p))) {
      attempt.accessToken = null; // every purpose spent: drop the token string
    }
    return token;
  }

  function tokenTakenFor(attempt, purpose) {
    return !!(attempt && attempt.takenPurposes && attempt.takenPurposes.includes(purpose));
  }

  function discardToken(attempt) {
    if (!attempt) return;
    // 🔴 discards the token string only. Never touches the epoch (A-89 (2)).
    attempt.accessToken = null;
  }

  function snapshotKeys(attempt, list) {
    if (!attempt) return;
    attempt.snapshot = list;
  }

  function getSnapshot(attempt) {
    if (!attempt) return null;
    return attempt.snapshot ?? null;
  }

  function invalidate() {
    const stepOne = bumpEpochFile({ dir }); // ① — same code path as the module export (S-21)
    // 🔴 ②〜④ always run even if ① failed, so this process's own logout is
    // still effective (§3.2).
    counter += 1; // ② — the only place counter advances (A-93 / W50)
    if (currentAttempt && !currentAttempt.ended) {
      currentAttempt.accessToken = null; // ③ — token discard only
    }
    // ④ — no state to flip here: other loops observe the mismatch themselves
    // via matchesBaseline() (token-store never calls back into login-flow).
    endAttempt(currentAttempt); // ⑤
    lastAuthFailMem = null; // invalidate() also clears the auth-failure memory
    if (stepOne.ok) return { ok: true };
    return { ok: false, fileError: stepOne.error };
  }

  function current() {
    return currentAttempt;
  }

  function epochFileExists() {
    try {
      readFileSync(epochPath(dir));
      return true;
    } catch {
      return false;
    }
  }

  // 🔴 reason is decided by the store, not the caller (W41): if our own
  // in-process counter has moved past the attempt's baseline, this process
  // itself invalidated (logout) — 'self'. Otherwise only the file changed,
  // meaning some other process did it — 'other'.
  // 0.7.0 残差 W3: exported on its own (no side effect — unlike noteDiscard it
  // records nothing) so the RT discard record can carry the same reason
  // without touching the BT discard memory shown by auth_status.
  function discardReason(attempt) {
    return attempt && attempt.counter !== counter ? 'self' : 'other';
  }

  function noteDiscard(attempt, { keyId } = {}) {
    const reason = discardReason(attempt);
    const at = new Date(now()).toISOString();
    const rec = { at, reason, keyId: keyId ?? null };
    // 🔴 W-R4: a keyId-less call (login-flow.js's abortDiscarded() — a
    // generic baseline-mismatch path with no specific key in hand) must not
    // clobber an EARLIER record that DID name the actual orphaned key.
    // lastDiscard() is the only place that key_id surfaces (auth_status /
    // logout guidance); silently overwriting it with `keyId: null` makes a
    // real orphaned-key incident unrecoverable from memory for the rest of
    // the process's life. Only replace the remembered record when this call
    // itself carries a keyId, or nothing worth keeping is there yet.
    if (rec.keyId != null || !lastDiscardMem || lastDiscardMem.keyId == null) {
      lastDiscardMem = rec;
    }
    return { at, reason };
  }

  function lastDiscard() {
    if (lastDiscardMem) return lastDiscardMem;
    // Cross-process fallback: read the keymeta file that login-flow.js wrote
    // (§2.7 lastDiscard(): "メモリ優先・無ければ keymeta").
    try {
      const raw = readFileSync(keymetaPath(dir), 'utf8');
      const meta = JSON.parse(raw);
      if (meta && meta.discarded_at) {
        return {
          at: meta.discarded_at,
          reason: meta.discard_reason ?? null,
          keyId: meta.key_id ?? null,
        };
      }
    } catch {
      // no keymeta / unreadable / unparsable => no discard record
    }
    return null;
  }

  function noteAuthFailure({ code, at }) {
    // 🔴 process-memory only — never persisted to disk (W154: kept out of
    // the discard record too, to avoid a double-display).
    lastAuthFailMem = { code, at };
  }

  function lastAuthFailure() {
    return lastAuthFailMem;
  }

  function clearAuthFailure() {
    // 🔴 only the `done` response path should call this (W158) — endAttempt()
    // deliberately does not, since it has no success/failure signal of its own.
    lastAuthFailMem = null;
  }

  return {
    prepare,
    begin,
    matchesBaseline,
    peek,
    take,
    tokenTakenFor,
    discardToken,
    snapshotKeys,
    getSnapshot,
    remaining,
    invalidate,
    endAttempt,
    current,
    epochFileExists,
    discardReason,
    noteDiscard,
    lastDiscard,
    noteAuthFailure,
    lastAuthFailure,
    clearAuthFailure,
  };
}
