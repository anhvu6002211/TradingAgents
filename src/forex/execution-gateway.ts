/** Serialize all writes and recheck permissions inside the critical section. */
import type { AutoTradingController } from "./auto-controller.js";
import type { Mt5Caller } from "./mt5-tools.js";
import { MAX_OPEN_ORDERS } from "./order-queue.js";

export type ExecutionRequest =
  | {
      action: "open";
      automatic: boolean;
      expiresAt: number;
      symbol: string;
      side: "buy" | "sell";
      entry_price: number;
      volume: number;
      stop_loss: number;
      take_profit?: number;
    }
  | { action: "modify"; ticket: number; stop_loss: number }
  | { action: "close"; ticket: number; volume: number };

export type ExecutionResult = {
  ok: boolean;
  action: ExecutionRequest["action"];
  at: string;
  detail: string;
  result?: Record<string, unknown>;
};

export class ExecutionGateway {
  private inFlight: Promise<unknown> = Promise.resolve();
  private uncertain = false;

  constructor(
    private readonly mt5: Mt5Caller,
    private readonly tradingEnabled: () => boolean,
    private readonly controller: AutoTradingController,
  ) {}

  execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const version = this.controller.version;
    const run = this.inFlight.then(() => this.runOnce(request, version));
    this.inFlight = run.catch(() => undefined);
    return run;
  }

  private async runOnce(request: ExecutionRequest, version: number): Promise<ExecutionResult> {
    const action = request.action;
    const at = new Date().toISOString();
    const refuse = (detail: string) => ({ ok: false, action, at, detail });
    const allowed = () =>
      this.controller.version === version &&
      this.tradingEnabled() &&
      this.controller.canExecute() &&
      (request.action === "open"
        ? Date.now() < request.expiresAt && (request.automatic === false || this.controller.canAutoEntry())
        : this.controller.canAutoManage());
    if (!allowed()) return refuse("Trading disabled, permission changed or signal expired");
    if (this.uncertain) return refuse("Unconfirmed write: verify MT5 before restarting the desk");
    let submitted = false;
    try {
      let tool: string;
      let args: Record<string, unknown>;
      let flag: string;
      if (request.action === "open") {
        const { symbol, side, volume, entry_price, stop_loss, take_profit } = request;
        if (![volume, entry_price, stop_loss].every((v) => Number.isFinite(v) && v > 0))
          return refuse("Invalid price or volume");
        const open = (await this.mt5.callTool("mt5_get_open_positions", {})) as {
          positions?: unknown[];
          count?: number;
        };
        if (
          !Array.isArray(open?.positions) ||
          open.count !== open.positions.length ||
          open.positions.length >= MAX_OPEN_ORDERS
        )
          return refuse("Account not flat or position count unknown");
        const check = (await this.mt5.callTool("mt5_calculate_position_size", {
          symbol,
          side,
          entry_price,
          stop_loss_price: stop_loss,
        })) as { decision?: string; approved?: boolean; volume?: number };
        if (
          check?.decision !== "RISK_APPROVED" ||
          check.approved !== true ||
          typeof check.volume !== "number" ||
          !Number.isFinite(check.volume) ||
          volume > check.volume
        )
          return refuse("Risk Engine rejected the new preflight or reduced maximum volume");
        tool = "mt5_place_order";
        flag = "placed";
        args = {
          symbol,
          side,
          entry_price,
          volume,
          stop_loss,
          ...(take_profit !== undefined ? { take_profit } : {}),
        };
      } else if (request.action === "modify") {
        tool = "mt5_modify_position";
        flag = "modified";
        args = { ticket: request.ticket, stop_loss: request.stop_loss };
      } else {
        if (request.action !== "close" || !Number.isFinite(request.volume) || request.volume <= 0)
          return refuse("Explicit partial volume required");
        tool = "mt5_close_position";
        flag = "closed";
        args = { ticket: request.ticket, volume: request.volume };
      }
      if (!allowed()) return refuse("Permission changed during preflight or signal expired");
      submitted = true;
      const result = (await this.mt5.callTool(tool, args)) as Record<string, unknown>;
      if (result?.[flag] !== true) throw new Error("Missing broker confirmation");
      return { ok: true, action, at, detail: `${action} confirmed by the bridge`, result };
    } catch (error) {
      if (submitted) {
        this.uncertain = true;
        this.controller.setEmergencyStop(true);
      }
      return refuse(
        (submitted ? "Write unconfirmed; verify MT5. " : "Preflight failed. ") +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
}
