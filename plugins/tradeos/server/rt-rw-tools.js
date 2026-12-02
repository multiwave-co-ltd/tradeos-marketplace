// TradeOS MCP client — RT write (tradeosjprtrw) tool definitions.
//
// 🔴 0.8.0: the 3rd upstream `/mcp/jp-rw` (RT の書き込み用 MCP). This file is the
// single source of truth for the write-tool NAMES the client routes to that
// upstream, and for the manifest.json tools[] rows (name + description only —
// a one-way reduction of this file; never edit those rows independently).
//
// Unlike RT_TOOLS_FALLBACK, this bundle is NOT advertised when the write
// upstream fails (403 = outside the allowlist / 401 / unreachable): the write
// tools simply drop out of tools/list and BD + RT read keep working. It exists
// for routing (a tools/call for one of these names goes to the write upstream
// even when the client still holds an older tools/list) and for the manifest.
//
// Transcribed from origin/main
//   atras.product.tradeosjprtrw.core/.../atrasrtmcpadmin/tool/Rt*Tool.java
// (registration order of RtAdminMcpServerDefinition.apply — 15 tools,
// atrasrt-admin-mcp 1.0.0) on 2026-11-29. The server's tools/list is the
// truth at runtime; re-transcribe when the server changes a tool.

export const RT_RW_TOOLS =
[
  {
    "name": "rt_emergency_stop",
    "description": "Immediately stop live trading for a basket/strategy of YOUR account (URGENT STOP_TRADE). This is the only same-day way to halt live REAL order firing — disabling a strategy does not take effect until the next business day. IRREVERSIBLE today: it cannot be resumed the same day (recovery is next-day start or re-sending the basket). It STOPS trading but does NOT close open positions — close them first if needed. Works 24/7.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID to stop"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID within the basket (omit for the whole basket)"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_cancel_new_orders",
    "description": "Cancel pending NEW (entry) orders for a basket/strategy of YOUR account, without closing any open positions. direction: all (default) / sell / buy. Allowed 8:30–15:30 JST.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID (omit for the whole basket)"
        },
        "direction": {
          "type": "string",
          "description": "Which new orders to cancel: 'all' (default), 'sell', or 'buy'"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_cancel_orders",
    "description": "Cancel working orders for a basket/strategy of YOUR account. target: all (default) / close_sell / close_buy / by_id (requires order_id). Allowed 8:30–15:30 JST.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID (omit for the whole basket)"
        },
        "target": {
          "type": "string",
          "description": "What to cancel: 'all' (default), 'close_sell', 'close_buy', or 'by_id'"
        },
        "order_id": {
          "type": "string",
          "description": "Order id (orderidlocal) — required only when target='by_id'"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_close_positions",
    "description": "Close open REAL positions for a basket/strategy of YOUR account. which: all (default) / profit / loss / leftover / by_id (requires open_id). This closes real positions at market via the engine. Allowed 8:30–15:30 JST.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID (omit for the whole basket)"
        },
        "which": {
          "type": "string",
          "description": "Which positions to close: 'all' (default), 'profit', 'loss', 'leftover', or 'by_id'"
        },
        "open_id": {
          "type": "string",
          "description": "Open position id (openid) — required only when which='by_id'"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_flatten",
    "description": "Flatten a basket/strategy of YOUR account: cancel new orders AND close positions in one action. side: all (default) / sell / buy. Allowed 8:30–15:30 JST.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID (omit for the whole basket)"
        },
        "side": {
          "type": "string",
          "description": "Which side to flatten: 'all' (default), 'sell', or 'buy'"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_exclude_symbols",
    "description": "Exclude symbols from new entry for a basket/strategy of YOUR account (they will not open new positions). mode: all (default) / by_id (requires order_id). Allowed 7:45–8:29:59 JST.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID (omit for the whole basket)"
        },
        "mode": {
          "type": "string",
          "description": "'all' (default) or 'by_id'"
        },
        "order_id": {
          "type": "string",
          "description": "Order id (orderidlocal) identifying the symbol — required only when mode='by_id'"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_resume_trading",
    "description": "Resume live trading (re-arm) for a basket/strategy of YOUR account so it can open new positions again. RISK-ADDING. Works 24/7. IMPORTANT: this does NOT work on a basket you previously emergency-stopped (STOP_TRADE) — that requires next-day start or re-sending the basket. Group scope is not supported.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID (omit for the whole basket)"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_unexclude_symbols",
    "description": "Re-admit a previously excluded symbol for a basket/strategy of YOUR account so it can open new positions again (re-arm, RISK-ADDING). Requires symbol_id. Allowed 7:45–8:29:59 JST. Group scope is not supported; 'unexclude all' is not available.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID (omit for the whole basket)"
        },
        "symbol_id": {
          "type": "string",
          "description": "Order id (orderidlocal) identifying the excluded symbol to re-admit"
        }
      },
      "required": [
        "sbid",
        "symbol_id"
      ]
    }
  },
  {
    "name": "rt_adjust_strategy_money",
    "description": "Record a cash deposit or withdrawal against ONE strategy of YOUR account's basket. This appends to the strategy's money ledger (used for buying-power) and refreshes the live engine. It does NOT place any order. Applies to REAL/SIM/FWD alike.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID within the basket"
        },
        "amount": {
          "type": "number",
          "description": "Positive cash amount to deposit or withdraw (account currency)"
        },
        "direction": {
          "type": "string",
          "description": "'deposit' (default) or 'withdraw'"
        },
        "effective_date": {
          "type": "string",
          "description": "Effective date yyyy/MM/dd or yyyyMMdd (default: today)"
        },
        "note": {
          "type": "string",
          "description": "Optional free-text note"
        }
      },
      "required": [
        "sbid",
        "sid",
        "amount"
      ]
    }
  },
  {
    "name": "rt_adjust_basket_money",
    "description": "Record a cash deposit or withdrawal against a whole basket of YOUR account. For RATIO baskets the full amount is then split across the strategies by their allocation percentages; FIXED/AUTO_MAX baskets record the basket amount only. The basket's minimum-maintenance-funds ratio is NOT deducted here — it is applied when orders are sized, so the recorded per-strategy figures are gross. This does NOT place any order. Applies to REAL/SIM/FWD alike.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "amount": {
          "type": "number",
          "description": "Positive cash amount to deposit or withdraw (account currency)"
        },
        "direction": {
          "type": "string",
          "description": "'deposit' (default) or 'withdraw'"
        },
        "effective_date": {
          "type": "string",
          "description": "Effective date yyyy/MM/dd or yyyyMMdd (default: today)"
        },
        "note": {
          "type": "string",
          "description": "Optional free-text note"
        }
      },
      "required": [
        "sbid",
        "amount"
      ]
    }
  },
  {
    "name": "rt_reset_money",
    "description": "Permanently delete the ENTIRE money-adjustment ledger (all dates) for a basket (scope='basket', default) or one strategy (scope='strategy', requires sid) of YOUR account. This is IRREVERSIBLE and clears all recorded deposits/withdrawals for that scope. It does NOT place any order.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID"
        },
        "scope": {
          "type": "string",
          "description": "'basket' (default; wipes the whole basket's money ledger) or 'strategy' (one strategy)"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID — required only when scope='strategy'"
        }
      },
      "required": [
        "sbid"
      ]
    }
  },
  {
    "name": "rt_set_strategy_enabled",
    "description": "Enable or disable ONE strategy of YOUR account. Enabling allows the strategy to trade from the NEXT business day (it does not start today); disabling stops NEW entries from the next business day but does NOT stop today's trading or close open positions (use the emergency-stop/close tools for that). This does NOT place any order.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID (as shown to you; SIM/FWD baskets include the #SIM/#FWD suffix)"
        },
        "sid": {
          "type": "string",
          "description": "Strategy ID within the basket"
        },
        "enabled": {
          "type": "boolean",
          "description": "true to enable (allow trading from the next business day), false to disable"
        }
      },
      "required": [
        "sbid",
        "sid",
        "enabled"
      ]
    }
  },
  {
    "name": "rt_set_basket_enabled",
    "description": "Enable or disable EVERY strategy in one basket of YOUR account at once. Enabling allows them to trade from the NEXT business day; disabling stops NEW entries from the next business day but does NOT stop today's trading or close open positions (use the emergency-stop/close tools for that). This does NOT place any order.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "Strategy basket ID (SIM/FWD baskets include the #SIM/#FWD suffix)"
        },
        "enabled": {
          "type": "boolean",
          "description": "true to enable every strategy in the basket (from the next business day), false to disable"
        }
      },
      "required": [
        "sbid",
        "enabled"
      ]
    }
  },
  {
    "name": "rt_transfer_basket",
    "description": "Send a strategy basket to YOUR live (REAL) trading account. Provide the bundle from get_basket_xml_bundle. The basket is created/updated DISABLED — it starts trading only after you enable it, from the next business day. After transferring, you may offer to add a SIMULATION or FORWARD-TEST variant (rt_create_sim_variant). This does NOT place any order.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "basket_xml": {
          "type": "string",
          "description": "The basket definition XML (the 'basket_xml' field of a get_basket_xml_bundle result)"
        },
        "strategies": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "The member strategy definition XMLs (the 'members[].filedata' values from the bundle)"
        }
      },
      "required": [
        "basket_xml",
        "strategies"
      ]
    }
  },
  {
    "name": "rt_create_sim_variant",
    "description": "Create a SIMULATION (#SIM) or FORWARD-TEST (#FWD) variant of one of YOUR REAL strategy baskets. The variant runs alongside the original (it does NOT change the original's mode). It is created DISABLED and starts trading only after you enable it. By default the base basket's funds are copied into the variant (set copyMoney=false to start it with zero money). This does NOT place any order.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sbid": {
          "type": "string",
          "description": "The REAL strategy basket ID (as shown to you, with NO #SIM/#FWD suffix) to create a variant of"
        },
        "kind": {
          "type": "string",
          "enum": [
            "SIM",
            "FWD"
          ],
          "description": "SIM = run a simulation on real market data; FWD = a rolling forward-test"
        },
        "copyMoney": {
          "type": "boolean",
          "description": "true (default) copies the base basket's deposited funds into the new variant so it is funded like the original; false starts the variant with zero money"
        }
      },
      "required": [
        "sbid",
        "kind"
      ]
    }
  }
];

export const RT_RW_TOOL_NAMES = RT_RW_TOOLS.map((t) => t.name);
