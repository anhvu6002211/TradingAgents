/**
 * The desk's order queue: confirmed signals wait here until the user presses "place order"
 * on the web page — unless the user has switched on auto mode, in which case the queue
 * confirms its own orders the moment they arrive (still through every check below).
 *
 * Safety rules enforced here (fail closed):
 * - a queued order expires after one hour (the market has moved on);
 * - at most MAX_OPEN_ORDERS positions the desk has placed stay open at once (checked live
 *   against mt5_get_open_positions, counting only the desk's own magic);
 * - the Risk Engine's approved volume is the one sent; the queue never re-sizes an order;
 * - every order carries a stop-loss (the Risk Engine's approval already required one).
 */
import type { Mt5Caller } from "./mt5-tools.js";

/** The magic the bridge stamps on the desk's orders (mt5-bridge/order_exec.py DESK_MAGIC). */
export const DESK_MAGIC = 26051;
export const MAX_OPEN_ORDERS = 3;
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
  private nextId = 1;
  private auto = false;

  constructor(
    private readonly mt5: Mt5Caller,
    private readonly tradingEnabled: () => boolean,
    private readonly now: () => number = Date.now,
    private readonly keepOutcomes = 50,
  ) {}

  /** Queues an approved BUY/SELL signal; anything without an approved volume never queues. */
  async offer(signal: {
    at: string;
    symbol: string;
    final: string;
    entry: number | null | undefined;
    stop_loss: number | null | undefined;
    take_profit: number[] | null | undefined;
    volume: number | null | undefined;
  }): Promise<PendingOrder | null> {
    if (signal.final !== "BUY" && signal.final !== "SELL") return null;
    if (!signal.entry || !signal.stop_loss || typeof signal.volume !== "number" || signal.volume <= 0)
      return null;
    this.expire();
    const id = `o${this.nextId++}`;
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
      expiresAt: new Date(this.now() + ORDER_TTL_MS).toISOString(),
    };
    this.pending.set(id, order);
    // Auto mode: confirm immediately. This goes through confirm()'s own checks
    // (trading flag, open-order limit) — auto mode never bypasses a safety rule.
    if (this.auto) {
      const outcome = await this.confirm(id);
      if (outcome.status !== "placed") this.pending.delete(id);
    }
    return order;
  }

  /** Turns auto-placement on or off; returns the new state. */
  setAuto(on: boolean): boolean {
    this.auto = Boolean(on);
    return this.auto;
  }

  get autoTrade(): boolean {
    return this.auto;
  }

  /** The user's confirm button: sends the order through the bridge, or refuses. */
  async confirm(id: string): Promise<OrderOutcome> {
    this.expire();
    const order = this.pending.get(id);
    const at = new Date(this.now()).toISOString();
    if (!order) {
      return { id, status: "rejected", at, detail: "no such pending order (or it expired)" };
    }
    if (!this.tradingEnabled()) {
      return {
        id,
        status: "rejected",
        at,
        detail: "order placement is disabled: start the bridge with MT5_TRADING_ENABLED=1",
      };
    }
    try {
      const open = await this.deskOpenOrders();
      if (open >= MAX_OPEN_ORDERS) {
        return {
          id,
          status: "rejected",
          at,
          detail: `the desk already has ${open} open orders (limit ${MAX_OPEN_ORDERS})`,
        };
      }
      const tp = order.signal.take_profit.at(-1);
      const result = (await this.mt5.callTool("mt5_place_order", {
        symbol: order.signal.symbol,
        side: order.signal.final === "BUY" ? "buy" : "sell",
        volume: order.signal.volume,
        stop_loss: order.signal.stop_loss,
        ...(tp ? { take_profit: tp } : {}),
      })) as Record<string, unknown>;
      this.pending.delete(id);
      const outcome: OrderOutcome = {
        id,
        status: result?.placed === true ? "placed" : "failed",
        at,
        detail:
          result?.placed === true
            ? `${order.signal.final} ${order.signal.symbol} ${order.signal.volume} lot placed`
            : `bridge answer without confirmation: ${JSON.stringify(result).slice(0, 300)}`,
        result,
      };
      this.outcomes.unshift(outcome);
      return outcome;
    } catch (error) {
      const outcome: OrderOutcome = {
        id,
        status: "failed",
        at,
        detail: error instanceof Error ? error.message : String(error),
      };
      this.outcomes.unshift(outcome);
      return outcome;
    }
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
      autoTrade: this.auto,
      openOrders: -1, // filled in by the web layer, which can await the count
    };
  }

  async openOrderCount(): Promise<number> {
    return this.deskOpenOrders().catch(() => -1);
  }

  /** Open positions carrying the desk's magic, per the bridge's open_positions rows. */
  private async deskOpenOrders(): Promise<number> {
    const positions = (await this.mt5.callTool("mt5_get_open_positions", {})) as {
      positions?: { magic?: number }[];
    };
    return (positions.positions ?? []).filter((p) => p.magic === DESK_MAGIC).length;
  }

  private expire(): void {
    const now = this.now();
    for (const [id, order] of this.pending) {
      if (new Date(order.expiresAt).getTime() <= now) this.pending.delete(id);
    }
  }
}
