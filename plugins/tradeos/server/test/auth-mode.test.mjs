import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideMode } from '../auth-mode.js';

// M-1: both present -> legacy
test('M-1: username+password both present -> legacy', () => {
  const r = decideMode({ username: 'u', password: 'p', oidcCacheExists: false, legacyCacheExists: false });
  assert.equal(r.mode, 'legacy');
  assert.ok(!r.error);
});

// M-2: exactly one present -> error
test('M-2: only username present -> error (no committed mode)', () => {
  const r = decideMode({ username: 'u', password: '', oidcCacheExists: false, legacyCacheExists: false });
  assert.ok(r.error);
});
test('M-2b: only password present -> error', () => {
  const r = decideMode({ username: '', password: 'p', oidcCacheExists: false, legacyCacheExists: false });
  assert.ok(r.error);
});

// M-3: undefined, undefined -> does not throw, treated as empty
test('M-3: undefined/undefined does not throw and is treated as empty', () => {
  assert.doesNotThrow(() => decideMode({ oidcCacheExists: false, legacyCacheExists: false }));
  const r = decideMode({ oidcCacheExists: false, legacyCacheExists: false });
  assert.equal(r.mode, 'oidc');
  assert.equal(r.modeSource, 'none');
});

// M-4: ('${...}', real value) -> placeholder normalizes to empty, falls into "one present" error branch
test('M-4: username is unexpanded placeholder, password real -> config-error branch', () => {
  const r = decideMode({ username: '${ITRADE_USER}', password: 'realpass', oidcCacheExists: false, legacyCacheExists: false });
  assert.ok(r.error, 'placeholder username + real password must fall to the error branch, not silently pick a mode');
  assert.equal(r.placeholderUnexpanded, true);
});

// M-5: both placeholders -> both treated empty -> OIDC/legacy-cache branch, placeholderUnexpanded true
test('M-5: both unexpanded placeholders -> both empty -> cache branch with placeholderUnexpanded true', () => {
  const r = decideMode({ username: '${A}', password: '${B}', oidcCacheExists: true, legacyCacheExists: false });
  assert.equal(r.mode, 'oidc');
  assert.equal(r.modeSource, 'oidc-cache');
  assert.equal(r.placeholderUnexpanded, true);
});

// M-6: both empty, oidcCacheExists true -> oidc/oidc-cache
test('M-6: both empty, oidcCacheExists -> oidc/oidc-cache', () => {
  const r = decideMode({ username: '', password: '', oidcCacheExists: true, legacyCacheExists: false });
  assert.equal(r.mode, 'oidc');
  assert.equal(r.modeSource, 'oidc-cache');
});

// M-7: both empty, only legacyCacheExists -> legacy/legacy-cache
test('M-7: both empty, only legacyCacheExists -> legacy/legacy-cache', () => {
  const r = decideMode({ username: '', password: '', oidcCacheExists: false, legacyCacheExists: true });
  assert.equal(r.mode, 'legacy');
  assert.equal(r.modeSource, 'legacy-cache');
});

// M-8: both empty, both caches exist -> OIDC wins (A-105 / A-106)
test('M-8: both empty, both caches exist -> OIDC is prioritized', () => {
  const r = decideMode({ username: '', password: '', oidcCacheExists: true, legacyCacheExists: true });
  assert.equal(r.mode, 'oidc');
  assert.equal(r.modeSource, 'oidc-cache');
});

// M-9: both empty, neither cache -> oidc/none (default)
test('M-9: both empty, no caches -> oidc/none (default)', () => {
  const r = decideMode({ username: '', password: '', oidcCacheExists: false, legacyCacheExists: false });
  assert.equal(r.mode, 'oidc');
  assert.equal(r.modeSource, 'none');
});

// Whitespace-only counts as empty (trim step)
test('whitespace-only username/password count as empty after trim', () => {
  const r = decideMode({ username: '   ', password: '\t\n', oidcCacheExists: false, legacyCacheExists: false });
  assert.equal(r.mode, 'oidc');
  assert.equal(r.modeSource, 'none');
});

// order: placeholder normalization happens before the both-present check
test('placeholder normalization precedes the both-present check', () => {
  const r = decideMode({ username: '${X}', password: '${Y}', oidcCacheExists: false, legacyCacheExists: false });
  assert.equal(r.mode, 'oidc');
  assert.equal(r.modeSource, 'none');
  assert.equal(r.placeholderUnexpanded, true);
});
