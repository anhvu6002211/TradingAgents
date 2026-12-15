/**
 * Balanced-mode Forex desk runner.
 *
 * Every poll (5-10 s) reads MT5 through the read-only bridge; no AI is called per poll. A full
 * eight-agent run starts only when a new H1 candle has closed (or price breaks the last closed H1
 * range), the BalancedAnalysisGate allows it (cooldown, daily cap) and the AI budget has room.
 *
 * After the AI answers, the runner itself calls the deterministic Risk Engine with the AI's entry
 * and stop-loss: the AI cannot approve its own trade or choose a volume. Missing/stale MT5 data,
 * a failed or skipped agent, or a Risk Engine rejection all end in HOLD. Nothing is ever sent to
 * the broker; every result is a suggestion for the user to review.
 */
import type { AiBudgetGuard, AiUsage } from "./ai-budget.js";
import { BalancedAnalysisGate } from "./balanced-policy.js";
import type { Mt5Caller } from "./mt5-tools.js";

export type Decision = "BUY" | "SELL" | "HOLD";

export type PollSymbolState =
  | {
      ok: true;
      last_closed_h1_open_utc: string | null;
      last_closed_h1_high?: number | null;
      last_closed_h1_low?: number | null;
      h1_valid: boolean;
      h1_stale: boolean;
      tick_fresh: boolean;
      spread_points: number | null;
      bid?: number;
      ask?: number;
      tick_time_utc?: string;
      problems: string[];
    }
  | { ok: false; error: string };

export type AiDecision = {
  symbol: string;
  decision: Decision;
  entry?: number | null;
  stop_loss?: number | null;
  take_profit?: number[] | null;
};

export type AnalysisResult = { answer: string; usage: AiUsage; agents: string[]; status: string };

export type DeskSignal = {
  at: string;
  symbol: string;
  trigger: string;
  final: Decision;
  reasons: string[];
  ai: AiDecision | null;
  volume: number | null;
  riskEngine: unknown;
  agentsConsulted: string[];
  missingAgents: string[];
  usage: AiUsage;
  answer: string;
  readOnly: true;
};

export type DeskEvent =
  | { type: "poll"; at: string; symbols: Record<string, PollSymbolState> }
  | { type: "data-hold"; at: string; symbol: string; reasons: string[] }
  | { type: "data-ok"; at: string; symbol: string }
  | { type: "baseline"; at: string; symbol: string; h1: string }
  | { type: "gate-skip"; at: string; symbol: string; reason: string }
  | { type: "budget-exhausted"; at: string; reason: string }
  | { type: "analysis-started"; at: string; symbol: string; trigger: string }
  | { type: "signal"; at: string; signal: DeskSignal }
  | { type: "duplicate-suppressed"; at: string; symbol: string; final: Decision }
  | { type: "error"; at: string; message: string };

export type DeskDeps = {
  mt5: Mt5Caller;
  analyze(prompt: string, signal: AbortSignal): Promise<AnalysisResult>;
  budget: AiBudgetGuard;
  emit(event: DeskEvent): void;
  symbols: string[];
  requiredAgents: string[];
  now?: () => number;
  /** Duplicate-signal window; defaults to the gate cooldown (60 min). */
  dedupMs?: number;
  gate?: { cooldownMs?: number; maxCallsPerUtcDay?: number };
  /** Run an analysis on the first poll instead of waiting for the next H1 close. */
  analyzeOnStart?: boolean;
};

const FINAL_LINE = /FINAL_DECISION:\s*(\{.*\})\s*$/m;

/** Extracts the machine-readable decision line the desk prompt asks for. */
export function parseFinalDecision(answer: string, symbol: string): AiDecision | null {
  const matches = [...answer.matchAll(new RegExp(FINAL_LINE.source, "gm"))];
  const last = matches.at(-1)?.[1];
  if (!last) return null;
  try {
    const raw = JSON.parse(last) as Record<string, unknown>;
    const decision = String(raw.decision ?? "").toUpperCase();
    if (decision !== "BUY" && decision !== "SELL" && decision !== "HOLD") return null;
    if (raw.symbol !== undefined && String(raw.symbol) !== symbol) return null;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
    const tps = Array.isArray(raw.take_profit)
      ? raw.take_profit.map(n).filter((v): v is number => v !== null)
      : [];
    return { symbol, decision, entry: n(raw.entry), stop_loss: n(raw.stop_loss), take_profit: tps };
  } catch {
    return null;
  }
}

export function deskPrompt(
  symbol: string,
  trigger: string,
  state: Extract<PollSymbolState, { ok: true }>,
  at: string,
) {
  return [
    `Read-only Forex desk run for ${symbol}. Trigger: ${trigger}. Requested at ${at} (UTC).`,
    `Latest MT5 poll (source: MetaTrader 5 via local read-only bridge, tick time ${state.tick_time_utc ?? "unknown"}): bid ${state.bid}, ask ${state.ask}, spread ${state.spread_points} points; last closed H1 candle opened ${state.last_closed_h1_open_utc}.`,
    "Indicators come from fx_indicators, scheduled macro events from fx_economic_calendar, institutional positioning from fx_cot_positioning. No headlines, actual release values or retail sentiment are supplied: agents must report those as DATA UNAVAILABLE rather than infer.",
    "Delegate to all eight Forex agents (trend, technical, macro, sentiment, bull, bear, trader, risk challenger). Each must cite MT5 source and as_of_utc timestamps.",
    "Do not choose a lot size. The application will re-run the deterministic Risk Engine on your entry and stop-loss; a rejection makes the result HOLD.",
    "End your answer with exactly one line in this format (numbers or null):",
    `FINAL_DECISION: {"symbol":"${symbol}","decision":"BUY|SELL|HOLD","entry":null,"stop_loss":null,"take_profit":[]}`,
  ].join("\n");
}

export class ForexDeskRunner {
  private readonly gates = new Map<string, BalancedAnalysisGate>();
  private readonly baseline = new Map<string, string>();
  private readonly lastDataStatus = new Map<string, string>();
  private readonly lastGateSkip = new Map<string, string>();
  private readonly lastSignals = new Map<string, { key: string; at: number }>();
  /** Every signal event this process emitted, oldest first (the web page shows the tail). */
  private readonly signalLog: DeskEvent[] = [];
  /** The most recent OK poll state per symbol, for the web page's "analyze now" button. */
  private lastOkState?: { at: string; symbol: string; state: Extract<PollSymbolState, { ok: true }> };
  private budgetNoticeDay: string | undefined;
  /** In-flight analysis per symbol: symbols analyze in parallel, not one at a time. */
  private readonly running = new Map<string, Promise<void>>();
  private readonly controller = new AbortController();
  private readonly now: () => number;
  /** Set by the web page's pause button: MT5 polling continues, no analysis starts. */
  paused = false;

  constructor(private readonly deps: DeskDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The most recent signal events, newest first (the web page shows a capped list). */
  recentSignals(count = 10): DeskEvent[] {
    return this.signalLog.slice(-count).reverse();
  }

  get busy(): boolean {
    return this.running.size > 0;
  }

  /** Waits for all in-flight analyses (for tests and clean shutdown). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.running.values()]);
  }

  stop(): void {
    this.controller.abort();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private gate(symbol: string): BalancedAnalysisGate {
    let gate = this.gates.get(symbol);
    if (!gate) {
      gate = new BalancedAnalysisGate(this.deps.gate ?? {});
      this.gates.set(symbol, gate);
    }
    return gate;
  }

  /** One poll. Never calls the AI unless every precondition holds. */
  async pollOnce(): Promise<void> {
    const at = this.iso();
    let symbols: Record<string, PollSymbolState>;
    try {
      const state = (await this.deps.mt5.callTool(
        "mt5_poll_state",
        { symbols: this.deps.symbols },
        this.controller.signal,
      )) as {
        symbols?: Record<string, PollSymbolState>;
      };
      symbols = state.symbols ?? {};
    } catch (error) {
      // MT5 bridge unreachable: report, never synthesise data; every symbol is HOLD.
      const message = error instanceof Error ? error.message : String(error);
      this.deps.emit({ type: "error", at, message: `MT5 poll failed: ${message}` });
      for (const symbol of this.deps.symbols) this.dataHold(symbol, [`MT5 unavailable: ${message}`], at);
      return;
    }
    this.deps.emit({ type: "poll", at, symbols });

    for (const symbol of this.deps.symbols) {
      const s = symbols[symbol];
      if (!s?.ok) {
        this.dataHold(symbol, [s && !s.ok ? s.error : "no MT5 data returned"], at);
        continue;
      }
      const reasons = [...s.problems];
      if (!s.h1_valid) reasons.push("H1 data invalid");
      if (s.h1_stale) reasons.push("H1 data stale (market closed or feed stalled)");
      if (!s.tick_fresh) reasons.push("tick not fresh");
      if (!s.last_closed_h1_open_utc) reasons.push("no closed H1 candle");
      if (reasons.length) {
        this.dataHold(symbol, [...new Set(reasons)], at);
        continue;
      }
      if (this.lastDataStatus.get(symbol) !== "ok") {
        this.lastDataStatus.set(symbol, "ok");
        this.deps.emit({ type: "data-ok", at, symbol });
      }
      this.lastOkState = { at, symbol, state: s };
      if (this.running.has(symbol) || this.paused) continue; // symbols run in parallel; pause skips new runs

      const h1 = s.last_closed_h1_open_utc as string;
      const start = this.baseline.get(symbol);
      if (start === undefined && !this.deps.analyzeOnStart) {
        // The candle that is already closed at start-up is not new information. The gate is not
        // consulted here, so no cooldown or daily call is consumed.
        this.baseline.set(symbol, h1);
        this.deps.emit({ type: "baseline", at, symbol, h1 });
        continue;
      }
      const fingerprint = this.setupFingerprint(s);
      if (h1 === start && !fingerprint) continue;

      const budget = this.deps.budget.check();
      if (!budget.allowed) {
        if (this.budgetNoticeDay !== budget.state.day) {
          this.budgetNoticeDay = budget.state.day;
          this.deps.emit({
            type: "budget-exhausted",
            at,
            reason: `${budget.reason}; MT5 updates continue, AI paused`,
          });
        }
        continue;
      }

      const decision = this.gate(symbol).shouldAnalyze({
        closedH1CandleTime: h1,
        ...(fingerprint ? { setupFingerprint: fingerprint } : {}),
        nowMs: this.now(),
      });
      if (!decision.analyze) {
        if (
          decision.reason !== "no-new-information" &&
          this.lastGateSkip.get(symbol) !== `${h1}:${decision.reason}`
        ) {
          this.lastGateSkip.set(symbol, `${h1}:${decision.reason}`);
          this.deps.emit({ type: "gate-skip", at, symbol, reason: decision.reason });
        }
        continue;
      }
      const trigger =
        decision.reason === "new-h1-candle" && h1 !== start
          ? `new closed H1 candle ${h1}`
          : fingerprint
            ? `price broke the last closed H1 range (${fingerprint})`
            : `analysis on start (H1 ${h1})`;
      const run = this.analyze(symbol, trigger, s).finally(() => {
        this.running.delete(symbol);
      });
      this.running.set(symbol, run);
    }
  }

  /** Whether any analysis is in flight (or one for a specific symbol). */
  get analyzing(): boolean {
    return this.running.size > 0;
  }

  /** The web page's "analyze now" button: one desk run for the freshest polled symbol, whatever the
   * pause state or the H1 gate. The budget and the not-already-running rule still apply. */
  analyzeNow(): { started: boolean; reason?: string } {
    if (this.paused) return { started: false, reason: "desk đang treo — bấm Tiếp tục trước" };
    const last = this.lastOkState;
    if (!last) return { started: false, reason: "chưa có dữ liệu MT5 hợp lệ" };
    if (this.running.has(last.symbol)) return { started: false, reason: "cặp này đang được phân tích" };
    const budget = this.deps.budget.check();
    if (!budget.allowed) return { started: false, reason: budget.reason };
    const trigger = `phân tích ngay theo yêu cầu (H1 ${last.state.last_closed_h1_open_utc ?? "không rõ"})`;
    const run = this.analyze(last.symbol, trigger, last.state).finally(() => {
      this.running.delete(last.symbol);
    });
    this.running.set(last.symbol, run);
    return { started: true };
  }

  /** Non-empty only when price trades outside the last closed H1 candle's range. */
  private setupFingerprint(s: Extract<PollSymbolState, { ok: true }>): string {
    const { bid, last_closed_h1_high: high, last_closed_h1_low: low } = s;
    if (typeof bid !== "number" || typeof high !== "number" || typeof low !== "number") return "";
    if (bid > high) return `above-h1-high:${s.last_closed_h1_open_utc}`;
    if (bid < low) return `below-h1-low:${s.last_closed_h1_open_utc}`;
    return "";
  }

  private dataHold(symbol: string, reasons: string[], at: string): void {
    const key = reasons.join("|");
    if (this.lastDataStatus.get(symbol) === key) return;
    this.lastDataStatus.set(symbol, key);
    this.deps.emit({ type: "data-hold", at, symbol, reasons });
  }

  private async analyze(
    symbol: string,
    trigger: string,
    state: Extract<PollSymbolState, { ok: true }>,
  ): Promise<void> {
    const at = this.iso();
    this.deps.emit({ type: "analysis-started", at, symbol, trigger });
    let result: AnalysisResult;
    try {
      result = await this.deps.analyze(deskPrompt(symbol, trigger, state, at), this.controller.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.budget.record({ inputTokens: 0, outputTokens: 0 });
      this.deps.emit({ type: "error", at: this.iso(), message: `${symbol} analysis failed: ${message}` });
      return;
    }
    this.deps.budget.record(result.usage);
    const signal = await this.finalize(symbol, trigger, result);
    const key = [signal.final, signal.ai?.entry?.toPrecision(5), signal.ai?.stop_loss?.toPrecision(5)].join(
      "|",
    );
    const previous = this.lastSignals.get(symbol);
    const window = this.deps.dedupMs ?? this.deps.gate?.cooldownMs ?? 60 * 60 * 1000;
    if (previous && previous.key === key && this.now() - previous.at < window) {
      this.deps.emit({ type: "duplicate-suppressed", at: this.iso(), symbol, final: signal.final });
      return;
    }
    this.lastSignals.set(symbol, { key, at: this.now() });
    const event: DeskEvent = { type: "signal", at: this.iso(), signal };
    this.signalLog.push(event);
    this.deps.emit(event);
  }

  /** Applies the non-AI safety rules to the AI's answer. */
  private async finalize(symbol: string, trigger: string, result: AnalysisResult): Promise<DeskSignal> {
    const reasons: string[] = [];
    const ai = parseFinalDecision(result.answer, symbol);
    const missingAgents = this.deps.requiredAgents.filter((name) => !result.agents.includes(name));
    let final: Decision = ai?.decision ?? "HOLD";
    let volume: number | null = null;
    let riskEngine: unknown = null;

    if (result.status !== "completed") reasons.push(`AI run ended with status ${result.status}`);
    if (!ai) reasons.push("AI answer had no valid FINAL_DECISION line");
    if (missingAgents.length) reasons.push(`agents not consulted: ${missingAgents.join(", ")}`);

    if (final !== "HOLD") {
      if (result.status !== "completed" || missingAgents.length || !ai?.entry || !ai.stop_loss) {
        if (ai && (!ai.entry || !ai.stop_loss)) reasons.push("BUY/SELL without numeric entry and stop-loss");
        final = "HOLD";
      } else {
        try {
          riskEngine = await this.deps.mt5.callTool(
            "mt5_calculate_position_size",
            {
              symbol,
              side: final === "BUY" ? "buy" : "sell",
              entry_price: ai.entry,
              stop_loss_price: ai.stop_loss,
            },
            this.controller.signal,
          );
          const r = riskEngine as { decision?: string; volume?: number | null; reasons?: string[] };
          if (r.decision === "RISK_APPROVED" && typeof r.volume === "number") {
            volume = r.volume;
          } else {
            reasons.push(
              ...(r.reasons?.length ? r.reasons.map((x) => `Risk Engine: ${x}`) : ["Risk Engine: HOLD"]),
            );
            final = "HOLD";
          }
        } catch (error) {
          reasons.push(`Risk Engine unavailable: ${error instanceof Error ? error.message : String(error)}`);
          final = "HOLD";
        }
      }
    }
    return {
      at: this.iso(),
      symbol,
      trigger,
      final,
      reasons,
      ai,
      volume,
      riskEngine,
      agentsConsulted: result.agents,
      missingAgents,
      usage: result.usage,
      answer: result.answer,
      readOnly: true,
    };
  }
}
