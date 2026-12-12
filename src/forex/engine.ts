import type { Engine } from "../engine/engine.js";
import { createEngine, type EngineSettings } from "../engine/factory.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { createMt5Tools } from "./mt5-tools.js";

/**
 * Opt-in composition helper. The local MCP process starts lazily on the first MT5 tool call.
 * Call close() when the session ends to stop the child process.
 */
export function createForexMt5Engine(settings: EngineSettings): { engine: Engine; close(): void } {
  const mt5 = new Mt5McpClient();
  const engine = createEngine({ ...settings, extraTools: [...(settings.extraTools ?? []), ...createMt5Tools(mt5)] });
  return { engine, close: () => mt5.close() };
}
