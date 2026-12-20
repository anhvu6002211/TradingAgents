import { z } from "zod";
import { proposalIdSchema } from "./entry-contract.js";
import { defineTool, type Tool } from "../tools/tool.js";
import type { Mt5McpClient } from "./mt5-mcp-client.js";

/** Anything that can call the bridge (the real MCP client, or a fake in tests). */
export type Mt5Caller = {
  callTool(...args: [...Parameters<Mt5McpClient["callTool"]>, run?: string, proposalId?: string]): Promise<unknown>;
};

const symbol = z.string().min(3).max(32);
const symbolInput = z.object({ symbol }).strict();
const anyOutput = z.unknown();
const SOURCE = "MetaTrader 5 via local read-only MCP bridge";

function field(payload: unknown, key: string): unknown {
  return payload && typeof payload === "object" ? (payload as Record<string, unknown>)[key] : undefined;
}

function summarize(name: string, payload: unknown, subject: string): string {
  if (name === "mt5_get_market_snapshot") {
    const allowed = field(payload, "analysis_allowed");
    const reasons = field(payload, "hold_reasons");
    return allowed === true
      ? `${subject}: MT5 data clean, analysis allowed.`
      : `${subject}: HOLD - ${Array.isArray(reasons) ? reasons.join("; ") : "data not usable"}`;
  }
  if (name === "mt5_calculate_position_size") {
    const decision = field(payload, "decision");
    const volume = field(payload, "volume");
    const reasons = field(payload, "reasons");
    return decision === "RISK_APPROVED"
      ? `${subject}: Risk Engine approved ${volume} lot (calculation only).`
      : `${subject}: Risk Engine HOLD - ${Array.isArray(reasons) ? reasons.join("; ") : "rejected"}`;
  }
  if (name === "mt5_health_check") {
    return field(payload, "connected") === true
      ? "MT5 connected."
      : `MT5 NOT connected: ${String(field(payload, "error"))}`;
  }
  return `${name} returned MT5 data for ${subject}.`;
}

async function answer(client: Mt5Caller, name: string, args: Record<string, unknown>, signal: AbortSignal, run?: string, proposalId?: string) {
  const payload = await client.callTool(name, args, signal, run, proposalId);
  const subject = String(args.symbol ?? "account");
  const asOf = field(payload, "as_of_utc") ?? field(payload, "checked_at_utc");
  return {
    payload,
    provenance: {
      source: SOURCE,
      subject,
      ...(typeof asOf === "string" ? { as_of: asOf } : {}),
      notes: ["Read-only MT5 data. Timestamps are UTC. Missing or stale data means HOLD."],
    },
    summary: summarize(name, payload, subject),
  };
}

/** Explicitly allowlisted read-only tools. No order/modify/close operations exist here. */
export function createMt5Tools(client: Mt5Caller): Tool[] {
  return [
    defineTool({
      name: "mt5_health_check",
      description:
        "Real MT5 connection status (broker server, account currency/type). If not connected, every decision is HOLD.",
      kind: "data",
      parallelSafe: true,
      input: z.object({}).strict(),
      output: anyOutput,
      run: (_input, context) => answer(client, "mt5_health_check", {}, context.signal),
    }),
    defineTool({
      name: "mt5_get_market_snapshot",
      description:
        "Call first. One timestamped bundle: completed H4/H1/M15 candles (UTC), latest tick and spread, broker specs, data-quality report, analysis_allowed and hold_reasons. If analysis_allowed is false the decision must be HOLD.",
      kind: "data",
      parallelSafe: true,
      input: symbolInput,
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_market_snapshot", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_market_context",
      description:
        "Read-only shared closed-bar evidence: regimes, alignment, broker tick-volume profile, VWAP and M15 watch levels. Never an executable signal or real order flow.",
      kind: "data",
      parallelSafe: true,
      input: symbolInput,
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_market_context", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_closed_candles",
      description:
        "Read more completed MT5 candles with a quality report. Allowed timeframes: H4, H1, M15. Never includes the forming candle.",
      kind: "data",
      parallelSafe: true,
      input: z
        .object({
          symbol,
          timeframe: z.enum(["H4", "H1", "M15"]),
          count: z.number().int().min(10).max(2000).default(200),
        })
        .strict(),
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_closed_candles", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_tick",
      description: "Read the latest MT5 Bid/Ask, spread in points, UTC time and freshness.",
      kind: "data",
      parallelSafe: true,
      input: symbolInput,
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_tick", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_symbol_specs",
      description: "Read live broker contract, tick and volume specifications and an eligibility verdict.",
      kind: "data",
      parallelSafe: true,
      input: symbolInput,
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_symbol_specs", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_account_snapshot",
      description:
        "Read MT5 balance, equity, margin, free margin, margin level and currency. Never changes account state.",
      kind: "data",
      parallelSafe: true,
      input: z.object({}).strict(),
      output: anyOutput,
      run: (_input, context) => answer(client, "mt5_get_account_snapshot", {}, context.signal),
    }),
    defineTool({
      name: "mt5_get_open_positions",
      description:
        "Read open positions with stop-loss risk and commission. Positions without a stop loss have UNKNOWN risk (never zero).",
      kind: "data",
      parallelSafe: true,
      input: z.object({}).strict(),
      output: anyOutput,
      run: (_input, context) => answer(client, "mt5_get_open_positions", {}, context.signal),
    }),
    defineTool({
      name: "mt5_calculate_position_size",
      description:
        "Deterministic Risk Engine (not AI). Returns RISK_APPROVED with volume, or HOLD with every failed check (spread, tick age, costs, stops level, existing risk, 1%/1% caps, margin). Limits are operator settings. Does not place an order.",
      kind: "data",
      parallelSafe: false,
      input: z
        .object({
          symbol,
          side: z.enum(["buy", "sell"]),
          entry_price: z.number().positive(),
          stop_loss_price: z.number().positive(),
          proposal_id: proposalIdSchema.describe("Use the Trader proposal_id; a distinct ID for each alternative."),
        })
        .strict(),
      output: anyOutput,
      run: (input, context) => {
        // Only the engine supplies the run identity. Proposal IDs are local, not MCP arguments.
        const { proposal_id, ...args } = input;
        return answer(client, "mt5_calculate_position_size", args, context.signal, context.evidence?.run, proposal_id);
      },
    }),
    defineTool({
      name: "mt5_calculate_profit",
      description:
        "Calculate hypothetical profit/loss in account currency (MT5 order_calc_profit); does not place or modify orders.",
      kind: "data",
      parallelSafe: true,
      input: z
        .object({
          symbol,
          side: z.enum(["buy", "sell"]),
          volume: z.number().positive(),
          entry_price: z.number().positive(),
          exit_price: z.number().positive(),
        })
        .strict(),
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_calculate_profit", input, context.signal),
    }),
  ];
}
