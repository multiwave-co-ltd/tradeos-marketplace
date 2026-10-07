// 🔴 G6 note: adapted from the `.mcpb` build's bd-tools.test.mjs. This plugin
// has no manifest.json (Claude Code plugins declare no static tool catalog —
// see manifest-consistency.test.mjs's header), so the one test that
// cross-matched BD_TOOLS_FALLBACK against manifest.json's tools[] array does
// not apply here and is omitted. Everything else exercises the SAME shared
// bd-tools.js / local-tools.js production code and is unchanged.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BD_TOOLS_FALLBACK,
  BD_INSTRUCTIONS_FALLBACK,
  BD_CAPABILITIES_FALLBACK,
  BD_PROTOCOL_VERSION,
  BD_SNAPSHOT_META,
} from '../bd-tools.js';

test('BD_TOOLS_FALLBACK has exactly 45 entries', () => {
  assert.equal(BD_TOOLS_FALLBACK.length, 45);
});

test('every BD_TOOLS_FALLBACK entry is a structurally complete MCP Tool object', () => {
  for (const t of BD_TOOLS_FALLBACK) {
    assert.equal(typeof t.name, 'string');
    assert.ok(t.name.length > 0);
    assert.equal(typeof t.description, 'string');
    assert.ok(t.description.length > 0);
    assert.equal(typeof t.inputSchema, 'object');
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(typeof t.inputSchema.properties, 'object');
    assert.ok(Array.isArray(t.inputSchema.required));
  }
});

test('BD_TOOLS_FALLBACK names have no duplicates', () => {
  const names = BD_TOOLS_FALLBACK.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
});

test('no BD_TOOLS_FALLBACK entry uses the rt_ prefix (that is rt-tools.js territory)', () => {
  for (const t of BD_TOOLS_FALLBACK) {
    assert.ok(!t.name.startsWith('rt_'), `${t.name} should not carry the rt_ prefix`);
  }
});

test('the gated get_basket_xml_bundle tool is excluded (not registered live)', () => {
  assert.ok(!BD_TOOLS_FALLBACK.some((t) => t.name === 'get_basket_xml_bundle'));
});

test('known multi-param tools keep real (non-empty) input schemas', () => {
  const byName = Object.fromEntries(BD_TOOLS_FALLBACK.map((t) => [t.name, t]));
  const quickBt = byName.quick_backtest;
  assert.ok(quickBt, 'quick_backtest must be present');
  assert.ok(Object.keys(quickBt.inputSchema.properties).length >= 5);
  assert.ok(quickBt.inputSchema.required.includes('start_date'));
  assert.ok(quickBt.inputSchema.required.includes('end_date'));

  const createBasket = byName.create_portfolio_basket;
  assert.ok(createBasket);
  assert.ok(createBasket.inputSchema.properties.strategies);
  assert.equal(createBasket.inputSchema.properties.strategies.type, 'array');
});

test('BD_INSTRUCTIONS_FALLBACK is the captured 2,388-character instructions text', () => {
  assert.equal(typeof BD_INSTRUCTIONS_FALLBACK, 'string');
  assert.equal(BD_INSTRUCTIONS_FALLBACK.length, 2388);
  assert.match(BD_INSTRUCTIONS_FALLBACK, /iTRADE BUILDER/);
});

test('BD_CAPABILITIES_FALLBACK matches McpServerBuilder.createServerBuilder()', () => {
  assert.deepEqual(BD_CAPABILITIES_FALLBACK, {
    logging: {},
    prompts: { listChanged: true },
    tools: { listChanged: true },
  });
});

test('BD_PROTOCOL_VERSION and BD_SNAPSHOT_META are present and well-formed', () => {
  assert.equal(typeof BD_PROTOCOL_VERSION, 'string');
  assert.ok(BD_PROTOCOL_VERSION.length > 0);
  assert.equal(typeof BD_SNAPSHOT_META.capturedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(BD_SNAPSHOT_META.capturedAt)));
  assert.equal(typeof BD_SNAPSHOT_META.serverVersion, 'string');
  assert.match(BD_SNAPSHOT_META.serverVersion, /atrasbt-mcp/);
});
