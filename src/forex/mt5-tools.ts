import { z } from "zod";
import { defineTool, type Tool } from "../tools/tool.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";

const symbolInput = z.object({ symbol: z.string().min(1).max(32) }).strict();
const anyOutput = z.unknown();

async function answer(client: Mt5McpClient, name: string, args: Record<string, unknown>, signal: AbortSignal) {
  const payload = await client.callTool(name, args, signal);
  return {
    payload,
    provenance: { source: "MetaTrader 5 via local read-only MCP", subject: String(args.symbol ?? name) },
    summary: `${name} returned MT5 data.`,
  };
}

/** Seven explicitly allowlisted read-only tools. No order/modify/close operations exist here. */
export function createMt5Tools(client: Mt5McpClient): Tool[] {
  return [
    defineTool({
      name: "mt5_get_closed_candles",
      description: "Read completed MT5 candles only. Allowed timeframes: H4, H1, M15.",
      kind: "data", parallelSafe: true,
      input: z.object({ symbol: z.string().min(1).max(32), timeframe: z.enum(["H4", "H1", "M15"]), count: z.number().int().min(10).max(2000).default(200) }).strict(),
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_closed_candles", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_tick", description: "Read the latest MT5 Bid/Ask tick.", kind: "data", parallelSafe: true,
      input: symbolInput, output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_tick", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_symbol_specs", description: "Read broker tick, contract and volume specifications.", kind: "data", parallelSafe: true,
      input: symbolInput, output: anyOutput,
      run: (input, context) => answer(client, "mt5_get_symbol_specs", input, context.signal),
    }),
    defineTool({
      name: "mt5_get_account_snapshot", description: "Read MT5 account balance, equity and currency. Never changes account state.", kind: "data", parallelSafe: true,
      input: z.object({}).strict(), output: anyOutput,
      run: (_input, context) => answer(client, "mt5_get_account_snapshot", {}, context.signal),
    }),
    defineTool({
      name: "mt5_get_open_positions", description: "Read open positions and risk-to-stop estimates. Positions without a stop loss are marked unknown.", kind: "data", parallelSafe: true,
      input: z.object({}).strict(), output: anyOutput,
      run: (_input, context) => answer(client, "mt5_get_open_positions", {}, context.signal),
    }),

    defineTool({
      name: "mt5_calculate_position_size",
      description: "Calculate risk-capped volume using live account balance, broker specifications and existing position risk. Risk limits are operator settings, not model inputs. Does not place an order.",
      kind: "compute", parallelSafe: false,
      input: z.object({ symbol: z.string().min(1).max(32), side: z.enum(["buy", "sell"]), entry_price: z.number().positive(), stop_loss_price: z.number().positive() }).strict(),
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_calculate_position_size", input, context.signal),
    }),
    defineTool({
      name: "mt5_calculate_profit", description: "Calculate hypothetical profit/loss in account currency; does not place or modify orders.", kind: "compute", parallelSafe: true,
      input: z.object({ symbol: z.string().min(1).max(32), side: z.enum(["buy", "sell"]), volume: z.number().positive(), entry_price: z.number().positive(), exit_price: z.number().positive() }).strict(),
      output: anyOutput,
      run: (input, context) => answer(client, "mt5_calculate_profit", input, context.signal),
    }),
  ];
}
