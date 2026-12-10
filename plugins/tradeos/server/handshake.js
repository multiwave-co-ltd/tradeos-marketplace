// TradeOS MCP client — D-14 local handshake responder (G4).
//
// While the OIDC-mode client has no key yet (NEEDS_LOGIN), this module answers
// `initialize` / `tools/list` / `prompts/*` / `logging/setLevel` / `ping`
// entirely locally so the MCP client (Claude Desktop / Code) never sees a
// hard failure just because TradeOS login hasn't happened yet. It also owns
// the AUTH_REQUIRED short-circuit for `tools/call` against BD tools while
// logged out.
//
// This module never imports bd-tools.js / rt-tools.js / version.js directly —
// everything reaches it through `ctx` so it stays testable without the other
// groups' files existing. See the "G5 wiring contract" note in the final
// report for the exact shape `ctx.upstreams.bd` needs to have.

// 🔴 `tools/list` is deliberately NOT in this set. The blueprint §8 "残す/差し替え"
// table keeps `handleToolsList` in `index.js` (it owns the RT fan-out, the 8s
// deadline and the "duplicate name -> BD wins" rule that legacy must keep,
// invariant 6). Having a second composition here would be two implementations
// of D-14's tools/list. `index.js` calls `mergeToolLists()` below instead, so
// the merge rule itself still lives in exactly one place.
const LOCAL_METHODS_ALWAYS_LOCAL = new Set([
  'initialize',
  'notifications/initialized',
  'prompts/list',
  'prompts/get',
  'logging/setLevel',
  'ping',
]);

export function mergeToolLists(lists) {
  // 🔴 名前衝突はローカル勝ち + stderr（A-24）。呼出側は [rt, bd, local] の順で
  // 渡す — 後に来たリストほど「勝つ」ので BD が RT に優先し（既存 index.js の
  // 「重複名の BD 勝ち」を維持）、ローカルが両方に優先する。
  const map = new Map();
  for (const list of lists) {
    for (const tool of list || []) {
      if (map.has(tool.name)) {
        try {
          process.stderr.write(
            `tradeos-mcp-client: local tool/name collision on "${tool.name}" — later definition wins\n`,
          );
        } catch { /* best-effort */ }
      }
      map.set(tool.name, tool);
    }
  }
  return Array.from(map.values());
}

// Which BD tool list to advertise when the BD leg produced no reply (D-14):
// AUTH_REQUIRED keeps the tool definitions visible from the static bundle so
// calling one explains itself; every other failure (TRANSPORT …) omits them
// and still returns 200 (A-32).
export function bdToolsForFailure(failureKind, bdFallback) {
  return failureKind === 'AUTH_REQUIRED' ? (bdFallback || []) : [];
}

function ok(msg, result = {}) {
  return { jsonrpc: '2.0', id: msg.id, result };
}

export function createHandshake(ctx) {
  const {
    emit,
    keyProvider,
    shared = {},
    version,
    tokenStore,
    envInfo = {},
    localTools = { LOCAL_TOOLS: [] },
    bdTools = {},
    guidance,
  } = ctx || {};

  // 🔴 A-W1: same defensive wrapper login-flow.js / local-tools.js use around
  // guidance() — falls back to the raw key rather than throwing if `guidance`
  // was not wired in (e.g. an older test fixture's ctx).
  function g(key, surface, params) {
    try {
      return guidance(key, surface, params);
    } catch {
      return key;
    }
  }

  function noKeyOidc() {
    if (envInfo.mode !== 'oidc') return false;
    try {
      return !keyProvider || !keyProvider.hasKey();
    } catch {
      return true;
    }
  }

  function isLocalToolName(name) {
    const names = localTools.LOCAL_TOOL_NAMES || (localTools.LOCAL_TOOLS || []).map((t) => t.name);
    return names.includes(name);
  }

  function isRtToolName(name) {
    return typeof name === 'string' && name.startsWith('rt_');
  }

  // 🔴 R-H2: a NEW OIDC user with no key ALWAYS routes through this local
  // `initialize` responder (it's the only way to reach `tradeos_login`), so
  // it must not reject a client whose requested `protocolVersion` merely
  // differs from the BD snapshot's. Echo the request's version when it is one
  // MCP already knows about; only fall back to the snapshot's version when
  // the client asked for something outside that known set.
  const KNOWN_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26']);

  function negotiateProtocolVersion(requested) {
    if (typeof requested !== 'string') return bdTools.BD_PROTOCOL_VERSION;
    if (requested === bdTools.BD_PROTOCOL_VERSION || KNOWN_PROTOCOL_VERSIONS.has(requested)) {
      return requested;
    }
    return bdTools.BD_PROTOCOL_VERSION;
  }

  function answerInitializeLocally(msg) {
    const requested = msg && msg.params && msg.params.protocolVersion;
    emit(
      ok(msg, {
        protocolVersion: negotiateProtocolVersion(requested),
        capabilities: bdTools.BD_CAPABILITIES_FALLBACK,
        serverInfo: { name: 'tradeos-mcp-client', version },
        instructions: bdTools.BD_INSTRUCTIONS_FALLBACK,
      }),
    );
  }

  function handleInitialize(msg) {
    if (!noKeyOidc()) return false; // pass-through（既存 index.js の initialize 経路に委ねる）
    answerInitializeLocally(msg);
    return true;
  }

  function handleInitialized(msg) {
    if (!noKeyOidc()) return false;
    // notification（id 無し）: ローカル終端し SHARED に記憶するだけ
    shared.lastInitialized = msg;
    // 🔴 RT の eager init は index.js 側の既存経路が従来どおり起動する（A-19）。
    return true;
  }

  function handlePromptsList(msg) {
    // 🔴 D-14 lists `prompts/list -> {prompts:[]}` under "OIDC で鍵無し" only.
    // Answering locally in legacy / READY would hide BD's real prompts
    // (`atras_improvement_loop`) — a legacy regression.
    if (!noKeyOidc()) return false;
    emit(ok(msg, { prompts: [] }));
    return true;
  }

  function handlePromptsGet(msg) {
    if (noKeyOidc()) {
      emit(authRequiredResult(msg));
      return true;
    }
    return false; // 鍵ありなら pass-through
  }

  function handleTrivialOk(msg) {
    // Same reasoning as handlePromptsList: local only while NEEDS_LOGIN.
    if (!noKeyOidc()) return false;
    emit(ok(msg, {}));
    return true;
  }

  function authRequiredResult(msg) {
    const reasons = [];
    try {
      const d = tokenStore && tokenStore.lastDiscard && tokenStore.lastDiscard();
      if (d) reasons.push(`discard(reason=${d.reason}, at=${d.at})`);
    } catch { /* best-effort */ }
    try {
      const f = tokenStore && tokenStore.lastAuthFailure && tokenStore.lastAuthFailure();
      if (f) reasons.push(`authFailure(code=${f.code}, at=${f.at})`);
    } catch { /* best-effort */ }
    const suffix = reasons.length ? ` (${reasons.join('; ')})` : '';
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        // 🔴 A-W1: the action instruction ("tradeos_login を実行してください")
        // used to be hardcoded here, a second copy of auth-guidance.js's
        // case.1 — this handler only ever runs for the MCP proxy responding
        // directly to a tool call, so surface is always 'mcp'.
        content: [{ type: 'text', text: `AUTH_REQUIRED: TradeOS へのログインが必要です。${g('case.1', 'mcp')}${suffix}` }],
        isError: true,
      },
    };
  }

  async function handleToolsCall(msg) {
    const name = msg && msg.params && msg.params.name;
    if (isLocalToolName(name)) {
      // 🔴 pre-await から除外（A-51）。local-tools 側の handle() に委譲。
      if (localTools && typeof localTools.handle === 'function') {
        const result = await localTools.handle(msg);
        if (result) emit(result);
        return true;
      }
      return false;
    }
    if (isRtToolName(name)) return false; // 既存の RT 経路へ
    if (noKeyOidc()) {
      emit(authRequiredResult(msg));
      return true;
    }
    return false; // pass-through
  }

  async function tryHandle(msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return false;
    const { method } = msg;
    if (!LOCAL_METHODS_ALWAYS_LOCAL.has(method) && method !== 'tools/call') return false;

    if (method === 'initialize') return handleInitialize(msg);
    if (method === 'notifications/initialized') return handleInitialized(msg);
    if (method === 'prompts/list') return handlePromptsList(msg);
    if (method === 'prompts/get') return handlePromptsGet(msg);
    if (method === 'logging/setLevel' || method === 'ping') return handleTrivialOk(msg);
    if (method === 'tools/call') return handleToolsCall(msg);
    return false;
  }

  // 0.8.2: index.js uses this when a keyed `initialize` could not reach BD.
  return { tryHandle, answerInitializeLocally };
}
