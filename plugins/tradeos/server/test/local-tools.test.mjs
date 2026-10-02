import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createLocalTools, LOCAL_TOOLS, LOCAL_TOOL_NAMES } from '../local-tools.js';
import { guidance as realGuidance } from '../auth-guidance.js';

function makeGuidance() {
  return (key, surface, params) => `[${key}|${surface}${params ? `|${JSON.stringify(params)}` : ''}]`;
}

function makeTokenStore(overrides = {}) {
  return {
    current: () => (overrides.current ? overrides.current() : null),
    getSnapshot: () => null,
    remaining: () => 0,
    epochFileExists: () => (overrides.epochFileExists ? overrides.epochFileExists() : true),
    lastDiscard: () => (overrides.lastDiscard ? overrides.lastDiscard() : null),
    lastAuthFailure: () => (overrides.lastAuthFailure ? overrides.lastAuthFailure() : null),
    invalidate: () => (overrides.invalidate ? overrides.invalidate() : { ok: true }),
    ...overrides,
  };
}

function makeKeyProvider(overrides = {}) {
  return {
    hasKey: () => (overrides.hasKey ? overrides.hasKey() : false),
    readCached: () => (overrides.readCached ? overrides.readCached() : null),
    readKeymeta: () => (overrides.readKeymeta ? overrides.readKeymeta() : null),
    keymetaExists: () => (overrides.keymetaExists ? overrides.keymetaExists() : false),
    pendingGate: () => (overrides.pendingGate ? overrides.pendingGate() : null),
    clear: () => (overrides.clear ? overrides.clear() : { ok: true }),
    resetKey: () => { if (overrides.resetKey) overrides.resetKey(); },
    ...overrides,
  };
}

test('LOCAL_TOOLS declares exactly the 3 D-4 tools with the required annotations', () => {
  assert.equal(LOCAL_TOOLS.length, 3);
  const byName = Object.fromEntries(LOCAL_TOOLS.map((t) => [t.name, t]));
  assert.ok(byName.tradeos_login);
  assert.ok(byName.tradeos_auth_status);
  assert.ok(byName.tradeos_logout);

  assert.equal(byName.tradeos_login.annotations.destructiveHint, true);
  assert.equal(byName.tradeos_login.annotations.readOnlyHint, false);
  assert.match(byName.tradeos_login.description, /confirm/);
  assert.match(byName.tradeos_login.description, /同意/);

  assert.equal(byName.tradeos_auth_status.annotations.readOnlyHint, true);
  assert.equal(byName.tradeos_auth_status.annotations.destructiveHint, false);

  assert.equal(byName.tradeos_logout.annotations.destructiveHint, true);

  assert.deepEqual(Object.keys(byName.tradeos_login.inputSchema.properties).sort(), ['confirm', 'replace_key_id', 'wait']);
  assert.deepEqual(byName.tradeos_auth_status.inputSchema.properties, {});
  assert.deepEqual(byName.tradeos_logout.inputSchema.properties, {});
  assert.deepEqual(LOCAL_TOOL_NAMES.sort(), ['tradeos_auth_status', 'tradeos_login', 'tradeos_logout']);
});

describe('tradeos_login', () => {
  test('calls loginFlow.enter with surface:mcp and forwards replace_key_id/wait/confirm', async () => {
    let seenArgs = null;
    const loginFlow = {
      enter: async (args) => { seenArgs = args; return { kind: 'started', userCode: 'ABCD-1234', verificationUri: 'https://x' }; },
    };
    const { handle } = createLocalTools({
      loginFlow,
      tokenStore: makeTokenStore(),
      keyProvider: makeKeyProvider(),
      guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({
      id: 7,
      params: { name: 'tradeos_login', arguments: { replace_key_id: 'K1', wait: true, confirm: true } },
    });
    assert.deepEqual(seenArgs, { replace_key_id: 'K1', wait: true, confirm: true, surface: 'mcp' });
    assert.equal(res.result.isError, false);
    assert.match(res.result.content[0].text, /ABCD-1234/);
    assert.equal(res.id, 7);
  });

  test('legacy mode never calls loginFlow.enter and returns a legacy-flavoured message', async () => {
    let entered = false;
    const loginFlow = { enter: async () => { entered = true; return { kind: 'done' }; } };
    const { handle } = createLocalTools({
      loginFlow,
      tokenStore: makeTokenStore(),
      keyProvider: makeKeyProvider(),
      guidance: makeGuidance(),
      envInfo: { mode: 'legacy', modeSource: 'argv' },
    });
    const res = await handle({ id: 1, params: { name: 'tradeos_login', arguments: {} } });
    assert.equal(entered, false);
    assert.equal(res.result.isError, false);
  });

  test('a failed/expired/prepare_failed result is surfaced as isError:true', async () => {
    const loginFlow = { enter: async () => ({ kind: 'failed', code: 'email_not_verified', message: 'nope' }) };
    const { handle } = createLocalTools({
      loginFlow,
      tokenStore: makeTokenStore(),
      keyProvider: makeKeyProvider(),
      guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 1, params: { name: 'tradeos_login', arguments: {} } });
    assert.equal(res.result.isError, true);
    assert.equal(res.result.content[0].text, 'nope');
  });
});

describe('tradeos_auth_status', () => {
  test('never calls a GET #7-shaped listKeys — it only reads local state', async () => {
    let listKeysCalled = false;
    const keyProvider = makeKeyProvider({
      hasKey: () => true,
      readCached: () => 'cached-key',
      readKeymeta: () => ({ key_id: 'K1', issued_at: 111, email: 'a@b.c' }),
      // if the handler ever tried to hit a network-shaped surface it would show up here
      listKeys: () => { listKeysCalled = true; },
    });
    const { handle } = createLocalTools({
      loginFlow: { enter: async () => { throw new Error('must not be called'); } },
      tokenStore: makeTokenStore(),
      keyProvider,
      guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'oidc-cache' },
    });
    const res = await handle({ id: 2, params: { name: 'tradeos_auth_status', arguments: {} } });
    assert.equal(listKeysCalled, false);
    assert.equal(res.result.isError, false);
    assert.match(res.result.content[0].text, /mode=oidc/);
    assert.match(res.result.content[0].text, /login_state=READY/);
    assert.match(res.result.content[0].text, /keymeta\.key_id=K1/);
  });

  // 2026-09-26 (R3 レビュー④): km.key_id / km.issued_at が undefined/null の
  // とき、テンプレートリテラルの素の文字列化で "undefined"/"null" という
  // 内部の欠損状態を英語の型名でユーザーに見せてはならない。
  test('keymeta with a missing key_id/issued_at renders empty, never the literal "undefined"/"null"', async () => {
    const keyProvider = makeKeyProvider({
      hasKey: () => true,
      readKeymeta: () => ({ key_id: undefined, issued_at: null, email: 'a@b.c' }),
    });
    const { handle } = createLocalTools({
      loginFlow: { enter: async () => { throw new Error('must not be called'); } },
      tokenStore: makeTokenStore(),
      keyProvider,
      guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'oidc-cache' },
    });
    const res = await handle({ id: 2, params: { name: 'tradeos_auth_status', arguments: {} } });
    const text = res.result.content[0].text;
    assert.match(text, /keymeta\.key_id= keymeta\.issued_at= keymeta\.email=a@b\.c/);
    assert.doesNotMatch(text, /undefined/);
    assert.doesNotMatch(text, /\bnull\b/);
  });

  // last_discard.key_id (token-store.js noteDiscard()/lastDiscard()) can
  // legitimately be `null` for a keyId-less discard (login-flow.js's
  // abortDiscarded()) — same undefined/null-must-not-render-literally rule.
  test('last_discard with a null key_id renders empty, never the literal "null"', async () => {
    const tokenStore = makeTokenStore({
      lastDiscard: () => ({ reason: 'other', at: '2026-09-26T00:00:00.000Z', keyId: null }),
    });
    const { handle } = createLocalTools({
      loginFlow: { enter: async () => { throw new Error('must not be called'); } },
      tokenStore,
      keyProvider: makeKeyProvider(),
      guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'oidc-cache' },
    });
    const res = await handle({ id: 2, params: { name: 'tradeos_auth_status', arguments: {} } });
    const text = res.result.content[0].text;
    assert.match(text, /last_discard\.reason=other last_discard\.at=2026-09-26T00:00:00\.000Z last_discard\.key_id=\s*$/m);
    assert.doesNotMatch(text, /\bnull\b/);
    assert.doesNotMatch(text, /undefined/);
  });

  test('surfaces an undelivered device code from a background browser->device fallback (D-3)', async () => {
    const { handle } = createLocalTools({
      loginFlow: { pendingPrompt: () => ({ userCode: 'ABCD-1234', verificationUri: 'https://idp/device' }) },
      tokenStore: makeTokenStore(), keyProvider: makeKeyProvider(), guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 4, params: { name: 'tradeos_auth_status', arguments: {} } });
    assert.match(res.result.content[0].text, /pending_device_code=ABCD-1234/);
    assert.match(res.result.content[0].text, /pending_verification_uri=https:\/\/idp\/device/);
  });

  test('reports AWAIT_REPLACE with a remaining time when tokenStore has a live snapshot', async () => {
    const tokenStore = makeTokenStore({
      current: () => ({}),
      getSnapshot: () => [{ key_id: 'A' }],
      remaining: () => 45_000,
    });
    const { handle } = createLocalTools({
      loginFlow: {},
      tokenStore,
      keyProvider: makeKeyProvider(),
      guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 3, params: { name: 'tradeos_auth_status', arguments: {} } });
    assert.match(res.result.content[0].text, /login_state=AWAIT_REPLACE remaining_s=45/);
  });

  test('surfaces last_auth_failure, placeholder warning, pending gate and BD URL override', async () => {
    const tokenStore = makeTokenStore({
      lastAuthFailure: () => ({ code: 'key_state_changed', at: 123 }),
    });
    const keyProvider = makeKeyProvider({
      pendingGate: () => ({ expected: 'a@b.c', seen: 'x@y.z' }),
    });
    const { handle } = createLocalTools({
      loginFlow: {},
      tokenStore,
      keyProvider,
      guidance: makeGuidance(),
      envInfo: {
        mode: 'oidc', modeSource: 'none', placeholderUnexpanded: true,
        bdMcpUrlOverride: { host: '127.0.0.1', port: 8080, protocol: 'http:' },
      },
    });
    const res = await handle({ id: 4, params: { name: 'tradeos_auth_status', arguments: {} } });
    const text = res.result.content[0].text;
    assert.match(text, /last_auth_failure=\[case\.7\|mcp\|\{"variant":"key_state_changed"\}\]/);
    assert.match(text, /block\.placeholder/);
    assert.match(text, /pending_gate\.expected=a@b\.c pending_gate\.seen=x@y\.z/);
    assert.match(text, /bd_mcp_url_override\.host=127\.0\.0\.1/);
  });

  test('D2 v2.2: last_auth_failure not_linked / rekeying map to case.8 variants (not the default)', async () => {
    for (const [code, variant] of [['not_linked', 'not_linked'], ['rekeying', 'rekeying']]) {
      const tokenStore = makeTokenStore({ lastAuthFailure: () => ({ code, at: 1 }) });
      const { handle } = createLocalTools({
        loginFlow: {},
        tokenStore,
        keyProvider: makeKeyProvider(),
        guidance: makeGuidance(),
        envInfo: { mode: 'oidc', modeSource: 'none' },
      });
      const res = await handle({ id: 5, params: { name: 'tradeos_auth_status', arguments: {} } });
      const text = res.result.content[0].text;
      const re = new RegExp(`last_auth_failure=\\[case\\.8\\|mcp\\|\\{"variant":"${variant}"\\}\\]`);
      assert.match(text, re);
    }
  });

  test('warns about a residual key file only when keymeta shows a discard AND the cache is still non-empty', async () => {
    const keyProviderResidual = makeKeyProvider({
      readKeymeta: () => ({ key_id: 'K1', discarded_at: 999 }),
      readCached: () => 'still-there',
    });
    const { handle: handleResidual } = createLocalTools({
      loginFlow: {}, tokenStore: makeTokenStore(), keyProvider: keyProviderResidual, guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const resResidual = await handleResidual({ id: 5, params: { name: 'tradeos_auth_status', arguments: {} } });
    assert.match(resResidual.result.content[0].text, /residual_key_file=true/);

    const keyProviderClean = makeKeyProvider({
      readKeymeta: () => ({ key_id: 'K1', discarded_at: 999 }),
      readCached: () => null, // cache already empty -> no residue to warn about
    });
    const { handle: handleClean } = createLocalTools({
      loginFlow: {}, tokenStore: makeTokenStore(), keyProvider: keyProviderClean, guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const resClean = await handleClean({ id: 6, params: { name: 'tradeos_auth_status', arguments: {} } });
    assert.doesNotMatch(resClean.result.content[0].text, /residual_key_file=true/);
  });
});

describe('tradeos_logout', () => {
  test('is immediate regardless of state: calls invalidate() -> clear() -> resetKey()', async () => {
    const order = [];
    const tokenStore = makeTokenStore({ invalidate: () => { order.push('invalidate'); return { ok: true }; } });
    const keyProvider = makeKeyProvider({
      clear: () => { order.push('clear'); return { ok: true }; },
      resetKey: () => { order.push('resetKey'); },
    });
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider, guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 9, params: { name: 'tradeos_logout', arguments: {} } });
    assert.deepEqual(order, ['invalidate', 'clear', 'resetKey']);
    assert.equal(res.result.isError, false);
  });

  // 🔴 A-W1: the "他のウィンドウ / 別プロセスで動いている TradeOS は..." note
  // used to be a hardcoded literal here — a second copy of guidance text
  // outside auth-guidance.js. The real module happens to render the SAME
  // text (deliberately — this is a copy-not-behavior fix), so a text-equality
  // assertion against realGuidance() cannot distinguish "still hardcoded"
  // from "now wired": use a stub that returns a distinguishable sentinel for
  // this one key to prove the code path actually CALLS guidance() for it.
  test('A-W1: the always-appended note is rendered via guidance(aux.logoutAlwaysNote, mcp), not a hardcoded literal', async () => {
    const sentinel = '__SENTINEL_AUX_LOGOUT_ALWAYS_NOTE__';
    const stubGuidance = (key, surface, params) => (
      key === 'aux.logoutAlwaysNote' ? sentinel : makeGuidance()(key, surface, params)
    );
    const tokenStore = makeTokenStore({ invalidate: () => ({ ok: true }) });
    const keyProvider = makeKeyProvider({ clear: () => ({ ok: true }), resetKey: () => {} });
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider, guidance: stubGuidance,
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 9, params: { name: 'tradeos_logout', arguments: {} } });
    assert.match(res.result.content[0].text, new RegExp(sentinel), 'the note must come from guidance(aux.logoutAlwaysNote), not a hardcoded literal');
  });

  // Confirms the real module's rendered text is unchanged for actual users
  // (the fix above is a copy-not-behavior change).
  test('aux.logoutAlwaysNote renders the same visible text as before the A-W1 fix', async () => {
    const tokenStore = makeTokenStore({ invalidate: () => ({ ok: true }) });
    const keyProvider = makeKeyProvider({ clear: () => ({ ok: true }), resetKey: () => {} });
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider, guidance: realGuidance,
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 9, params: { name: 'tradeos_logout', arguments: {} } });
    assert.match(res.result.content[0].text, /他のウィンドウ \/ 別プロセスで動いている TradeOS は再起動するまで従来の鍵で動き続けます。/);
  });

  test('clear() failing to blank the file surfaces case.15 and clearFailed:true', async () => {
    const tokenStore = makeTokenStore({ invalidate: () => ({ ok: true }) });
    const keyProvider = makeKeyProvider({ clear: () => ({ ok: false, blanked: false, error: 'disk' }) });
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider, guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 10, params: { name: 'tradeos_logout', arguments: {} } });
    assert.match(res.result.content[0].text, /case\.15/);
    assert.equal(res.result.structuredContent.clearFailed, true);
  });

  test('clear() failure calls the injected keymeta helper (clear_failed_at), not a provider method (G5)', async () => {
    const tokenStore = makeTokenStore({ invalidate: () => ({ ok: true }) });
    const keyProvider = makeKeyProvider({ clear: () => ({ ok: false, blanked: false, error: 'disk' }) });
    let marked = 0;
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider, guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
      markClearFailed: () => { marked += 1; return true; },
    });
    await handle({ id: 10, params: { name: 'tradeos_logout', arguments: {} } });
    assert.equal(marked, 1);
    assert.equal(typeof keyProvider.markClearFailed, 'undefined', 'the provider面 must stay at its 13 functions');
  });

  test('a successful clear() does not write clear_failed_at', async () => {
    const tokenStore = makeTokenStore({ invalidate: () => ({ ok: true }) });
    let marked = 0;
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider: makeKeyProvider(), guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
      markClearFailed: () => { marked += 1; return true; },
    });
    await handle({ id: 10, params: { name: 'tradeos_logout', arguments: {} } });
    assert.equal(marked, 0);
  });

  test('epoch write failure (invalidate ok:false) surfaces case.11', async () => {
    const tokenStore = makeTokenStore({ invalidate: () => ({ ok: false, fileError: 'EACCES' }) });
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider: makeKeyProvider(), guidance: makeGuidance(),
      envInfo: { mode: 'oidc', modeSource: 'none' },
    });
    const res = await handle({ id: 11, params: { name: 'tradeos_logout', arguments: {} } });
    assert.match(res.result.content[0].text, /case\.11/);
  });

  test('legacy / legacy-cache modes never touch tokenStore.invalidate() or keyProvider.clear()', async () => {
    let invalidated = false;
    let cleared = false;
    const tokenStore = makeTokenStore({ invalidate: () => { invalidated = true; return { ok: true }; } });
    const keyProvider = makeKeyProvider({ clear: () => { cleared = true; return { ok: true }; } });
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider, guidance: makeGuidance(),
      envInfo: { mode: 'legacy', modeSource: 'legacy-cache' },
    });
    const res = await handle({ id: 12, params: { name: 'tradeos_logout', arguments: {} } });
    assert.equal(invalidated, false);
    assert.equal(cleared, false);
    assert.equal(res.result.isError, false);
  });

  // 🔴 A-W3 (impl Phase B Round 1): `modeSource !== 'legacy-cache'` means
  // real credentials ARE configured (that is exactly why this branch, not
  // legacy-cache's, is reached) — the old `block.keep401` text said the
  // opposite ("credentials are NOT configured, please enter them").
  test('A-W3: legacy WITH credentials (modeSource !== legacy-cache) logout uses block.legacyCredentialsLogout, not the backwards block.keep401 text', async () => {
    const tokenStore = makeTokenStore();
    const keyProvider = makeKeyProvider();
    const { handle } = createLocalTools({
      loginFlow: {}, tokenStore, keyProvider, guidance: realGuidance,
      envInfo: { mode: 'legacy', modeSource: 'argv' },
    });
    const res = await handle({ id: 13, params: { name: 'tradeos_logout', arguments: {} } });
    const text = res.result.content[0].text;
    assert.equal(text, realGuidance('block.legacyCredentialsLogout', 'mcp'));
    assert.doesNotMatch(text, /資格情報が設定されていない/, 'must not claim credentials are missing when they are configured');
  });
});

test('handle() returns null for a tool name it does not own, so the caller can fall through', async () => {
  const { handle } = createLocalTools({
    loginFlow: {}, tokenStore: makeTokenStore(), keyProvider: makeKeyProvider(), guidance: makeGuidance(),
    envInfo: { mode: 'oidc', modeSource: 'none' },
  });
  const res = await handle({ id: 1, params: { name: 'some_bd_tool', arguments: {} } });
  assert.equal(res, null);
});

// ---------------------------------------------------------------------------
// 0.7.0 — RT (新 D-9 ① / ④ / R2 N2) with the REAL OIDC providers on temp files
// ---------------------------------------------------------------------------
describe('0.7.0 RT', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createOidcProvider } = await import('../key-providers.js');

  function rtSetup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-local-rt-'));
    const upBd = { apiKey: 'bt-key', initialized: true, sessionId: 's-bd' };
    const upRt = { apiKey: 'rt-key', initialized: true, sessionId: 's-rt' };
    fs.writeFileSync(path.join(dir, 'oidc-apikey'), 'bt-key');
    fs.writeFileSync(path.join(dir, 'oidc-rt-apikey'), 'rt-key');
    fs.writeFileSync(path.join(dir, 'oidc-keymeta.json'), JSON.stringify({ key_id: 'a'.repeat(32), email: 'u@example.com' }));
    fs.writeFileSync(path.join(dir, 'oidc-rt-keymeta.json'), JSON.stringify({ key_id: 'd'.repeat(32), issued_at: 1234 }));
    const mk = (id, up, cache, meta) => createOidcProvider({
      id, up, cacheFile: path.join(dir, cache), keymetaFile: path.join(dir, meta), gateFile: path.join(dir, 'oidc-gate.json'),
    });
    let rtFailure = { code: 'not_linked', at: 1 };
    const rtStatus = { get: () => rtFailure, clear: () => { rtFailure = null; } };
    const tools = createLocalTools({
      loginFlow: { enter: async () => ({}) },
      tokenStore: makeTokenStore(),
      keyProvider: mk('bd', upBd, 'oidc-apikey', 'oidc-keymeta.json'),
      rtKeyProvider: mk('rt', upRt, 'oidc-rt-apikey', 'oidc-rt-keymeta.json'),
      rtStatus,
      guidance: realGuidance,
      envInfo: { mode: 'oidc', modeSource: 'oidc-cache' },
    });
    return { dir, upBd, upRt, tools, rtStatus };
  }

  test('logout deletes BOTH key files, resets BOTH upstreams, and keeps the RT keymeta (N2)', async () => {
    const s = rtSetup();
    const res = await s.tools.handleLogout();
    assert.equal(res.kind, 'done');
    assert.equal(fs.existsSync(path.join(s.dir, 'oidc-apikey')), false);
    assert.equal(fs.existsSync(path.join(s.dir, 'oidc-rt-apikey')), false, 'the RT key (moves money) is deleted');
    assert.equal(fs.existsSync(path.join(s.dir, 'oidc-rt-keymeta.json')), true, 'RT keymeta is kept for the next (B) rotate');
    assert.equal(fs.existsSync(path.join(s.dir, 'oidc-keymeta.json')), true);
    assert.deepEqual([s.upBd.apiKey, s.upBd.initialized, s.upBd.sessionId], [null, false, null]);
    assert.deepEqual([s.upRt.apiKey, s.upRt.initialized, s.upRt.sessionId], [null, false, null]);
    assert.equal(s.rtStatus.get(), null, 'the RT failure record is reset so RT tools read as "log in again"');
    fs.rmSync(s.dir, { recursive: true, force: true });
  });

  test('auth_status shows the RT link state separately from BT (cache / keymeta / last failure), no account numbers', async () => {
    const s = rtSetup();
    const res = await s.tools.handleAuthStatus();
    assert.match(res.message, /^key_cache=present$/m);
    assert.match(res.message, /^rt_key_cache=present$/m);
    assert.match(res.message, new RegExp(`rt_keymeta.key_id=${'d'.repeat(32)} rt_keymeta.issued_at=1234`));
    assert.match(res.message, /rt_last_failure=.*アプリ一覧から RT を連携してください/);
    await s.tools.handleLogout();
    const after = await s.tools.handleAuthStatus();
    assert.match(after.message, /^rt_key_cache=absent$/m);
    assert.doesNotMatch(after.message, /rt_last_failure/);
    fs.rmSync(s.dir, { recursive: true, force: true });
  });
});
