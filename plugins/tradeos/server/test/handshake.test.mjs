import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createHandshake, mergeToolLists, bdToolsForFailure } from '../handshake.js';
import { guidance as realGuidance } from '../auth-guidance.js';

function makeEmitCollector() {
  const emitted = [];
  return { emit: (m) => emitted.push(m), emitted };
}

const BD_TOOLS = [{ name: 'bd_tool_a', description: 'a', inputSchema: { type: 'object', properties: {} } }];
const RT_TOOLS = [{ name: 'rt_tool_a', description: 'a', inputSchema: { type: 'object', properties: {} } }];
const LOCAL = {
  LOCAL_TOOLS: [
    { name: 'tradeos_login', description: 'x', inputSchema: { type: 'object', properties: {} } },
    { name: 'tradeos_auth_status', description: 'x', inputSchema: { type: 'object', properties: {} } },
    { name: 'tradeos_logout', description: 'x', inputSchema: { type: 'object', properties: {} } },
  ],
  LOCAL_TOOL_NAMES: ['tradeos_login', 'tradeos_auth_status', 'tradeos_logout'],
  handle: async (msg) => ({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'local-handled' }], isError: false } }),
};

function makeCtx(overrides = {}) {
  const { emit, emitted } = makeEmitCollector();
  const base = {
    emit,
    ensureUpstreamInit: async () => {},
    keyProvider: { hasKey: () => false },
    upstreams: { bd: {} },
    shared: {},
    version: '0.6.0-test',
    tokenStore: { lastDiscard: () => null, lastAuthFailure: () => null },
    envInfo: { mode: 'oidc', modeSource: 'none' },
    localTools: LOCAL,
    bdTools: {
      BD_TOOLS_FALLBACK: BD_TOOLS,
      BD_INSTRUCTIONS_FALLBACK: 'fallback instructions',
      BD_CAPABILITIES_FALLBACK: { logging: {}, prompts: { listChanged: true }, tools: { listChanged: true } },
      BD_PROTOCOL_VERSION: '2024-11-05',
      BD_SNAPSHOT_META: { capturedAt: '2026-09-01', serverVersion: '1.2.3' },
    },
    rtTools: RT_TOOLS,
  };
  return { ctx: { ...base, ...overrides }, emitted };
}

describe('initialize / notifications/initialized (D-14)', () => {
  test('OIDC + no key: responds locally with the BD fallback bundle', async () => {
    const { ctx, emitted } = makeCtx();
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(handled, true);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].result.serverInfo.version, '0.6.0-test');
    assert.equal(emitted[0].result.instructions, 'fallback instructions');
    assert.equal(emitted[0].result.protocolVersion, '2024-11-05');
  });

  // 🔴 R-H2: a brand-new OIDC user with no key ALWAYS reaches this local
  // `initialize` responder (it's the only path to `tradeos_login`), so it
  // must not disconnect a client whose `protocolVersion` merely differs from
  // the BD snapshot's. The snapshot's own version ('2024-11-05' in makeCtx)
  // is deliberately a KNOWN version, so these use a distinct BD_PROTOCOL_VERSION
  // ('2025-06-18', matching the real BD01 live capture) to prove the echo
  // is not just "request happens to equal the snapshot".
  test('R-H2: requested protocolVersion in the known set (2024-11-05) is echoed, not overridden by the snapshot version', async () => {
    const { ctx, emitted } = makeCtx({ bdTools: { BD_TOOLS_FALLBACK: BD_TOOLS, BD_INSTRUCTIONS_FALLBACK: 'x', BD_CAPABILITIES_FALLBACK: {}, BD_PROTOCOL_VERSION: '2025-06-18', BD_SNAPSHOT_META: {} } });
    const { tryHandle } = createHandshake(ctx);
    await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    assert.equal(emitted[0].result.protocolVersion, '2024-11-05');
  });

  test('R-H2: requested protocolVersion in the known set (2025-03-26) is echoed', async () => {
    const { ctx, emitted } = makeCtx({ bdTools: { BD_TOOLS_FALLBACK: BD_TOOLS, BD_INSTRUCTIONS_FALLBACK: 'x', BD_CAPABILITIES_FALLBACK: {}, BD_PROTOCOL_VERSION: '2025-06-18', BD_SNAPSHOT_META: {} } });
    const { tryHandle } = createHandshake(ctx);
    await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(emitted[0].result.protocolVersion, '2025-03-26');
  });

  test('R-H2: requested protocolVersion equal to the snapshot version is echoed', async () => {
    const { ctx, emitted } = makeCtx({ bdTools: { BD_TOOLS_FALLBACK: BD_TOOLS, BD_INSTRUCTIONS_FALLBACK: 'x', BD_CAPABILITIES_FALLBACK: {}, BD_PROTOCOL_VERSION: '2025-06-18', BD_SNAPSHOT_META: {} } });
    const { tryHandle } = createHandshake(ctx);
    await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.equal(emitted[0].result.protocolVersion, '2025-06-18');
  });

  test('R-H2: requested protocolVersion OUTSIDE the known set falls back to the snapshot version', async () => {
    const { ctx, emitted } = makeCtx({ bdTools: { BD_TOOLS_FALLBACK: BD_TOOLS, BD_INSTRUCTIONS_FALLBACK: 'x', BD_CAPABILITIES_FALLBACK: {}, BD_PROTOCOL_VERSION: '2025-06-18', BD_SNAPSHOT_META: {} } });
    const { tryHandle } = createHandshake(ctx);
    await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    assert.equal(emitted[0].result.protocolVersion, '2025-06-18');
  });

  test('R-H2: missing protocolVersion falls back to the snapshot version', async () => {
    const { ctx, emitted } = makeCtx({ bdTools: { BD_TOOLS_FALLBACK: BD_TOOLS, BD_INSTRUCTIONS_FALLBACK: 'x', BD_CAPABILITIES_FALLBACK: {}, BD_PROTOCOL_VERSION: '2025-06-18', BD_SNAPSHOT_META: {} } });
    const { tryHandle } = createHandshake(ctx);
    await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(emitted[0].result.protocolVersion, '2025-06-18');
  });

  test('OIDC + key present (READY): passes through (not handled locally) so index.js talks to the real upstream', async () => {
    const { ctx } = makeCtx({ keyProvider: { hasKey: () => true } });
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(handled, false);
  });

  test('legacy mode: passes through regardless of key state', async () => {
    const { ctx } = makeCtx({ envInfo: { mode: 'legacy', modeSource: 'argv' } });
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(handled, false);
  });

  test('notifications/initialized: records SHARED.lastInitialized locally when OIDC+no-key, and is not re-emitted', async () => {
    const { ctx, emitted } = makeCtx();
    const { tryHandle } = createHandshake(ctx);
    const msg = { jsonrpc: '2.0', method: 'notifications/initialized', params: {} };
    const handled = await tryHandle(msg);
    assert.equal(handled, true);
    assert.equal(ctx.shared.lastInitialized, msg);
    assert.equal(emitted.length, 0, 'a notification carries no response');
  });
});

// 🔴 G5 reconciliation: `tools/list` is routed by `index.js` (blueprint §8 keeps
// `handleToolsList` there because it owns the RT fan-out / 8s deadline / "BD
// wins on duplicate names" rules that legacy must not lose). `handshake.js`
// therefore does NOT intercept tools/list — it only exports the merge rule so
// there is exactly one implementation of it. The end-to-end composition (56
// tools while logged out) is covered by test/index-wiring.test.mjs.
describe('tools/list composition rules (D-14 / A-4 / H-1..H-10)', () => {
  test('handshake never intercepts tools/list — index.js owns that route', async () => {
    const { ctx, emitted } = makeCtx();
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(handled, false);
    assert.equal(emitted.length, 0);
  });

  test('mergeToolLists keeps BD over RT and LOCAL over both (A-24 / H-7)', () => {
    const clashingBd = [{ name: 'tradeos_login', description: 'a fake BD tool with the same name', inputSchema: { type: 'object', properties: {} } }];
    const clashingRt = [{ name: 'bd_tool_a', description: 'a fake RT tool', inputSchema: { type: 'object', properties: {} } }];
    const originalWrite = process.stderr.write;
    let sawWarning = false;
    process.stderr.write = (chunk) => { if (String(chunk).includes('collision')) sawWarning = true; return true; };
    let merged;
    try {
      merged = mergeToolLists([[...RT_TOOLS, ...clashingRt], [...BD_TOOLS, ...clashingBd], LOCAL.LOCAL_TOOLS]);
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(merged.find((t) => t.name === 'tradeos_login').description, 'x', 'LOCAL definition wins');
    assert.equal(merged.find((t) => t.name === 'bd_tool_a').description, 'a', "BD's definition wins over RT's");
    assert.equal(sawWarning, true);
  });

  test('mergeToolLists always contains the 3 local tools regardless of the BD leg (A-4)', () => {
    const names = mergeToolLists([RT_TOOLS, [], LOCAL.LOCAL_TOOLS]).map((t) => t.name).sort();
    assert.deepEqual(names, ['rt_tool_a', 'tradeos_auth_status', 'tradeos_login', 'tradeos_logout']);
  });

  test('bdToolsForFailure: AUTH_REQUIRED keeps the static bundle, anything else omits BD (A-32 / H-4 / H-5)', () => {
    assert.deepEqual(bdToolsForFailure('AUTH_REQUIRED', BD_TOOLS), BD_TOOLS);
    assert.deepEqual(bdToolsForFailure('TRANSPORT', BD_TOOLS), []);
    assert.deepEqual(bdToolsForFailure(undefined, BD_TOOLS), []);
  });
});

describe('prompts/*, logging/setLevel, ping', () => {
  test('prompts/list answers locally with an empty list while NEEDS_LOGIN', async () => {
    const { ctx, emitted } = makeCtx(); // OIDC + no key
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 7, method: 'prompts/list', params: {} });
    assert.equal(handled, true);
    assert.deepEqual(emitted[0].result, { prompts: [] });
  });

  test('prompts/list passes through once a key is present, so BD\'s real prompts survive (legacy regression)', async () => {
    const { ctx, emitted } = makeCtx({ keyProvider: { hasKey: () => true } });
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 7, method: 'prompts/list', params: {} });
    assert.equal(handled, false);
    assert.equal(emitted.length, 0);
  });

  test('prompts/list passes through in legacy mode (BD owns the prompt list)', async () => {
    const { ctx } = makeCtx({ envInfo: { mode: 'legacy', modeSource: 'argv' }, keyProvider: { hasKey: () => false } });
    const { tryHandle } = createHandshake(ctx);
    assert.equal(await tryHandle({ jsonrpc: '2.0', id: 7, method: 'prompts/list', params: {} }), false);
  });

  test('prompts/get with no key returns an AUTH_REQUIRED-shaped error locally', async () => {
    const { ctx, emitted } = makeCtx();
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 8, method: 'prompts/get', params: { name: 'x' } });
    assert.equal(handled, true);
    assert.equal(emitted[0].result.isError, true);
    assert.match(emitted[0].result.content[0].text, /AUTH_REQUIRED/);
  });

  test('prompts/get with a key present passes through', async () => {
    const { ctx } = makeCtx({ keyProvider: { hasKey: () => true } });
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 8, method: 'prompts/get', params: { name: 'x' } });
    assert.equal(handled, false);
  });

  test('logging/setLevel and ping answer {} locally while NEEDS_LOGIN', async () => {
    const { ctx, emitted } = makeCtx();
    const { tryHandle } = createHandshake(ctx);
    await tryHandle({ jsonrpc: '2.0', id: 9, method: 'logging/setLevel', params: { level: 'info' } });
    await tryHandle({ jsonrpc: '2.0', id: 10, method: 'ping', params: {} });
    assert.deepEqual(emitted[0].result, {});
    assert.deepEqual(emitted[1].result, {});
  });

  test('logging/setLevel and ping pass through to BD once a key is present', async () => {
    const { ctx } = makeCtx({ keyProvider: { hasKey: () => true } });
    const { tryHandle } = createHandshake(ctx);
    assert.equal(await tryHandle({ jsonrpc: '2.0', id: 9, method: 'logging/setLevel', params: { level: 'info' } }), false);
    assert.equal(await tryHandle({ jsonrpc: '2.0', id: 10, method: 'ping', params: {} }), false);
  });
});

describe('tools/call routing', () => {
  test('a local tool name is routed to localTools.handle() and bypasses the AUTH_REQUIRED short-circuit (A-51 / H-6)', async () => {
    const { ctx, emitted } = makeCtx(); // OIDC + no key
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'tradeos_login', arguments: {} } });
    assert.equal(handled, true);
    assert.equal(emitted[0].result.content[0].text, 'local-handled');
  });

  test('an rt_-prefixed tool name is never intercepted here (left to the existing RT path)', async () => {
    const { ctx } = makeCtx();
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'rt_get_open_orders', arguments: {} } });
    assert.equal(handled, false);
  });

  test('a BD tool name while logged out returns AUTH_REQUIRED with the discard/auth-failure reason attached (D-4 / R-W144)', async () => {
    const { ctx, emitted } = makeCtx({
      tokenStore: {
        lastDiscard: () => ({ reason: 'other', at: 111 }),
        lastAuthFailure: () => ({ code: 'key_state_changed', at: 222 }),
      },
    });
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'bd_tool_a', arguments: {} } });
    assert.equal(handled, true);
    assert.equal(emitted[0].result.isError, true);
    assert.match(emitted[0].result.content[0].text, /discard\(reason=other/);
    assert.match(emitted[0].result.content[0].text, /authFailure\(code=key_state_changed/);
  });

  // 🔴 A-W1: the "tradeos_login を実行してください" instruction used to be
  // hardcoded here — a second, driftable copy of auth-guidance.js's case.1.
  // Wire the REAL guidance module (not the test's default undefined ctx.guidance)
  // to prove the rendered text actually comes from case.1('mcp'), not a literal.
  test('A-W1: the AUTH_REQUIRED action instruction is rendered via guidance(case.1, mcp), not a hardcoded literal', async () => {
    const { ctx, emitted } = makeCtx({ guidance: realGuidance });
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'bd_tool_a', arguments: {} } });
    assert.equal(handled, true);
    const text = emitted[0].result.content[0].text;
    assert.equal(text, `AUTH_REQUIRED: TradeOS へのログインが必要です。${realGuidance('case.1', 'mcp')}`);
  });

  test('a BD tool name while logged in passes through', async () => {
    const { ctx } = makeCtx({ keyProvider: { hasKey: () => true } });
    const { tryHandle } = createHandshake(ctx);
    const handled = await tryHandle({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'bd_tool_a', arguments: {} } });
    assert.equal(handled, false);
  });
});

test('an unrelated method is never intercepted', async () => {
  const { ctx } = makeCtx();
  const { tryHandle } = createHandshake(ctx);
  const handled = await tryHandle({ jsonrpc: '2.0', id: 99, method: 'resources/list', params: {} });
  assert.equal(handled, false);
});
