/**
 * Minimal MCP stdio client for the local MT5 bridge.
 * It deliberately exposes only tool calls; it has no trading/order API.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

type JsonObject = Record<string, unknown>;
type Pending = { resolve(value: JsonObject): void; reject(error: Error): void; timer: NodeJS.Timeout };

export class Mt5McpClient {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, Pending>();
  private started = false;
  private connecting: Promise<void> | undefined;

  constructor(private readonly command = "python", private readonly args = ["-u", "mt5-bridge/server.py"]) {}

  async connect(): Promise<void> {
    if (this.started) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.start();
    try {
      await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private async start(): Promise<void> {
    this.child = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.on("error", (error) => this.failAll(error));
    this.child.on("exit", (code, signal) =>
      this.failAll(new Error(`MT5 MCP process exited (code=${code}, signal=${signal})`)),
    );
    this.child.stderr.on("data", () => {
      // Keep diagnostics out of stdout: stdout is reserved for MCP JSON-RPC.
    });
    const initialized = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "TradingAgents-MT5-Adapter", version: "0.1.0" },
    });
    if (!initialized.protocolVersion) throw new Error("MT5 MCP server returned an invalid initialize response");
    this.notify("notifications/initialized", {});
    this.started = true;
  }

  async callTool(name: string, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
    if (!this.started) await this.connect();
    if (!/^mt5_(get_closed_candles|get_tick|get_symbol_specs|get_account_snapshot|get_open_positions|calculate_profit|calculate_position_size)$/.test(name)) {
      throw new Error(`MT5 tool is not allowlisted: ${name}`);
    }
    if (signal?.aborted) throw new Error("MT5 MCP call cancelled");
    const response = await this.request("tools/call", { name, arguments: args });
    if (response.isError === true) throw new Error(this.contentText(response) || `MT5 tool ${name} failed`);
    const structured = response.structuredContent;
    if (structured && typeof structured === "object") return structured;
    const text = this.contentText(response);
    if (!text) return response;
    try { return JSON.parse(text) as unknown; } catch { return text; }
  }

  close(): void {
    this.child?.stdin.end();
    this.child?.kill();
    this.started = false;
  }

  private contentText(response: JsonObject): string {
    const content = Array.isArray(response.content) ? response.content : [];
    return content.map((item) =>
      item && typeof item === "object" && "text" in item ? String(item.text) : "",
    ).filter(Boolean).join("\n");
  }

  private notify(method: string, params: JsonObject): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private request(method: string, params: JsonObject): Promise<JsonObject> {
    if (!this.child || !this.child.stdin.writable) return Promise.reject(new Error("MT5 MCP process is not available"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MT5 MCP request timed out: ${method}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        try {
          const message = JSON.parse(line) as JsonObject;
          if (typeof message.id === "number") {
            const pending = this.pending.get(message.id);
            if (pending) {
              clearTimeout(pending.timer);
              this.pending.delete(message.id);
              if (message.error && typeof message.error === "object") {
                pending.reject(new Error(String((message.error as JsonObject).message ?? "MCP request failed")));
              } else pending.resolve((message.result ?? {}) as JsonObject);
            }
          }
        } catch {
          this.failAll(new Error("MT5 MCP emitted invalid JSON-RPC on stdout"));
        }
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.started = false;
  }
}
