/**
 * Minimal MCP stdio client for the local read-only MT5 bridge (mt5-bridge/server.py).
 *
 * - Only allowlisted read/calculation tools can be called; there is no trading API here.
 * - The bridge process restarts on the next call after it exits (bounded by a crash-loop guard).
 * - Bridge stderr is kept as diagnostics (ring buffer + optional sink) instead of being discarded.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

type JsonObject = Record<string, unknown>;
type Pending = { resolve(value: JsonObject): void; reject(error: Error): void; timer: NodeJS.Timeout };

export const MT5_ALLOWED_TOOLS = new Set([
  "mt5_health_check",
  "mt5_get_account_snapshot",
  "mt5_get_symbol_specs",
  "mt5_get_tick",
  "mt5_get_closed_candles",
  "mt5_get_market_snapshot",
  "mt5_poll_state",
  "mt5_get_open_positions",
  "mt5_calculate_profit",
  "mt5_calculate_position_size",
]);
/** FORBIDDEN: refused even if a future bridge exposed them: /order_send|order_check|order_modify|order_close|position_close/ */
const FORBIDDEN_TOOL = /order|close_position|position_close|modify|login|trade_execute/i;

export type Mt5ClientOptions = {
  /** Python executable; default: MT5_PYTHON, else .venv\Scripts\python.exe when present, else "python". */
  command?: string;
  args?: string[];
  cwd?: string;
  /** Per-request timeout; the bridge may retry MT5 initialize several times before answering. */
  requestTimeoutMs?: number;
  /** Receives every bridge stderr line (logging). */
  onLog?: (line: string) => void;
};

export function defaultPython(cwd: string = process.cwd()): string {
  if (process.env.MT5_PYTHON?.trim()) return process.env.MT5_PYTHON.trim();
  const venv =
    process.platform === "win32"
      ? join(cwd, ".venv", "Scripts", "python.exe")
      : join(cwd, ".venv", "bin", "python");
  return existsSync(venv) ? venv : "python";
}

export class Mt5McpClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private buffer = "";
  private stderrBuffer = "";
  private readonly pending = new Map<number, Pending>();
  private started = false;
  private closed = false;
  private connecting: Promise<void> | undefined;
  private readonly logs: string[] = [];
  private recentCrashes: number[] = [];
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: Mt5ClientOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.command = options.command ?? defaultPython(this.cwd);
    this.args = options.args ?? ["-u", join("mt5-bridge", "server.py")];
    this.timeoutMs = options.requestTimeoutMs ?? 60_000;
  }

  /** The last bridge log lines, newest last. */
  recentLogs(): string[] {
    return [...this.logs];
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error("MT5 MCP client is closed");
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
    const now = Date.now();
    this.recentCrashes = this.recentCrashes.filter((t) => now - t < 60_000);
    if (this.recentCrashes.length >= 3) {
      throw new Error(
        `MT5 bridge exited 3 times within a minute; not restarting. Last log: ${this.logs.slice(-3).join(" | ")}`,
      );
    }
    this.buffer = "";
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.on("data", (chunk: string) => this.onStderr(chunk));
    child.on("error", (error) =>
      this.onExit(child, new Error(`Cannot start MT5 bridge (${this.command}): ${error.message}`)),
    );
    child.on("exit", (code, signal) =>
      this.onExit(
        child,
        new Error(`MT5 bridge exited (code=${code}, signal=${signal}). ${this.logs.slice(-2).join(" | ")}`),
      ),
    );
    try {
      const initialized = await this.request(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "TradingAgents-MT5-Adapter", version: "0.2.0" },
        },
        20_000,
      );
      if (!initialized.protocolVersion)
        throw new Error("MT5 MCP server returned an invalid initialize response");
    } catch (error) {
      if (this.child === child) this.child = undefined;
      child.kill();
      throw error;
    }
    this.notify("notifications/initialized", {});
    this.started = true;
  }

  async callTool(name: string, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
    if (!MT5_ALLOWED_TOOLS.has(name) || FORBIDDEN_TOOL.test(name)) {
      throw new Error(`MT5 tool is not allowlisted: ${name}`);
    }
    if (signal?.aborted) throw new Error("MT5 MCP call cancelled");
    if (!this.started) await this.connect();
    const response = await this.request("tools/call", { name, arguments: args }, this.timeoutMs, signal);
    if (response.isError === true) throw new Error(this.contentText(response) || `MT5 tool ${name} failed`);
    const structured = response.structuredContent;
    if (structured && typeof structured === "object") {
      // FastMCP wraps non-object returns as {result: ...}; tools here return objects.
      return structured;
    }
    const text = this.contentText(response);
    if (!text) return response;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  close(): void {
    this.closed = true;
    this.started = false;
    this.failAll(new Error("MT5 MCP client closed"));
    const child = this.child;
    this.child = undefined;
    if (child) {
      child.stdin.end();
      // Give the bridge a moment to run mt5.shutdown() via atexit, then make sure it is gone.
      const timer = setTimeout(() => child.kill(), 1500);
      timer.unref();
      child.once("exit", () => clearTimeout(timer));
    }
  }

  private contentText(response: JsonObject): string {
    const content = Array.isArray(response.content) ? response.content : [];
    return content
      .map((item) => (item && typeof item === "object" && "text" in item ? String(item.text) : ""))
      .filter(Boolean)
      .join("\n");
  }

  private notify(method: string, params: JsonObject): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private request(
    method: string,
    params: JsonObject,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JsonObject> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error("MT5 MCP process is not available"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(new Error("MT5 MCP call cancelled"));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`MT5 MCP request timed out after ${timeoutMs} ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        let message: JsonObject | undefined;
        try {
          message = JSON.parse(line) as JsonObject;
        } catch {
          this.log(`non-JSON on bridge stdout ignored: ${line.slice(0, 200)}`);
        }
        if (message && typeof message.id === "number") {
          const pending = this.pending.get(message.id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(message.id);
            if (message.error && typeof message.error === "object") {
              pending.reject(
                new Error(String((message.error as JsonObject).message ?? "MCP request failed")),
              );
            } else pending.resolve((message.result ?? {}) as JsonObject);
          }
        }
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  private onStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    let newline = this.stderrBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stderrBuffer.slice(0, newline).trimEnd();
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      if (line) this.log(line);
      newline = this.stderrBuffer.indexOf("\n");
    }
  }

  private log(line: string): void {
    this.logs.push(line);
    if (this.logs.length > 200) this.logs.shift();
    this.options.onLog?.(line);
  }

  private onExit(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.started = false;
    if (!this.closed) {
      this.recentCrashes.push(Date.now());
      this.log(error.message);
    }
    this.failAll(error);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
