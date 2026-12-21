/**
 * Balanced-mode Forex desk runner.
 *
 * Every poll (5-10 s) reads MT5 through the read-only bridge; no AI is called per poll. A full
 * eight-agent run starts only when a new H1 candle has closed (or price breaks the last closed H1
 * range), the BalancedAnalysisGate allows it (cooldown, daily cap) and the AI budget has room.
 *
 * After the AI answers, the runner itself calls the deterministic Risk Engine with the AI's entry
 * and stop-loss: the AI cannot approve its own trade or choose a volume. Missing/stale MT5 data,
 * a failed or skipped agent, or a Risk Engine rejection all end in HOLD. Only verified ready
 * signals can be forwarded by the application to its separately gated order queue.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AiBudgetGuard, AiUsage } from "./ai-budget.js";
import { BalancedAnalysisGate, type AnalysisGateOptions } from "./balanced-policy.js";
import { limitInstructions, matchesTrader, proposalInstructions, readDecision, triggerConfirmed, type AiDecision } from "./entry-contract.js";
export type { AiDecision } from "./entry-contract.js";
import { approvedSizing, freshTick, checkFinalQuote, contextSession, entryDistanceReason, validContext, type MarketContext } from "./market-context.js";
import { sizingObservation, type RiskObservation } from "./market-context.js";
import type { EntryOutcome } from "./auto-entry.js";
import type { Mt5Caller } from "./mt5-tools.js";
import { signalQuality } from "./signal-quality.js";

type FeeCheck = { status: "OK" | "BLOCKED"; reason?: string; setting?: string; unit_confirmed?: boolean };
type DisplayStatus = Decision | "DATA_HOLD" | "BLOCKED" | "WATCHLIST" | "CONDITIONAL";

export type Decision = "BUY" | "SELL" | "HOLD";

export type PollSymbolState = { fee_check?: FeeCheck } & (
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
  | { ok: false; error: string }
);

export type AnalysisResult = {
  answer: string; usage: AiUsage; agents: string[]; status: string; modelDenied?: boolean;
  traderReport?: string;
  challenger?: { run: string; report: string };
};

export type DeskSignal = {
  cycle_id: string;
  proposal_id: string;
  at: string;
  symbol: string;
  trigger: string;
  final: Decision;
  displayStatus: DisplayStatus;
  watchlist: MarketContext["watchlist"];
  reasons: string[];
  ai: AiDecision | null;
  volume: number | null;
  riskEngine: unknown;
  prechecks?: ReturnType<ReturnType<typeof contextSession>["diagnostics"]>;
  finalCheck?: RiskObservation;
  execution?: EntryOutcome;
  entryCheck?: RiskObservation;
  quality?: ReturnType<typeof signalQuality>;
  agentsConsulted: string[];
  missingAgents: string[];
  usage: AiUsage;
  answer: string;
  readOnly: true;
  watchOnly?: true;
};

export type DeskEvent =
  | { type: "poll"; at: string; symbols: Record<string, PollSymbolState> }
  | { type: "data-hold"; at: string; symbol: string; reasons: string[] }
  | { type: "data-ok"; at: string; symbol: string }
  | { type: "baseline"; at: string; symbol: string; h1: string }
  | { type: "gate-skip"; at: string; symbol: string; reason: string }
  | { type: "recovery"; at: string; symbol: string; reason: "queued" | "expired" | "cancelled" | "exhausted" }
  | { type: "budget-exhausted"; at: string; reason: string }
  | { type: "analysis-started"; at: string; symbol: string; trigger: string; cycle_id: string }
  | { type: "signal"; at: string; signal: DeskSignal }
  | { type: "duplicate-suppressed"; at: string; symbol: string; final: Decision }
  | { type: "error"; at: string; message: string };

type ReadyPoll = Extract<PollSymbolState, { ok: true }>;
type AnalysisProgress = {
  recovery?: "queued" | "running" | "expired" | "cancelled" | "exhausted";
  completedAgents: string[];
  startedAt?: string;
  analyzedH1Close?: string;
  usage?: AiUsage;
  result?: { at: string; final: Decision; displayStatus: DisplayStatus; duplicate: boolean; dataReason?: string; conditional?: true };
  failed?: boolean;
  failureReason?: string;
};

export type DeskDeps = {
  mt5: Mt5Caller;
  analyze(
    prompt: string,
    signal: AbortSignal,
    progress?: (agents: string[]) => void,
    marketTools?: Mt5Caller,
  ): Promise<AnalysisResult>;
  budget: AiBudgetGuard;
  emit(event: DeskEvent): void;
  /** Invalidate an in-flight decision when execution permissions change. */
  permissionVersion?: () => number;
  /** Enables typed proposals. Execution requires a separate explicit LIMIT port. */
  limitOrders?: boolean;
  symbols: string[];
  requiredAgents: string[];
  now?: () => number;
  /** Duplicate-signal window; defaults to the gate cooldown (60 min). */
  dedupMs?: number;
  gate?: AnalysisGateOptions;
  /** Symbols that may be analyzed but must never reach an execution port. */
  watchOnly?: readonly string[];
  /** Continuous feeds can wait up to three minutes for a fresh poll, still one retry. */
  recoveryWindowMs?: 90_000 | 180_000;
  /** Run an analysis on the first poll instead of waiting for the next H1 close. */
  analyzeOnStart?: boolean;
  /** Opt in only for continuous desks. Never restart a one-shot or a stopped desk. */
  allowDataRecovery?: () => boolean;
  /** Opt in only for scheduler/analysis reads; final quotes and risk use the original client. */
  verifiedAnalysisClock?: true;
  /** Strict one-shot sessions must not repeat even a failed final read. */
  retryFinalQuote?: false;
};

export function parseFinalDecision(answer: string, symbol: string): AiDecision | null {
  return readDecision(answer, symbol, "FINAL_DECISION");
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
    "Delegate to all eight Forex agents (trend, technical, macro, sentiment, bull, bear, trader, risk challenger). Cite MT5 source and as_of_utc timestamps in analyses, not in machine-only approvals.",
    "Do not choose a lot size. The application will re-run the deterministic Risk Engine on your entry and stop-loss; a rejection makes the result HOLD.",
    proposalInstructions,
    "Give the exact completed TRADER_PROPOSAL to the Risk Challenger. Repeat WATCHLIST or CONDITIONAL unchanged or use HOLD. Never upgrade a waiting plan. Only repeat a READY_TO_EXECUTE proposal unchanged after a single APPROVED RISK_VERDICT for its proposal_id from that Challenger, otherwise HOLD.",
    "For READY_TO_EXECUTE the entire response is the FINAL_DECISION line alone. Put no prose, citations or other text before or after it. If any entry condition remains, use CONDITIONAL or HOLD instead.",
    "End with exactly one plain-text line FINAL_DECISION: followed by the JSON on that same line. No Markdown or code fences.",
  ].join("\n");
}

export class ForexDeskRunner {
  private readonly gates = new Map<string, BalancedAnalysisGate>();
  private readonly baseline = new Map<string, string>();
  private readonly lastDataStatus = new Map<string, string>();
  // H1/tick availability is independent of the last full-context verdict.
  private readonly pollOk = new Set<string>();
  private readonly lastGateSkip = new Map<string, string>();
  private readonly lastSignals = new Map<string, { key: string; at: number }>();
  /** Every signal event this process emitted, oldest first (the web page shows the tail). */
  private readonly signalLog: DeskEvent[] = [];
  /** Only the latest poll is eligible; a bad poll invalidates the previous good one. */
  private readonly ready = new Map<string, { at: number; state: ReadyPoll }>();
  private readonly progress = new Map<string, AnalysisProgress>();
  private readonly symbols: string[];
  private pendingUsage = 0;
  private budgetNoticeDay: string | undefined;
  /** In-flight analysis per symbol: symbols analyze in parallel, not one at a time. */
  private readonly running = new Map<string, Promise<void>>();
  private readonly controller = new AbortController();
  private readonly now: () => number;
  // A ticket contains no market evidence, approvals or orders. One fresh poll can consume it.
  private readonly recovery = new Map<string, { at: number; permissions: number | undefined }>();
  private pauseVersion = 0;
  private isPaused = false;
  get paused() { return this.isPaused; }
  set paused(value: boolean) {
    this.isPaused = value;
    if (value) {
      this.pauseVersion++;
      this.recovery.clear();
    }
  }

  private readonly analysisReader: Mt5Caller;

  constructor(private readonly deps: DeskDeps) {
    this.analysisReader = deps.verifiedAnalysisClock === true ? {
      callTool: async (name, args, ...rest) => {
        const eligible = name === "mt5_poll_state" || name === "mt5_get_market_context" ||
          name === "mt5_get_market_snapshot" || name === "mt5_get_tick";
        const raw = await deps.mt5.callTool(name, eligible ? { ...args, verified_analysis_clock: true } : args, ...rest);
        // The bridge and Node may sample different Windows clock ticks. Wait only for
        // the snapshot envelope; never alter a timestamp or wait out a future quote.
        if (name === "mt5_get_market_snapshot" && raw && typeof raw === "object") {
          const snap = raw as { as_of_utc?: unknown; analysis_allowed?: unknown; tick?: { time_utc?: unknown; fresh?: unknown } };
          const now = this.now();
          if (snap.analysis_allowed === true && snap.tick?.fresh === true && typeof snap.as_of_utc === "string" &&
              typeof snap.tick.time_utc === "string" && Date.parse(snap.tick.time_utc) <= now) {
            const asOf = Date.parse(snap.as_of_utc);
            let ahead = asOf - now;
            const maxWaitMs = 2_000;
            const deadline = performance.now() + maxWaitMs;
            // A timer can wake before the wall clock advances. Bound the total wait
            // independently of wall-clock changes, then let contextSession revalidate.
            while (ahead > 0 && ahead <= maxWaitMs) {
              const remaining = Math.ceil(deadline - performance.now());
              if (remaining <= 0) break;
              await delay(Math.min(remaining, Math.max(4, ahead)), undefined, { signal: rest[0] });
              rest[0]?.throwIfAborted();
              ahead = asOf - this.now();
            }
          }
        }
        return raw;
      },
    } : deps.mt5;
    this.now = deps.now ?? Date.now;
    this.symbols = [...new Set(deps.symbols)];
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
    // A context check can invalidate readiness while the poll is awaiting the bridge.
    const readyAtStart = new Map(this.ready);
    let symbols: Record<string, PollSymbolState>;
    try {
      const state = (await this.analysisReader.callTool(
        "mt5_poll_state",
        { symbols: this.symbols },
        this.controller.signal,
      )) as {
        symbols?: Record<string, PollSymbolState>;
      };
      symbols = state.symbols ?? {};
    } catch (error) {
      // MT5 bridge unreachable: report, never synthesise data; every symbol is HOLD.
      const message = error instanceof Error ? error.message : String(error);
      this.deps.emit({ type: "error", at, message: `MT5 poll failed: ${message}` });
      for (const symbol of this.symbols) this.dataHold(symbol, [`MT5 unavailable: ${message}`], at);
      return;
    }
    this.deps.emit({ type: "poll", at, symbols });

    for (const symbol of this.symbols) {
      const s = symbols[symbol];
      if (!s?.ok) {
        this.dataHold(symbol, [s && !s.ok ? s.error : "no MT5 data returned"], at);
        continue;
      }
      const reasons = [...s.problems];
      if (!s.h1_valid) reasons.push("H1 data invalid");
      if (s.h1_stale) reasons.push("H1 data stale (market closed or feed stalled)");
      if (!s.tick_fresh || !freshTick(s.tick_time_utc, this.now())) reasons.push("tick not fresh");
      if (!s.last_closed_h1_open_utc) reasons.push("no closed H1 candle");
      else if (this.deps.gate?.syncToH1) {
        const open = Date.parse(s.last_closed_h1_open_utc);
        const baseline = this.baseline.get(symbol);
        if (open % 3_600_000 !== 0 || open + 3_600_000 > this.now() ||
            (baseline && open < Date.parse(baseline))) reasons.push("invalid closed H1 time");
      }
      if (reasons.length) {
        this.dataHold(symbol, [...new Set(reasons)], at);
        continue;
      }
      if (readyAtStart.has(symbol) && !this.ready.has(symbol)) continue;
      if (!this.pollOk.has(symbol)) {
        this.pollOk.add(symbol);
        this.deps.emit({ type: "data-ok", at, symbol });
      }
      this.lastDataStatus.delete(symbol);
      this.ready.set(symbol, { at: Date.parse(at), state: s });
      if (this.running.has(symbol) || this.paused || this.controller.signal.aborted || this.feeIssue(s)) continue;

      const h1 = this.deps.gate?.syncToH1 ? new Date(s.last_closed_h1_open_utc!).toISOString()
        : s.last_closed_h1_open_utc as string;
      const start = this.baseline.get(symbol);
      if (start === undefined && !this.deps.analyzeOnStart) {
        // The candle that is already closed at start-up is not new information. The gate is not
        // consulted here, so no cooldown or daily call is consumed.
        this.baseline.set(symbol, h1);
        this.deps.emit({ type: "baseline", at, symbol, h1 });
        continue;
      }
      const fingerprint = this.setupFingerprint(s);
      const ticket = this.recovery.get(symbol);
      if (ticket) {
        const reason = this.recoveryStatus(ticket);
        if (reason !== "queued") {
          this.recovery.delete(symbol);
          const progress = this.progress.get(symbol);
          if (progress) progress.recovery = reason;
          this.deps.emit({ type: "recovery", at, symbol, reason });
        }
      }
      const recovering = this.recovery.has(symbol);
      if (recovering && ticket && Date.parse(at) - ticket.at < 10_000) continue;
      if (!recovering && h1 === start && !fingerprint) continue;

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

      if (this.slotsFull()) continue;
      const decision = this.gate(symbol).shouldAnalyze({
        closedH1CandleTime: h1,
        ...(fingerprint ? { setupFingerprint: fingerprint } : {}),
        nowMs: this.now(),
      }, recovering);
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
      this.launch(symbol, recovering ? `fresh analysis after data recovery (H1 ${h1})` : trigger, s, recovering);
    }
  }

  /** Whether any analysis is in flight (or one for a specific symbol). */
  get analyzing(): boolean {
    return this.running.size > 0;
  }

  /** Reserve run slots until usage is recorded, not until risk preflight finishes. */
  private slotsFull(): boolean {
    const { runs, limits } = this.deps.budget.snapshot();
    return runs + this.pendingUsage >= limits.maxRunsPerDay;
  }

  private dataIssue(symbol: string): string | null {
    const poll = this.ready.get(symbol);
    if (!poll) {
      const message = this.lastDataStatus.get(symbol);
      if (!message) return "Đang chờ MT5";
      return message.startsWith("BLOCKED:") ? message : `DATA_HOLD: ${message}`;
    }
    const age = this.now() - poll.at;
    return age < 0 || age > 30_000 || !freshTick(poll.state.tick_time_utc, this.now()) ? "Dữ liệu đã cũ, chờ lần cập nhật mới" : null;
  }

  private feeIssue(state?: ReadyPoll): string | null {
    const fee = state?.fee_check;
    if (fee?.status === "OK" && fee.unit_confirmed === true) return null;
    return `Chặn đặt lệnh: ${fee?.reason || "fee check unavailable"}`;
  }

  private recoveryStatus(ticket: { at: number; permissions: number | undefined }) {
    const age = this.now() - ticket.at;
    if (age < 0 || age > (this.deps.recoveryWindowMs ?? 90_000)) return "expired" as const;
    if (this.controller.signal.aborted || ticket.permissions !== this.deps.permissionVersion?.() || !this.deps.allowDataRecovery?.())
      return "cancelled" as const;
    return "queued" as const;
  }

  analysisStatus() {
    return this.symbols.map((symbol) => {
      const p = this.progress.get(symbol);
      const dataIssue = this.dataIssue(symbol);
      const ticket = this.recovery.get(symbol);
      const recovery = ticket ? this.recoveryStatus(ticket) : p?.recovery;
      const open = this.ready.get(symbol)?.state.last_closed_h1_open_utc;
      return {
        symbol,
        ...(this.deps.watchOnly?.includes(symbol) ? { watchOnly: true } : {}),
        ...(recovery ? { recovery } : {}),
        dataIssue,
        ...(this.deps.gate?.syncToH1 ? {
          analyzedH1Close: p?.analyzedH1Close ?? null,
          nextH1Close: !dataIssue && open ? new Date(Date.parse(open) + 2 * 3_600_000).toISOString() : null,
        } : {}),
        feeIssue: this.ready.has(symbol) ? this.feeIssue(this.ready.get(symbol)?.state) : null,
        running: this.running.has(symbol),
        completed: p?.completedAgents.length ?? 0,
        completedAgents: [...(p?.completedAgents ?? [])],
        startedAt: p?.startedAt ?? null,
        usage: p?.usage ? { inputTokens: p.usage.inputTokens, outputTokens: p.usage.outputTokens } : null,
        total: this.deps.requiredAgents.length,
        failed: p?.failed ?? false,
        failureReason: p?.failureReason ?? null,
        result: p?.result ?? null,
      };
    });
  }

  /** A manual run bypasses the scheduled H1 trigger, never data, budget or in-flight checks. */
  analyzeNow(target: { all: true } | { symbol: string }) {
    const started: string[] = [];
    const skipped: { symbol: string; reason: string }[] = [];
    for (const symbol of "symbol" in target ? [target.symbol] : this.symbols) {
      const reason = this.startManual(symbol);
      if (reason) skipped.push({ symbol, reason });
      else started.push(symbol);
    }
    return {
      started: started.length > 0,
      symbols: started,
      skipped,
      reason: started.length ? undefined : skipped[0]?.reason,
    };
  }

  private startManual(symbol: string): string | undefined {
    if (!this.symbols.includes(symbol)) return "Mã không có trong cấu hình";
    if (this.paused || this.controller.signal.aborted) return "Desk đang tạm dừng";
    if (this.running.has(symbol)) return "Đang phân tích";
    const poll = this.ready.get(symbol);
    const issue = this.dataIssue(symbol);
    if (!poll || issue) return issue ?? "Đang chờ MT5";
    const budget = this.deps.budget.check();
    if (!budget.allowed) return budget.reason;
    if (this.slotsFull()) return "Hết lượt AI khả dụng trong ngày";
    this.launch(symbol, `phân tích ngay theo yêu cầu (H1 ${poll.state.last_closed_h1_open_utc})`, poll.state);
    return undefined;
  }

  private launch(symbol: string, trigger: string, state: ReadyPoll, recovering = false): void {
    this.recovery.delete(symbol); // a manual run also supersedes any queued recovery
    const progress: AnalysisProgress = { completedAgents: [], ...(recovering ? {recovery: "running" as const} : {}) };
    this.progress.set(symbol, progress);
    this.pendingUsage++;
    const run = this.analyze(symbol, trigger, state, progress, recovering)
      .catch(() => {
        progress.failed = true;
        this.deps.emit({ type: "error", at: this.iso(), message: `${symbol} analysis failed` });
      })
      .finally(() => {
        if (progress.recovery === "running") delete progress.recovery;
        this.running.delete(symbol);
      });
    this.running.set(symbol, run);
  }

  /** Non-empty only when price trades outside the last closed H1 candle's range. */
  private setupFingerprint(s: Extract<PollSymbolState, { ok: true }>): string {
    const { bid, last_closed_h1_high: high, last_closed_h1_low: low } = s;
    if (typeof bid !== "number" || typeof high !== "number" || typeof low !== "number") return "";
    if (bid > high) return `above-h1-high:${s.last_closed_h1_open_utc}`;
    if (bid < low) return `below-h1-low:${s.last_closed_h1_open_utc}`;
    return "";
  }

  private dataHold(symbol: string, reasons: string[], at: string, source: "poll" | "context" = "poll"): void {
    if (source === "poll") this.pollOk.delete(symbol);
    this.ready.delete(symbol);
    const key = reasons.join("|");
    if (this.lastDataStatus.get(symbol) === key) return;
    this.lastDataStatus.set(symbol, key);
    this.deps.emit({ type: "data-hold", at, symbol, reasons });
  }

  private async analyze(
    symbol: string,
    trigger: string,
    state: ReadyPoll,
    progress: AnalysisProgress,
    recovering: boolean,
  ): Promise<void> {
    const update = (agents: string[]) => {
      progress.completedAgents = this.deps.requiredAgents.filter((name) => agents.includes(name));
    };
    const cycle_id = randomUUID();
    const permissions = this.deps.permissionVersion?.();
    const pauseVersion = this.pauseVersion;
    const turn = new AbortController();
    const signalForTurn = AbortSignal.any([this.controller.signal, turn.signal]);
    const session = contextSession(this.analysisReader, symbol, this.now,
      this.deps.allowDataRecovery ? () => turn.abort() : undefined, this.deps.verifiedAnalysisClock === true);
    const held = (lostPoll?: string) => {
      const at = this.iso();
      const reason = lostPoll ?? session.dataReason() ?? "Không lấy được dữ liệu thị trường.";
      if (!recovering && (lostPoll || session.retryable()) && this.deps.allowDataRecovery?.() &&
          !this.controller.signal.aborted && !this.paused && pauseVersion === this.pauseVersion &&
          permissions === this.deps.permissionVersion?.()) {
        this.recovery.set(symbol, { at: Date.parse(at), permissions });
        this.deps.emit({ type: "recovery", at, symbol, reason: "queued" });
      } else if (recovering) {
        progress.recovery = "exhausted";
        this.deps.emit({ type: "recovery", at, symbol, reason: "exhausted" });
      }
      progress.result = { at, final: "HOLD", displayStatus: "DATA_HOLD", duplicate: false, dataReason: reason };
      this.dataHold(symbol, [reason], at, "context");
    };
    let result: AnalysisResult;
    let initial: MarketContext | null;
    try {
      initial = await session.load(signalForTurn);
      if (!initial) return held();
      // A poll can go stale while the initial context is loading. Discard it before starting AI.
      const lostPoll = this.dataIssue(symbol);
      if (lostPoll && this.deps.allowDataRecovery?.()) return held("MT5 poll unavailable before analysis");
      if (
        lostPoll || this.paused || pauseVersion !== this.pauseVersion ||
        this.controller.signal.aborted || permissions !== this.deps.permissionVersion?.() ||
        (recovering && (!this.deps.allowDataRecovery?.() || !this.deps.budget.check().allowed ||
          this.feeIssue(this.ready.get(symbol)?.state)))
      ) {
        const at = this.iso();
        const reason = "BLOCKED: analysis interrupted";
        progress.result = { at, final: "HOLD", displayStatus: "BLOCKED", duplicate: false };
        this.dataHold(symbol, [reason], at, "context");
        return;
      }
      if (this.deps.gate?.syncToH1) {
        const close = initial.regime.H1.as_of_utc;
        if (Date.parse(close) !== Date.parse(state.last_closed_h1_open_utc!) + 3_600_000) {
          return held("H1 changed between poll and analysis");
        }
        progress.analyzedH1Close = close;
      }
      const at = this.iso();
      progress.startedAt = at;
      this.deps.emit({ type: "analysis-started", at, symbol, trigger, cycle_id });
      result = await this.deps.analyze(
        deskPrompt(symbol, trigger, state, at) + (this.deps.limitOrders ? `\n${limitInstructions}` : ""),
        signalForTurn,
        update,
        session.tools,
      );
    } catch (error) {
      this.deps.budget.record({ inputTokens: 0, outputTokens: 0 });
      if (turn.signal.aborted) return held();
      progress.failed = true;
      const message = error instanceof Error ? error.message : String(error);
      this.deps.emit({ type: "error", at: this.iso(), message: `${symbol} analysis failed: ${message}` });
      return;
    } finally {
      this.pendingUsage--;
    }
    update(result.agents);
    this.deps.budget.record(result.usage);
    progress.usage = result.usage;
    if (turn.signal.aborted) return held();
    progress.failed = result.status !== "completed";
    if (progress.failed) {
      progress.failureReason = result.modelDenied
        ? "API từ chối quyền dùng model. Kiểm tra model và gói API."
        : "Lượt AI không hoàn thành. Chưa có tín hiệu.";
      this.deps.emit({ type: "error", at: this.iso(), message: `${symbol}: ${progress.failureReason}` });
      return;
    }
    // A bad poll can evict ready while the agents run. Missing market data is
    // not a fee rejection. Discard this turn before publishing or sizing it.
    const pollIssue = this.dataIssue(symbol);
    if (pollIssue) {
      // Do not copy raw broker errors into the analysis result.
      return held(pollIssue.includes("tick not fresh")
        ? "Báo giá tick không còn hợp lệ khi kết thúc phân tích (STALE_TICK)."
        : "Dữ liệu MT5 bị thiếu hoặc đã cũ khi kết thúc phân tích.");
    }
    const ai = parseFinalDecision(result.answer, symbol);
    // Progress is a count, not proof: reject extra, repeated or substituted roles too.
    const roster = this.deps.requiredAgents;
    const completeTeam = roster.length === 8 && new Set(roster).size === 8 &&
      result.agents.length === 8 && roster.every(name => result.agents.includes(name));
    let issue = session.issue(ai, result.challenger);
    const feeIssue = this.feeIssue(state) ?? this.feeIssue(this.ready.get(symbol)?.state);
    const prechecks = session.diagnostics(ai, result.challenger);
    let issueReason = issue === "DATA_HOLD"
      ? session.dataReason() ?? "Dữ liệu MT5 bắt buộc không hợp lệ trong lúc phân tích."
      : session.rejectionReason(ai);
    // Never attribute another trial's rejection to this proposal just because prices coincide.
    if (issue === "BLOCKED" && ai && ai.decision !== "HOLD") {
      const refused = prechecks.filter(c => c.status === "REJECTED");
      const same = refused.filter(c => c.matches);
      if (same.length) issueReason = "Kiểm tra sơ bộ từ chối đúng phương án này. " + same.flatMap(c => c.reasons).join(" • ");
      else if (refused.length) issueReason = "Có lần kiểm tra sơ bộ bị từ chối nhưng không xác minh được là cùng đề xuất và lượt Risk Challenger. Chưa duyệt thực thi.";
      else issueReason = "Chưa xác minh được phê duyệt rủi ro cho đúng phương án trong lượt này.";
    }
    if (issue === "BLOCKED") {
      const unverified = prechecks.filter(c => c.status === "UNVERIFIED");
      const matching = unverified.find(c => c.matches);
      if (matching || (unverified.length && !prechecks.some(c => c.matches && c.status === "REJECTED"))) {
        const scope = matching ? "đúng đề xuất này" : "một phương án thử trong lượt phân tích";
        issueReason = `Không xác minh được kết quả tính khối lượng cho ${scope}. ${(matching ?? unverified[0])?.reasons.join(" • ")}`;
      }
    }
    if (!completeTeam && issue !== "DATA_HOLD") {
      issue = "BLOCKED";
      issueReason = "Cần đúng 8 chuyên gia, mỗi vai trò chỉ báo cáo một lần.";
    } else if (ai && ai.decision !== "HOLD" && ai.status === "READY_TO_EXECUTE" && issue !== "DATA_HOLD") {
      if ((this.deps.limitOrders && !ai.order_type) || (!this.deps.limitOrders && ai.order_type === "LIMIT")) {
        issue = "BLOCKED";
        issueReason = "Thiếu loại lệnh hoặc Desk chưa cho phép LIMIT.";
      } else if (!matchesTrader(ai, result.traderReport)) {
        issue = "BLOCKED";
        issueReason = "Đề xuất không khớp báo cáo Trader.";
      } else if (issue) {
        issueReason ??= "Thiếu phê duyệt sizing hợp lệ của Risk Challenger cho đúng đề xuất.";
      } else {
        // Agreement alone is insufficient if the proposed prices contradict the direction.
        const sign = ai.decision === "BUY" ? 1 : -1;
        if (sign * (ai.entry - ai.stop_loss) <= 0 || ai.take_profit.some(tp => sign * (tp - ai.entry) <= 0)) {
          issue = "BLOCKED";
          issueReason = "Mức dừng lỗ hoặc chốt lời không phù hợp với hướng giao dịch.";
        }
      }
    }
    const interrupted = () =>
      permissions !== this.deps.permissionVersion?.() || this.paused || this.controller.signal.aborted;
    let quote: { asOf: number; expiresAt: number } | null = null;
    let finalSnapshot: unknown;
    if (
      !issue && !feeIssue && ai && ai.decision !== "HOLD" && ai.status === "READY_TO_EXECUTE" && completeTeam
    ) {
      // Retry only the read, never the agents, sizing, or an order. No cached fallback.
      let failure = "Không đọc được báo giá cuối từ bridge.";
      const attempts = this.deps.retryFinalQuote === false ? 1 : 2;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (interrupted() || this.dataIssue(symbol) || this.feeIssue(this.ready.get(symbol)?.state)) break;
        const signal = attempt === 0 ? this.controller.signal
          : AbortSignal.any([this.controller.signal, AbortSignal.timeout(3000)]);
        let snapshot: unknown;
        try {
          snapshot = await this.deps.mt5.callTool("mt5_get_market_snapshot", { symbol }, signal);
        } catch {
          failure = "Không đọc được báo giá cuối từ bridge.";
          continue;
        }
        if (signal.aborted) break;
        const checked = checkFinalQuote(snapshot, initial, this.now());
        if (checked.ok) {
          if (!triggerConfirmed(ai, snapshot)) {
            issue = "BLOCKED";
            issueReason = "Chưa xác nhận được điều kiện vào lệnh trên nến M15 đã đóng.";
            break;
          }
          finalSnapshot = snapshot;
          quote = checked;
          break;
        }
        failure = checked.reason;
        if (!checked.retry) break;
      }
      if (interrupted()) {
        issue = "BLOCKED";
        issueReason = "Quyền giao dịch đã thay đổi hoặc Desk đã dừng. Cần phân tích lại.";
      } else if (this.dataIssue(symbol)) {
        issue = "DATA_HOLD";
        issueReason = "Kiểm tra H1 và tick không còn hợp lệ khi xác nhận giá cuối.";
      } else if (this.feeIssue(this.ready.get(symbol)?.state)) {
        issue = "BLOCKED";
        issueReason = "Không xác nhận được phí giao dịch khi kiểm tra giá cuối.";
      } else if (!quote && !issue) {
        issue = "DATA_HOLD";
        issueReason = failure;
      }
    }
    const signal = await this.finalize(cycle_id, symbol, trigger, result, ai, issue, feeIssue, issueReason);
    signal.prechecks = prechecks;
    const now = this.now();
    if (signal.displayStatus === "HOLD" && initial.watchlist.length && !this.dataIssue(symbol) &&
        !interrupted() && validContext(initial, symbol, now)) {
      signal.displayStatus = "WATCHLIST";
      signal.watchlist = initial.watchlist;
    }
    if (signal.final !== "HOLD" &&
        (!quote || !(quote.asOf <= now && now <= quote.expiresAt) || this.dataIssue(symbol))) {
      signal.final = "HOLD";
      signal.volume = null;
      signal.displayStatus = "DATA_HOLD";
      signal.reasons.push("Báo giá đã hết hạn hoặc dữ liệu không còn hợp lệ sau khi tính khối lượng.");
    }
    // Do not turn an earlier analysis into a trade after an OFF/ON or emergency-stop cycle.
    if (signal.final !== "HOLD" && interrupted()) {
      signal.final = "HOLD";
      signal.volume = null;
      signal.displayStatus = "BLOCKED";
      signal.reasons.push("Permissions changed or desk stopped during analysis; a fresh run is required");
    }
    // Attach diagnostics only after all vetoes. They cannot change approval, sizing or deduplication.
    if (signal.final !== "HOLD" && ai && ai.decision !== "HOLD") {
      signal.quality = signalQuality(initial, finalSnapshot, ai, signal.riskEngine, now);
    }
    const key = [
      signal.displayStatus,
      signal.ai && signal.ai.decision !== "HOLD" ? signal.ai.order_type ?? "MARKET" : "",
      JSON.stringify(signal.watchlist),
      signal.ai?.entry?.toPrecision(5),
      signal.ai?.stop_loss?.toPrecision(5),
    ].join("|");
    const previous = this.lastSignals.get(symbol);
    const window = this.deps.dedupMs ?? this.deps.gate?.cooldownMs ?? 60 * 60 * 1000;
    const duplicate = !!previous && previous.key === key && this.now() - previous.at < window;
    progress.result = { at: signal.at, final: signal.final, displayStatus: signal.displayStatus, duplicate,
      ...(ai?.status === "CONDITIONAL" ? {conditional: true as const} : {}) };
    if (duplicate) {
      this.deps.emit({ type: "duplicate-suppressed", at: this.iso(), symbol, final: signal.final });
      return;
    }
    this.lastSignals.set(symbol, { key, at: this.now() });
    const event: DeskEvent = { type: "signal", at: this.iso(), signal };
    this.signalLog.push(event);
    if (this.signalLog.length > 200) this.signalLog.shift();
    await this.deps.emit(event);
  }

  /** Applies the non-AI safety rules to the AI's answer. */
  private async finalize(
    cycle_id: string,
    symbol: string,
    trigger: string,
    result: AnalysisResult,
    ai: AiDecision | null,
    issue: "BLOCKED" | "DATA_HOLD" | undefined,
    feeIssue: string | null,
    issueReason: string | undefined,
  ): Promise<DeskSignal> {
    const reasons: string[] = feeIssue ? [feeIssue] : [];
    if (issue) reasons.push(issueReason ?? "Phương án không qua bước kiểm tra rủi ro trong lúc phân tích.");
    const missingAgents = this.deps.requiredAgents.filter((name) => !result.agents.includes(name));
    const waiting = ai?.status === "WATCHLIST" || ai?.status === "CONDITIONAL" ? ai.status : undefined;
    let final: Decision = issue || feeIssue || ai?.status !== "READY_TO_EXECUTE" ? "HOLD" : ai.decision;
    let volume: number | null = null;
    let riskEngine: unknown = null;
    let finalCheck: RiskObservation = {status:"NOT_CHECKED", reasons:[]};

    if (result.status !== "completed") reasons.push(`AI run ended with status ${result.status}`);
    if (!ai) reasons.push("Không đọc được dòng quyết định cuối của AI (FINAL_DECISION).");
    if (missingAgents.length) reasons.push(`agents not consulted: ${missingAgents.join(", ")}`);

    if (final !== "HOLD") {
      if (result.status !== "completed" || missingAgents.length || !ai?.entry || !ai.stop_loss) {
        if (ai && (!ai.entry || !ai.stop_loss)) reasons.push("BUY/SELL without numeric entry and stop-loss");
        final = "HOLD";
      } else {
        try {
          const request = {
            symbol, side: final === "BUY" ? "buy" : "sell",
            entry_price: ai.entry, stop_loss_price: ai.stop_loss,
          };
          riskEngine = await this.deps.mt5.callTool("mt5_calculate_position_size", request, this.controller.signal);
          const r = riskEngine as {
            approved?: boolean;
            decision?: string;
            volume?: number | null;
            reasons?: string[];
          };
          if (
            approvedSizing(r, request, this.now()) &&
            r.decision === "RISK_APPROVED" &&
            r.approved === true &&
            typeof r.volume === "number" &&
            Number.isFinite(r.volume) &&
            r.volume > 0
          ) {
            volume = r.volume;
            finalCheck = sizingObservation(r, true);
          } else {
            finalCheck = sizingObservation(r, false);
            const distanceReason = entryDistanceReason(r);
            if (distanceReason) reasons.push(distanceReason);
            const otherReasons = r.reasons?.filter(
              (reason) => !distanceReason || !/^entry .+ points from executable price /.test(reason),
            );
            if (otherReasons?.length) reasons.push(...otherReasons.map((reason) => `Risk Engine: ${reason}`));
            else if (!distanceReason) reasons.push("Hệ thống kiểm tra rủi ro không duyệt phương án cuối cùng.");
            final = "HOLD";
          }
        } catch {
          finalCheck = {status:"UNAVAILABLE", reasons:[]};
          reasons.push("Không nhận được kết quả tính khối lượng hợp lệ từ Risk Engine.");
          final = "HOLD";
        }
      }
    }
    return {
      cycle_id,
      // A HOLD without a directional proposal still has a trace ID, never a sizing proof.
      proposal_id: ai && ai.decision !== "HOLD" ? ai.proposal_id : `hold_${cycle_id}`,
      at: this.iso(),
      symbol,
      trigger,
      final,
      displayStatus: issue ?? (reasons.length ? "BLOCKED" : (waiting ?? final)),
      watchlist: [],
      reasons,
      ai,
      volume,
      riskEngine,
      finalCheck,
      agentsConsulted: result.agents,
      missingAgents,
      usage: result.usage,
      answer: result.answer,
      readOnly: true,
      ...(this.deps.watchOnly?.includes(symbol) ? { watchOnly: true as const } : {}),
    };
  }
}
