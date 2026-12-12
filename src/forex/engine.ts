import type { Engine } from "../engine/engine.js";
import { createEngine, type EngineSettings } from "../engine/factory.js";
import { createForexCatalog } from "./catalog.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { createMt5Tools } from "./mt5-tools.js";

/**
 * Opt-in Forex composition. Includes six Forex analysts and the local read-only MT5 tools.
 * The MCP process starts lazily on the first MT5 tool call. Call close() when the session ends.
 * BalancedAnalysisGate is exported separately; the caller must gate full AI runs with it.
 */
export function createForexMt5Engine(settings: EngineSettings): { engine: Engine; close(): void } {
  const mt5 = new Mt5McpClient();
  const engine = createEngine({
    ...settings,
    catalog: createForexCatalog(settings.catalog),
    extraTools: [...(settings.extraTools ?? []), ...createMt5Tools(mt5)]
  });
  return { engine, close: () => mt5.close() };
}
