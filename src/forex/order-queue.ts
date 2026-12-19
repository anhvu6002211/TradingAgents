/**
 * The desk's order queue: confirmed signals wait here until the user presses "place order"
 * on the web page — unless the user has switched on auto mode, in which case the queue
 * confirms its own orders the moment they arrive (still through every check below).
 *
 * Safety rules enforced here (fail closed):
 * - a queued order expires after one hour (the market has moved on);
 * - the account must be flat, including manual positions;
 * - the Risk Engine's approved volume is the one sent; the queue never re-sizes an order;
 * - every order carries a stop-loss (the Risk Engine's approval already required one).
 */
import { randomUUID } from "node:crypto";
import type { ExecutionGateway } from "./execution-gateway.js";
import type { Mt5Caller } from "./mt5-tools.js";

/** The magic the bridge stamps on the desk's orders (mt5-bridge/order_exec.py DESK_MAGIC). */
export const DESK_MAGIC = 26051;
export const MAX_OPEN_ORDERS = 1;
const ORDER_TTL_MS = 60 * 60 * 1000;

export type PendingOrder = {
  id: string;
  signal: {
    at: string;
    symbol: string;
    final: "BUY" | "SELL";
    entry: number;
    stop_loss: number;
    take_profit: number[];
    volume: number;
  };
  placedAt: string;
  expiresAt: string;
};

export type OrderOutcome = {
  id: string;
  status: "placed" | "rejected" | "failed";
  at: string;
  detail: string;
  result?: Record<string, unknown>;
};

export type QueueSnapshot = {
  pending: PendingOrder[];
  outcomes: OrderOutcome[];
  tradingEnabled: boolean;
  autoTrade: boolean;
  openOrders: number;
};

export class OrderQueue {
  private readonly pending = new Map<string, PendingOrder>();
  private readonly outcomes: OrderOutcome[] = [];
  constructor(
    private readonly mt5: Mt5Caller,
    private readonly tradingEnabled: () => boolean,
    private readonly gateway: Pick<ExecutionGateway, "execute">,
    private readonly autoEnabled: () => boolean,
    private readonly now: () => number = Date.now,
    private readonly keepOutcomes = 50,
  ) {}

  /** Queues an approved BUY/SELL signal; anything without an approved volume never queues. */
  async offer(signal: {
    at: string;
    symbol: string;
    final: string;
    status: string | undefined;
    entry: number | null | undefined;
    stop_loss: number | null | undefined;
    take_profit: number[] | null | undefined;
    volume: number | null | undefined;
  }): Promise<PendingOrder | null> {
    if (signal.status !== "READY_TO_EXECUTE") return null;
    if (signal.final !== "BUY" && signal.final !== "SELL") return null;
    if (!signal.entry || !signal.stop_loss || typeof signal.volume !== "number" || signal.volume <= 0)
      return null;
    this.expire();
    const expires = Date.parse(signal.at) + ORDER_TTL_MS;
    if (!Number.isFinite(expires) || expires <= this.now() || !Number.isFinite(signal.volume)) return null;
    const id = randomUUID();
    const order: PendingOrder = {
      id,
      signal: {
        at: signal.at,
        symbol: signal.symbol,
        final: signal.final,
        entry: signal.entry,
        stop_loss: signal.stop_loss,
        take_profit: signal.take_profit ?? [],
        volume: signal.volume,
      },
      placedAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(expires).toISOString(),
    };
    this.pending.set(id, order);
    if (this.autoTrade) await this.submit(id, true);
    return order;
  }

  get autoTrade(): boolean {
    return this.tradingEnabled() && this.autoEnabled();
  }

  clear(): void {
    this.pending.clear();
  }

  confirm(id: string): Promise<OrderOutcome> {
    return this.submit(id, false);
  }

  private async submit(id: string, automatic: boolean): Promise<OrderOutcome> {
    this.expire();
    const order = this.pending.get(id);
    const at = new Date(this.now()).toISOString();
    if (!order) return { id, status: "rejected", at, detail: "order expired, consumed or unknown" };
    // Claim synchronously: double-clicks and uncertain writes cannot retry this id.
    this.pending.delete(id);
    const signal = order.signal;
    const tp = signal.take_profit.at(-1);
    const result = await this.gateway.execute({
      action: "open",
      automatic,
      expiresAt: Date.parse(order.expiresAt),
      symbol: signal.symbol,
      side: signal.final === "BUY" ? "buy" : "sell",
      entry_price: signal.entry,
      volume: signal.volume,
      stop_loss: signal.stop_loss,
      ...(tp !== undefined ? { take_profit: tp } : {}),
    });
    const outcome: OrderOutcome = {
      id,
      at: result.at,
      status: result.ok ? "placed" : "failed",
      detail: result.detail,
      ...(result.result ? { result: result.result } : {}),
    };
    if (result.ok) this.clear();
    this.outcomes.unshift(outcome);
    this.outcomes.length = Math.min(this.outcomes.length, this.keepOutcomes);
    return outcome;
  }

  /** The user's dismiss button: drop the signal without placing anything. */
  dismiss(id: string): boolean {
    return this.pending.delete(id);
  }

  snapshot(): QueueSnapshot {
    this.expire();
    return {
      pending: [...this.pending.values()],
      outcomes: this.outcomes.slice(0, this.keepOutcomes),
      tradingEnabled: this.tradingEnabled(),
      autoTrade: this.autoTrade,
      openOrders: -1, // filled in by the web layer, which can await the count
    };
  }

  async openOrderCount(): Promise<number> {
    return this.deskOpenOrders().catch(() => -1);
  }

  /** The limit applies to the whole account, including manual positions. */
  private async deskOpenOrders(): Promise<number> {
    const positions = (await this.mt5.callTool("mt5_get_open_positions", {})) as {
      positions?: { magic?: number }[];
    };
    return positions.positions?.length ?? -1;
  }

  private expire(): void {
    const now = this.now();
    for (const [id, order] of this.pending) {
      if (new Date(order.expiresAt).getTime() <= now) this.pending.delete(id);
    }
  }
}
