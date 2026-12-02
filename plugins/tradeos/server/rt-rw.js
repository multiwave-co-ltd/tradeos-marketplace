// TradeOS MCP client — RT write upstream (`/mcp/jp-rw`) policy helpers (0.8.0).
//
// Pure functions only (no env, no I/O) so the wording and the routing rule can
// be tested without spawning index.js. index.js wires them.
//
// 🔴 The write upstream is the 3rd leg. Its failures must never cost the user
// BD or RT read: a 403 (outside the allowlist), a 401, or an unreachable
// server only removes the write tools from tools/list, and a direct tools/call
// for a write tool answers with one of the texts below.

import { RT_RW_TOOL_NAMES } from './rt-rw-tools.js';
import { RT_TOOLS_FALLBACK } from './rt-tools.js';

const RT_READ_NAMES = new Set(RT_TOOLS_FALLBACK.map((t) => t.name));

// A name is routed to the write upstream when the static bundle declares it,
// or when the write upstream's own tools/list advertised it (`learned`) — so
// a tool the server adds later is reachable without a client release. A name
// the RT read bundle declares never goes to the write upstream (no ambiguity).
// `blocked` = names that ever collided with another leg (sticky for the
// process): they are never sent to the write upstream, so the list and the
// routing can not disagree.
export function isRwToolName(name, learned = new Set(), blocked = new Set()) {
  if (typeof name !== 'string') return false;
  if (RT_READ_NAMES.has(name) || blocked.has(name)) return false;
  return RT_RW_TOOL_NAMES.includes(name) || learned.has(name);
}

// Drop write tools whose name collides with any other leg's tool, and report
// the collisions. The other legs win (BD / RT read / local tools were there
// first; a write tool must never shadow them).
export function filterRwCollisions(rwTools, otherLists) {
  const taken = new Set();
  for (const list of otherLists) for (const t of list || []) taken.add(t.name);
  const kept = [];
  const collisions = [];
  for (const t of rwTools || []) {
    if (!t || typeof t.name !== 'string') continue;
    if (taken.has(t.name)) collisions.push(t.name);
    else kept.push(t);
  }
  return { kept, collisions };
}

export const ENTITLEMENT_INACTIVE = 'entitlement_inactive';

function entitlementCodeOf(result) {
  if (!result || result.isError !== true) return null;
  const sc = result.structuredContent;
  if (sc && typeof sc === 'object' && sc.code === ENTITLEMENT_INACTIVE) return ENTITLEMENT_INACTIVE;
  const first = Array.isArray(result.content) ? result.content.find((c) => c && c.type === 'text') : null;
  if (first && typeof first.text === 'string' && first.text.startsWith(`${ENTITLEMENT_INACTIVE}:`)) {
    return ENTITLEMENT_INACTIVE;
  }
  return null;
}

// The server refuses the risk-ADDING write tools of an expired user with
// HTTP 200 / isError:true / code=entitlement_inactive. Replace the text with
// one the user can act on (what was refused, what still works, where to
// renew). The server's own sentence (it carries the plan-selection URL) is
// kept after ours; structuredContent is left as-is for the assistant.
export function rewriteEntitlementDenial(reply) {
  if (!reply || !reply.result || entitlementCodeOf(reply.result) !== ENTITLEMENT_INACTIVE) return reply;
  const sc = reply.result.structuredContent;
  const serverText = sc && typeof sc.message === 'string' ? sc.message : '';
  const text = 'ご利用期間が終了しているため、この操作は実行していません（実行されたものはありません）。'
    + '取引を増やす側の操作（バスケットの送信・有効化・シミュレーション／フォワードテストの追加・資金の調整・稼働の再開・除外の解除など）は、'
    + 'ご契約が有効な間だけ行えます。'
    + '緊急停止・手仕舞い（建玉の決済）・注文の取消・新規注文の取消・銘柄の除外は、期限が切れていても引き続き行えます。'
    + (serverText ? `\n${serverText}` : '');
  return {
    ...reply,
    result: { ...reply.result, content: [{ type: 'text', text }], isError: true },
  };
}

// What the user reads when a write-tool call produced no reply of its own.
// `fallback(kind)` supplies the RT read texts for kinds this module does not
// own (no RT key yet / legacy key issuance), so those stay single-sourced.
export function rwToolErrorText(kind, fallback) {
  if (kind === 'MCP_DENIED') {
    return 'このアカウントでは、リアルトレードの取引操作（停止・取消・手仕舞い・資金の調整・バスケットの送信など）'
      + 'をまだご利用いただけません。操作は実行していません。'
      + '照会（建玉・注文・資金・成績などの確認）とバックテストはそのままご利用いただけます。';
  }
  if (kind === 'RW_UNAUTHORIZED') {
    return 'リアルトレードの取引操作の接続で認証が通りませんでした。操作は実行していません。'
      + '`tradeos_auth_status` で状態を確認し、必要なら TradeOS に再ログインしてください。';
  }
  if (kind === 'RW_LEGACY_MODE') {
    return 'リアルトレードの取引操作は TradeOS ログインでご利用いただけます。従来方式（ユーザー名・パスワード）では使えません。'
      + '操作は実行していません。「Configure」の2欄を空にして再起動し、「TradeOS にログイン」と入力してください。'
      + '照会（建玉・注文・資金・成績などの確認）とバックテストはそのままご利用いただけます。';
  }
  if (kind === 'RW_UNREACHABLE') {
    return 'リアルトレードの取引操作のサーバーに接続できませんでした。操作は実行していません。'
      + '少し時間をおいて、もう一度お試しください。照会（建玉・注文・資金・成績などの確認）とバックテストはそのままご利用いただけます。';
  }
  if (kind === 'TRANSPORT' || !kind) {
    return 'リアルトレードの取引操作の結果を確認できませんでした（接続に問題が発生しました）。'
      + '操作がサーバーに届いて実行されている可能性があります。同じ操作をもう一度行う前に、'
      + '建玉・注文・稼働状況の照会で結果を確かめてください。';
  }
  return fallback(kind);
}
