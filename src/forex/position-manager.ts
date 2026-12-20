/**
 * Position Manager: tracks the desk's open positions and periodically asks the AI team to
 * re-evaluate each one against fresh market data and the original entry thesis.
 *
 * Cadence (cost control):
 *  - MT5 polling is free and stays in the desk runner; this class only holds state per ticket.
 *  - A full AI evaluation runs at most every POSITION_EVAL_MINUTES (default 60) per position,
 *    plus an early trigger when the floating loss exceeds the original stop risk (data already
 *    in hand, no extra poll).
 *  - Evaluations go through the AI budget guard; without budget room the evaluation is skipped.
 *
 * Safety:
 *  - The AI proposes; nothing executes here unless the controller allows auto management AND
 *    the proposal passes the checks below (stop may only tighten; SL mandatory; no resize).
 *  - Everything the AI proposes is recorded in the audit log with its reasons.
 */
import type { AuditLog } from "./audit-log.js";
import type { AutoTradingController } from "./auto-controller.js";
import type { ExecutionGateway } from "./execution-gateway.js";
import type { Mt5Caller } from "./mt5-tools.js";
import { DESK_MAGIC } from "./order-queue.js";

export type PositionRow = {
  ticket: number;
  symbol: string;
  direction: "BUY" | "SELL";
  volume: number;
  open_price: number;
  current_price: number;
  stop_loss: number | null;
  take_profit: number | null;
  floating_profit: number;
  risk_to_stop_account_currency?: number | null;
  risk_known?: boolean;
};

export type PositionProposal = {
  action: "HOLD" | "MODIFY_TP" | "MODIFY_SL" | "PARTIAL_CLOSE_50" | "CLOSE_POSITION";
  reasons: string;
  new_stop_loss?: number | null;
  new_take_profit?: number | null;
  confidence: "low" | "medium" | "high";
  invalidation: string;
};

export type TrackedPosition = {
  ticket: number;
  symbol: string;
  direction: "BUY" | "SELL";
  thesis: string;
  openedAt: string;
  lastEvaluatedAt: string | null;
  lastProposal: PositionProposal | null;
  executedAt: string | null;
};

export type ManagerEvent =
  | { type: "positions"; at: string; count: number }
  | { type: "proposal"; at: string; ticket: number; proposal: PositionProposal }
  | { type: "executed"; at: string; ticket: number; ok: boolean; detail: string }
  | { type: "error"; at: string; message: string };

const FINAL_LINE = /FINAL_DECISION:\s*(\{.*\})\s*$/m;

/** Extracts the machine-readable POSITION_ACTION line a position evaluation is asked for. */
export function parsePositionProposal(answer: string): PositionProposal | null {
  const matches = [...answer.matchAll(new RegExp(FINAL_LINE.source, "gm"))];
  const last = matches.at(-1)?.[1];
  if (!last) return null;
  try {
    const raw = JSON.parse(last) as Record<string, unknown>;
    const action = String(raw.action ?? "").toUpperCase();
    if (!["HOLD", "MODIFY_TP", "MODIFY_SL", "PARTIAL_CLOSE_50", "CLOSE_POSITION"].includes(action))
      return null;
    const confidence = String(raw.confidence ?? "low").toLowerCase();
    return {
      action: action as PositionProposal["action"],
      reasons: String(raw.reasons ?? ""),
      new_stop_loss:
        typeof raw.new_stop_loss === "number" && raw.new_stop_loss > 0 ? raw.new_stop_loss : null,
      new_take_profit:
        typeof raw.new_take_profit === "number" && raw.new_take_profit > 0 ? raw.new_take_profit : null,
      confidence: ["low", "medium", "high"].includes(confidence)
        ? (confidence as PositionProposal["confidence"])
        : "low",
      invalidation: String(raw.invalidation ?? ""),
    };
  } catch {
    return null;
  }
}

export function positionEvalPrompt(t: {
  ticket: number;
  symbol: string;
  direction: "BUY" | "SELL";
  thesis: string;
}): string {
  return [
    `Position-management evaluation for an open ${t.direction} ${t.symbol} position (ticket ${t.ticket}).`,
    "Use the MT5 tools (market snapshot, indicators, open positions) to re-assess the H4/H1/M15 trend and current market structure. Consult all eight Forex specialists, including macro, sentiment and risk challenger.",
    `Original entry thesis: ${t.thesis || "(not recorded; judge from market data only)"}.`,
    "Compare the current picture with the thesis. Do not count holding time: judge the actual market conditions.",
    "Choose exactly one action: HOLD, MODIFY_TP, MODIFY_SL, PARTIAL_CLOSE_50 or CLOSE_POSITION.",
    "Rules: never widen the stop-loss (a new SL may only tighten protection); never resize volume; if data is missing or contradictory the only valid action is HOLD; do not propose closing only because time has passed.",
    "End your answer with exactly one line in this format:",
    'FINAL_DECISION: {"action":"HOLD|MODIFY_TP|MODIFY_SL|PARTIAL_CLOSE_50|CLOSE_POSITION","reasons":"...","new_stop_loss":null,"new_take_profit":null,"confidence":"low|medium|high","invalidation":"..."}',
  ].join("\n");
}

export type ManagerDeps = {
  mt5: Mt5Caller;
  gateway: ExecutionGateway;
  controller: AutoTradingController;
  audit: AuditLog;
  emit(event: ManagerEvent): void;
  /** AI evaluation for one position; returns the parsed proposal or null. */
  evaluate(position: TrackedPosition): Promise<PositionProposal | null>;
  budgetAvailable(): boolean;
  evalMinutes?: number;
  now?: () => number;
};

export class PositionManager {
  private readonly latest = new Map<number, PositionRow>();
  private readonly tracked = new Map<number, TrackedPosition>();
  private readonly now: () => number;
  private readonly evalMs: number;
  private evaluating = false;

  constructor(private readonly deps: ManagerDeps) {
    this.now = deps.now ?? Date.now;
    this.evalMs = (deps.evalMinutes ?? 60) * 60_000;
  }

  /** Called on every MT5 poll: cheap state updates, plus due evaluations. */
  async sync(): Promise<void> {
    const at = new Date(this.now()).toISOString();
    let positions: PositionRow[];
    try {
      const payload = (await this.deps.mt5.callTool("mt5_get_open_positions", {})) as {
        positions?: PositionRow[];
      };
      positions = (payload.positions ?? []).filter((p) => p.ticket !== undefined);
    } catch (error) {
      this.deps.emit({
        type: "error",
        at,
        message: `position sync failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    // Track only desk-owned positions (magic matches); manual positions are never managed.
    const own = positions.filter((p) => (p as { magic?: number }).magic === DESK_MAGIC);
    this.latest.clear();
    for (const row of own) this.latest.set(row.ticket, row);
    this.deps.emit({ type: "positions", at, count: own.length });

    // Drop positions that have closed; keep the last proposal for the page until then.
    const live = new Set(own.map((p) => p.ticket));
    for (const ticket of [...this.tracked.keys()]) if (!live.has(ticket)) this.tracked.delete(ticket);
    for (const p of own) if (!this.tracked.has(p.ticket)) this.register(p);

    if (this.evaluating) return;
    const due = own.filter((p) => this.dueForEvaluation(p));
    if (!due.length || !this.deps.budgetAvailable()) return;
    this.evaluating = true;
    try {
      for (const p of due) await this.evaluateAndAct(p);
    } finally {
      this.evaluating = false;
    }
  }

  /** Early evaluation when the floating loss exceeds the original stop risk. */
  private dueForEvaluation(p: PositionRow): boolean {
    const t = this.tracked.get(p.ticket);
    if (!t) return false;
    const last = t.lastEvaluatedAt ? new Date(t.lastEvaluatedAt).getTime() : 0;
    const elapsed = this.now() - last;
    const risk = p.risk_to_stop_account_currency;
    const stress = p.risk_known === true && typeof risk === "number" && risk > 0 && p.floating_profit < -risk;
    return elapsed >= this.evalMs || (stress && elapsed >= 5 * 60_000);
  }

  /** The web page registers the entry thesis when a signal becomes a position. */
  register(row: PositionRow, thesis = ""): TrackedPosition {
    const t: TrackedPosition = {
      ticket: row.ticket,
      symbol: row.symbol,
      direction: row.direction,
      thesis: thesis || this.tracked.get(row.ticket)?.thesis || "",
      openedAt: this.tracked.get(row.ticket)?.openedAt ?? new Date(this.now()).toISOString(),
      lastEvaluatedAt: this.tracked.get(row.ticket)?.lastEvaluatedAt ?? null,
      lastProposal: this.tracked.get(row.ticket)?.lastProposal ?? null,
      executedAt: this.tracked.get(row.ticket)?.executedAt ?? null,
    };
    this.tracked.set(row.ticket, t);
    return t;
  }

  /** The newest tracked positions, for the dashboard. */
  list(): TrackedPosition[] {
    return [...this.tracked.values()].sort((a, b) => a.ticket - b.ticket);
  }

  snapshot(): (TrackedPosition & {
    floating_profit?: number;
    stop_loss?: number | null;
    take_profit?: number | null;
    volume?: number;
    open_price?: number;
    current_price?: number;
  })[] {
    return this.list().map((t) => ({ ...this.latest.get(t.ticket), ...t }));
  }

  private async evaluateAndAct(row: PositionRow): Promise<void> {
    const t = this.tracked.get(row.ticket);
    if (!t) return;
    const at = new Date(this.now()).toISOString();
    try {
      const version = this.deps.controller.version;
      t.lastEvaluatedAt = at;
      t.lastProposal = null;
      const market = (await this.deps.mt5.callTool("mt5_get_market_snapshot", {
        symbol: row.symbol,
      })) as Record<string, unknown>;
      if (
        market?.analysis_allowed !== true ||
        market.symbol !== row.symbol ||
        row.risk_known !== true ||
        !row.stop_loss
      )
        throw new Error("Market or position risk is not verified; no action");
      const proposal = await this.deps.evaluate({ ...t, direction: row.direction });
      if (!proposal) {
        this.deps.emit({ type: "error", at, message: `position ${row.ticket}: evaluation returned nothing` });
        return;
      }
      t.lastProposal = proposal;
      this.deps.audit.append({
        kind: "position-proposal",
        detail: { ticket: row.ticket, symbol: row.symbol, proposal },
      });
      this.deps.emit({ type: "proposal", at, ticket: row.ticket, proposal });
      if (version === this.deps.controller.version && this.deps.controller.canAutoManage())
        await this.execute(row, t, proposal);
    } catch (error) {
      this.deps.emit({
        type: "error",
        at,
        message: `position ${row.ticket} evaluation failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /** Executes a proposal when auto management is on. Every rule fails closed. */
  private async execute(row: PositionRow, t: TrackedPosition, proposal: PositionProposal): Promise<void> {
    const at = new Date(this.now()).toISOString();
    if (!this.deps.controller.canAutoManage()) return;
    let outcome: { ok: boolean; detail: string } | undefined;
    switch (proposal.action) {
      case "HOLD":
        return;
      case "MODIFY_SL": {
        const sl = proposal.new_stop_loss;
        if (
          !sl ||
          !Number.isFinite(sl) ||
          sl <= 0 ||
          !row.stop_loss ||
          !(row.direction === "BUY"
            ? sl > row.stop_loss && sl < row.current_price
            : sl < row.stop_loss && sl > row.current_price)
        )
          return;
        outcome = await this.deps.gateway.execute({ action: "modify", ticket: row.ticket, stop_loss: sl });
        break;
      }
      case "MODIFY_TP":
      case "CLOSE_POSITION":
      case "PARTIAL_CLOSE_50":
        return; // Advisory only: never request a blocked close or re-send an unchanged SL.
      default:
        return;
    }
    if (outcome.ok) t.executedAt = at;
    this.deps.audit.append({
      kind: "position-action",
      detail: { ticket: row.ticket, proposal: proposal.action, ok: outcome.ok, detail: outcome.detail },
    });
    this.deps.emit({ type: "executed", at, ticket: row.ticket, ok: outcome.ok, detail: outcome.detail });
  }
}
