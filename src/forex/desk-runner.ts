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
import * as catalog from "./catalog.js";
import { closeSlot, instructions, observe, priorEvidence, rangeBreak, reconcile, watching, type Observation, type M15Failure } from "./opportunity.js";
import { BalancedAnalysisGate, type AnalysisGateOptions } from "./balanced-policy.js";
import { challengerApproves, limitInstructions, matchesTrader, proposalInstructions, readDecision, triggerConfirmed, type AiDecision } from "./entry-contract.js";
export type { AiDecision } from "./entry-contract.js";
import { approvedSizing, blockingGaps, freshTick, checkFinalQuote, contextSession, entryDistanceReason, validContext, type MarketContext } from "./market-context.js";
import { sizingClockLeadMs, sizingObservation, sizingProblem, type RiskObservation } from "./market-context.js";
import type { EntryOutcome } from "./auto-entry.js";
import type { Mt5Caller } from "./mt5-tools.js";
import { signalQuality } from "./signal-quality.js";
import type { AgentDiagnostic } from "./desk-review.js";
import { explicitVeto, makeDiagnosticRecord, type HoldDiagnosticsStore } from "./hold-diagnostics.js";
import { buildCycleSnapshot } from "./snapshot-recorder.js";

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

type Exposure = "FLAT" | "OCCUPIED" | "UNKNOWN";
type GapSample = { count: number; close: number; hint: "WEEKEND_POSSIBLE" | "SESSION_POSSIBLE" | "UNEXPLAINED" };
const failureLabels = new Map<string, string>([
  ['SNAPSHOT', 'Dữ liệu đầu lượt chưa sẵn sàng'],
  ['REPORT_MISSING', 'Thiếu báo cáo hợp lệ'],
  ['REVIEW_INVALID', 'Không xác minh được trình tự hoặc báo cáo của nhóm'],
  ['SPECIALIST_CAP', 'Chuyên gia đã chạm giới hạn xử lý'],
  ['SPECIALIST_FAILED', 'Chuyên gia chưa hoàn tất báo cáo'],
  ['MODEL_DENIED', 'API từ chối quyền dùng model'],
  ['RATE_LIMIT', 'API giới hạn tần suất yêu cầu'],
  ['CANCELLED', 'Lượt phân tích đã bị hủy'],
  ['MAIN_CAP', 'Bước tổng hợp đã chạm giới hạn xử lý'],
  ['MAIN_CONTEXT', 'Nội dung tổng hợp vượt giới hạn ngữ cảnh'],
  ['MAIN_PROVIDER', 'Lỗi API ở bước tổng hợp'],
  ['MAIN_FILTER', 'Phản hồi tổng hợp bị lọc'],
  ['MAIN_FAILED', 'Bước tổng hợp không hoàn tất'],
]);
export type AnalysisResult = {
  failureCode?: string;
  exposure?: Exposure;
  exposureAfter?: Exposure;
  entryTrials?: {proposal:string; side:string; entry:number; stop:number; type:"MARKET"|"LIMIT"|null}[];
  gapSamples?: Partial<Record<"H4" | "H1" | "M15", GapSample>>;
  answer: string; usage: AiUsage; agents: string[]; status: string; modelDenied?: boolean;
  traderReport?: string;
  opinions?: Record<string, string>;
  challenger?: { run: string; report: string };
  agentDiagnostics?: AgentDiagnostic[];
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
  prechecks?: (ReturnType<ReturnType<typeof contextSession>["diagnostics"]>[number] & {orderType?: "MARKET" | "LIMIT"; matchesTrader?: boolean})[];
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
  | { type: "signal"; at: string; signal: DeskSignal; holdTrace?: HoldTrace }
  | { type: "duplicate-suppressed"; at: string; symbol: string; final: Decision; holdTrace?: HoldTrace }
  | { type: "error"; at: string; message: string; failureCode?: string };

type ReadyPoll = Extract<PollSymbolState, { ok: true }>;
type WatchRecord = { observation: Observation; permissions: number | undefined; retryAt: number };
// Observation only: keep explanations out of DeskSignal, sizing, dedup and order ports.
type HoldStage = "DATA" | "EXPOSURE" | "INTERRUPTED" | "TEAM" | "FORMAT" | "ORDER_TYPE" | "TRADER" | "CHALLENGER"
  | "PREFLIGHT" | "PRECHECK_REJECTED" | "LEVELS" | "M15" | "FEE" | "SIZING" | "SIZING_UNAVAILABLE"
  | "CONDITIONAL" | "WATCHLIST" | "AI_HOLD" | "INTERNAL_ERROR";

function observeFrames(context: MarketContext, signal: DeskSignal, samples?: AnalysisResult["gapSamples"]) {
  const { H4, H1, M15 } = context.regime;
  // Use only the original closed bars. Never infer the regime of a newer M15 bar.
  // Scheduled weekend/session breaks explained in gap_details are not missing data:
  // only unexplained or MISSING_BARS breaks make a frame unavailable.
  const gap = context.quality.gaps;
  const blocking = blockingGaps(context);
  const frames = {
    H4: blocking.H4 ? "UNAVAILABLE" : H4.regime,
    H1: blocking.H1 ? "UNAVAILABLE" : H1.regime,
    M15: blocking.M15 || signal.quality?.regimes.M15 === "UNAVAILABLE" ? "UNAVAILABLE" : M15.regime,
  };
  const trend = (state: string) => state === "TRENDING_UP" ? 1 : state === "TRENDING_DOWN" ? -1 : 0;
  const h4 = trend(frames.H4), h1 = trend(frames.H1), m15 = trend(frames.M15);
  const side = signal.ai?.decision === "BUY" ? 1 : signal.ai?.decision === "SELL" ? -1 : 0;
  const pattern = Object.values(frames).includes("UNAVAILABLE") ? "MISSING"
    : !h4 || !h1 || !m15 ? "MIXED"
    : h4 === h1 ? (h4 === m15 ? "ALIGNED" : "PULLBACK_CANDIDATE")
    : h1 === m15 ? "REVERSAL_CANDIDATE" : "H1_CONFLICT";
  const gapHints: Record<string, string> = {};
  for (const tf of ["H4", "H1", "M15"] as const) {
    if (!gap[tf]) continue;
    const sample = samples?.[tf];
    gapHints[tf] = sample && sample.count === gap[tf] && sample.close === Date.parse(context.regime[tf].as_of_utc)
      && (sample.hint === "WEEKEND_POSSIBLE" || sample.hint === "UNEXPLAINED" ||
        (sample.hint === "SESSION_POSSIBLE" && (tf === "H1" || tf === "M15") && signal.symbol === "XAUUSDc")) ? sample.hint : "UNKNOWN";
  }
  return { frames, gaps: { ...gap }, blockingGaps: blocking,
    gapDetails: context.quality.gap_details ?? null, gapHints, pattern, asOf: M15.as_of_utc,
    counterTrend: !!side && h4 === -side && h1 === -side ? signal.ai?.decision : null };
}

const reasonCodes = ["TREND_CONFLICT", "WAIT_SETUP", "WAIT_CONFIRMATION", "LOW_NET_RR", "HIGH_COST", "UNCERTAIN", "EXPOSURE_UNKNOWN", "RISK_UNVERIFIED", "CHALLENGER_REJECTED", "RISK_NOT_CHECKED", "DATA_GAP",
  "BREAK_ABOVE", "BREAK_BELOW", "RETEST_REQUIRED", "NO_STRUCTURE", "NO_LEVEL", "OUTSIDE_BOUNDS", "NO_STOP"];
const waitCodes = ["M15_CLOSE_ABOVE", "M15_CLOSE_BELOW", "RETEST", "SETUP", "TREND_ALIGNMENT", "CONFIRMATION", "RISK_VERIFICATION", "OTHER"];
type HoldTrace = { h1: string; stage: HoldStage; reason: string | null; wait: string | null };
type HoldRecord = HoldTrace & { at: string; duplicate: boolean; exposure?: string };

const entryComparison = [
  "Before deciding, compare MARKET at the executable quote against LIMIT at an independently justified level. Assess confirmation, costs and missing evidence separately; report net reward/risk for measurement only, never as a veto, and never use LOW_NET_RR as a blocker. A watch is not an order, but a complete setup should be proposed now rather than deferred for one more confirmation cycle or for low reward/risk. Under the conditional-force rule, confirmation-waiting alone never blocks a READY_TO_EXECUTE proposal when data is fresh, exposure is verified FLAT and entry plus structural stop can be named; HOLD only for the listed safety blockers. Never invent a price or substitute a different proposal.",
  `Only on HOLD, provide exactly one MARKET_REASON: line and one LIMIT_REASON: line before FINAL_DECISION, each with one code from ${reasonCodes.join(", ")}. Use UNCERTAIN if evidence is insufficient. Never add these to JSON or a directional decision.`,
  "Use the most specific evidenced blocker for each route, not a generic wait by default. BREAK_ABOVE/BELOW means a required close beyond resistance/support, RETEST_REQUIRED a necessary retest, NO_STRUCTURE no actionable pattern, NO_LEVEL no independent LIMIT level, OUTSIDE_BOUNDS a verified distance violation and NO_STOP no structural stop. Name the missing evidence for each route in the analysis. Never invent a watch to explain HOLD.",
].join(" ");

// Evidence from this turn only. Never copy raw reports or guess a vote from a role.
function holdEvidence(result: AnalysisResult, signal: DeskSignal, compareEntries: boolean) {
  const trader = result.traderReport && readDecision(result.traderReport, signal.symbol, "TRADER_PROPOSAL");
  const opinions = Object.fromEntries(Object.entries(result.opinions ?? {}).filter(([role, tag]) =>
    result.agents.includes(role) && ["BUY", "SELL", "HOLD", "NEUTRAL", "BULLISH", "BEARISH"].includes(tag)));
  const main = signal.ai;
  const matched = signal.prechecks?.filter(c => c.matches) ?? [];
  const lines = result.answer.trim().split(/\r?\n/).slice(0, -1).map(line => line.trim().toUpperCase());
  const label = (prefix: string, values: readonly string[]) => {
    const tags = lines.filter(line => line.startsWith(prefix));
    if (tags.length !== 1) return null;
    // Accept one leading code; bounded explanatory text after a separator is ignored.
    const code = tags[0]!.slice(prefix.length).trim().split(/[\s—–:;,.(]/)[0] ?? "";
    return main?.decision === "HOLD" && values.includes(code) ? code : null;
  };
  const wait = label("WAIT_FOR:", waitCodes);
  const review = trader && trader.decision !== 'HOLD' && trader.status === 'READY_TO_EXECUTE' && result.challenger
    ? {proposalId: trader.proposal_id, report: result.challenger.report} : undefined;
  const veto = explicitVeto(review);
  const approved = !!review && challengerApproves(review.report, review.proposalId);
  const traderChecks = signal.prechecks?.filter(c => c.matchesTrader) ?? [];
  const verified = (code: string | null) => code !== 'CHALLENGER_REJECTED' || veto ? code
    : traderChecks.some(c => c.status === 'REJECTED') ? 'RISK_REJECTED'
    : approved && traderChecks.some(c => c.status === 'APPROVED') ? 'MAIN_HOLD_AFTER_APPROVAL'
    : traderChecks.length ? 'RISK_UNVERIFIED' : 'RISK_NOT_CHECKED';
  const reason = verified(label("HOLD_REASON:", reasonCodes));
  const marketReason = compareEntries ? verified(label("MARKET_REASON:", reasonCodes)) : null;
  const limitReason = compareEntries ? verified(label("LIMIT_REASON:", reasonCodes)) : null;
  // Retain validated codes only, never raw model text in the UI or journal.
  const excerpt = Object.entries({ HOLD_REASON: reason, WAIT_FOR: wait, MARKET_REASON: marketReason, LIMIT_REASON: limitReason })
    .filter(([, code]) => code).map(([name, code]) => `${name}: ${code}`).join("\n");
  const exposure = result.exposure === "FLAT" || result.exposure === "OCCUPIED" ? result.exposure : "UNKNOWN";
  return { main: main?.decision ?? null, trader: trader ? trader.decision : null, opinions,
    ...(result.exposure !== undefined ? {exposure} : {}),
    reason,
    ...(compareEntries && main?.decision === "HOLD" ? { marketReason, limitReason } : {}),
    ...(excerpt ? {reasonExcerpt: excerpt} : {}),
    wait: main && main.decision !== "HOLD" && main.status !== "READY_TO_EXECUTE"
      ? (main.trigger?.kind === "M15_CLOSE_ABOVE" || main.trigger?.kind === "M15_CLOSE_BELOW" ? main.trigger.kind : main.conditions.length ? "OTHER" : null)
      : wait,
    challenger: !!(main && main.decision !== "HOLD" && result.challenger && challengerApproves(result.challenger.report, main.proposal_id)),
    trials: (signal.prechecks?.length ?? 0) - matched.length,
    trialRejected: signal.prechecks?.filter(c => !c.matches && c.status === "REJECTED").length ?? 0,
    rejected: matched.filter(c => c.status === "REJECTED").length,
    matching: matched.length, finalCheck: signal.finalCheck?.status ?? "NOT_CHECKED" };
}

type AnalysisProgress = {
  // A completed, flat AI HOLD may request one fresh review, never an order.
  discovery?: { lastSlot: number; permissions: number | undefined; pauseVersion: number };
  evidence?: ReturnType<typeof holdEvidence>;
  holdStage?: HoldStage;
  shadow?: ReturnType<typeof observeFrames>;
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
  /** Optional append-only cycle diagnostics. It observes only and never gates execution. */
  diagnostics?: Pick<HoldDiagnosticsStore, "append" | "snapshot">;
  /**
   * Optional write-only cycle snapshot recorder for offline replay. It observes
   * only; a failed append never changes a signal or blocks a cycle.
   */
  snapshots?: { append(record: unknown): unknown };
  /** Model label recorded in snapshots, e.g. the selected Main+8 model id. */
  modelLabel?: () => string | undefined;
  /**
   * When provided, an exceptional M15 review (watch CONFIRMED or range break)
   * only triggers while this returns true (auto entry on). Regular H1 cycles
   * are unaffected. Flat exposure and fresh data are enforced separately.
   */
  autoEnabled?: () => boolean;
  mt5: Mt5Caller;
  analyze(
    prompt: string,
    signal: AbortSignal,
    progress?: (agents: string[]) => void,
    marketTools?: Mt5Caller,
    priorObservation?: string,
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
  /** V3.3: session-only observations; never an execution permission. */
  trackOpportunities?: (symbol: string) => boolean;
  portfolio?: boolean;
  /** Pinned by the launcher; never inferred from a proposal. */
  portfolioSymbols?: readonly string[];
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
    // Legacy two-module releases still load the base catalog.
    catalog.deskProposalInstructions ?? proposalInstructions,
    catalog.conditionalForceRule ?? "",
    "Main must not HOLD a READY_TO_EXECUTE Trader proposal for pure confirmation-waiting: repeat it unchanged after Challenger approval, or HOLD/BLOCKED only for a safety blocker (data, exposure, spread/cost, imminent high-impact event, Challenger/preflight/sizing rejection).",
    "Give the exact completed TRADER_PROPOSAL to the Risk Challenger. Repeat WATCHLIST or CONDITIONAL unchanged or use HOLD. Never upgrade a waiting plan. Only repeat a READY_TO_EXECUTE proposal unchanged after a single APPROVED RISK_VERDICT for its proposal_id from that Challenger, otherwise HOLD.",
    "Review the actual Trader and Challenger reports. Route every original READY_TO_EXECUTE proposal unchanged through independent Challenger review and exact sizing. After bound approval pass it unchanged as FINAL_DECISION for application preflight and final sizing. A missing MARKET_REASON label or an unusable alternative LIMIT is not a veto. Never convert a LIMIT to MARKET.",
    "A safety HOLD must cite concrete evidence: stale or missing data, no structural stop, unknown or conflicting exposure, abnormal spread or unverified costs, imminent high-impact event, or actual rejection. Use CHALLENGER_REJECTED only for an explicit REJECTED verdict matching the proposal ID, never an omitted check or unrelated verdict. Missing approval remains blocked. Do not claim downstream checks ran before the application runs them.",
    "Pending sizing is not a rejection. The Challenger must check the exact READY proposal first. After bound approval, return it unchanged for application preflight and final sizing unless a concrete safety veto applies. Main has no sizing tool by design. Never cite RISK_UNVERIFIED merely because final sizing has not run. Distinguish a Challenger veto (CHALLENGER_REJECTED) from an omitted check (RISK_NOT_CHECKED); missing approval never authorizes execution.",
    "For READY_TO_EXECUTE the entire response is the FINAL_DECISION line alone. Put no prose, citations or other text before or after it. If any entry condition remains, use CONDITIONAL or HOLD instead.",
    `Only for an already-decided HOLD, if supported, add separate lines before FINAL_DECISION: HOLD_REASON: followed by one of ${reasonCodes.join(", ")}; WAIT_FOR: followed by one of ${waitCodes.join(", ")}. Omit unknown labels. Never change the decision for reporting.`,
    "End with exactly one plain-text line FINAL_DECISION: followed by the JSON on that same line. No Markdown or code fences.",
  ].join("\n");
}

// Never use prose, conflicting safety reasons or a watch to authorize another check.
function riskOnlyHold(answer: string) {
  const lines = answer.trim().split(/\r?\n/).slice(0, -1).map(line => line.trim().toUpperCase()).filter(Boolean);
  return new Set(lines.map(l => l.split(':')[0])).size === lines.length &&
    lines.filter(l => /^HOLD_REASON: (RISK_UNVERIFIED|RISK_NOT_CHECKED)$/.test(l)).length === 1 &&
    lines.every(l => /^(HOLD_REASON: (RISK_UNVERIFIED|RISK_NOT_CHECKED)|WAIT_FOR: RISK_VERIFICATION|(MARKET|LIMIT)_REASON: (RISK_UNVERIFIED|RISK_NOT_CHECKED))$/.test(l));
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
  // Per symbol and process, one sample per completed analysis (including deduplicated runs).
  private readonly frameCounts = new Map<string, Record<string, number>>();
  private readonly holdHistory = new Map<string, HoldRecord[]>();
  private readonly watches = new Map<string, WatchRecord>();
  private readonly sampling = new Set<string>();
  private readonly m15Checks = new Map<string, (M15Failure & {at:number; slot:number; recovered:boolean})[]>();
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
      this.watches.clear();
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

  private tracking(symbol: string) {
    return this.deps.gate?.syncToH1 === true && !this.deps.watchOnly?.includes(symbol) &&
      /^(EURUSD|GBPUSD|XAUUSD|BTCUSD|ETHUSD)c$/.test(symbol) && this.deps.trackOpportunities?.(symbol) === true;
  }

  private currentWatch(symbol: string) {
    const record = this.watches.get(symbol);
    return record && record.permissions === this.deps.permissionVersion?.() ? record : undefined;
  }

  // Read only after a new M15 boundary. Never use an old sample after a manual run,
  // another poll, a permission change or a pause. No model calls on missing data.
  private async sample(symbol: string, record: WatchRecord) {
    const before = record.observation;
    const now = this.now();
    if (!watching(before) || closeSlot(now) <= before.lastClose || now < record.retryAt) return;
    if (closeSlot(now) > before.expires) {
      record.observation = {...before,phase:"EXPIRED"};
      return;
    }
    this.sampling.add(symbol);
    try {
      const timeout = AbortSignal.timeout(2000);
      const current = () => this.currentWatch(symbol) === record && record.observation === before &&
        !this.controller.signal.aborted && !this.paused && !this.running.has(symbol) && !this.dataIssue(symbol);
      let raw: unknown, failure: M15Failure | undefined;
      try {
        raw = await this.analysisReader.callTool("mt5_get_closed_candles", {symbol,timeframe:"M15",count:10},
          AbortSignal.any([this.controller.signal, timeout]));
      } catch {
        failure = {reason:timeout.aborted ? "TIMEOUT" : "READ_ERROR"};
      }
      if (!current()) return;
      if (!this.tracking(symbol)) { this.watches.delete(symbol); return; }
      const at = this.now(), slot = closeSlot(at);
      const rejected: M15Failure[] = [];
      if (timeout.aborted) failure = {reason:"TIMEOUT"};
      let next: Observation = failure ? {...before,issue:"NO_DATA"} : observe(before,raw,at,f=>rejected.push(f));
      failure ??= rejected[0];
      // Wait once for a small envelope lead. Never shift the clock, reuse a past slot or
      // waive any candle check. A stopped clock must still fail after the real timer fires.
      if (failure?.reason === "FUTURE" && failure.leadMs && failure.leadMs <= 16 && slot === closeSlot(now)) {
        await delay(failure.leadMs + 1);
        if (!current()) return;
        if (!this.tracking(symbol)) { this.watches.delete(symbol); return; }
        const after = this.now();
        if (closeSlot(after) === slot && after >= at) next = observe(before,raw,after);
      }
      const history = this.m15Checks.get(symbol) ?? [];
      const recovered = next.lastClose === slot && !next.issue;
      if (recovered) for (const item of history) if (item.slot === slot) item.recovered = true;
      if (failure) {
        history.unshift({at,slot,...failure,recovered});
        this.m15Checks.set(symbol,history.slice(0,32));
      }
      record.observation = next;
      record.retryAt = this.now() + 30_000;
    } finally { this.sampling.delete(symbol); }
  }

  /** One poll. Never calls the AI unless every precondition holds. */
  async pollOnce(refreshOnly = false): Promise<void> {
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
      if (refreshOnly || this.running.has(symbol) || this.paused || this.controller.signal.aborted || this.feeIssue(s)) continue;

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
      if (this.watches.has(symbol) && (!this.currentWatch(symbol) || !this.tracking(symbol))) this.watches.delete(symbol);
      const record = this.currentWatch(symbol);
      if (this.sampling.has(symbol)) continue;
      if (record && !recovering && watching(record.observation) && closeSlot(this.now()) > record.observation.lastClose) {
        const progress = this.progress.get(symbol);
        await this.sample(symbol, record);
        if (this.currentWatch(symbol) !== record || this.progress.get(symbol) !== progress ||
            this.ready.get(symbol)?.state !== s || this.paused || this.controller.signal.aborted ||
            this.running.has(symbol) || this.dataIssue(symbol) || this.feeIssue(s)) continue;
      }
      const confirmed = record?.observation.phase === "CONFIRMED" && !record.observation.issue &&
        record.observation.lastClose === closeSlot(this.now()) && !recovering ? record.observation : undefined;
      // Look between hourly runs only after a clean HOLD without a pending watch.
      // Use the same one-review allowance as watch confirmation. Never replay a slot.
      const progress = this.progress.get(symbol), discovery = progress?.discovery;
      const slot = closeSlot(this.now()), h1Close = Date.parse(h1) + 3_600_000;
      let breakout: number | undefined;
      if (!recovering && !record && discovery && slot > discovery.lastSlot &&
          slot > h1Close && slot < h1Close + 3_600_000 && progress?.analyzedH1Close &&
          Date.parse(progress.analyzedH1Close) === h1Close && this.now() - slot < 90_000 &&
          discovery.permissions === this.deps.permissionVersion?.() && discovery.pauseVersion === this.pauseVersion &&
          this.tracking(symbol) && this.deps.budget.check().allowed && !this.slotsFull() &&
          (!this.deps.autoEnabled || this.deps.autoEnabled())) {
        discovery.lastSlot = slot;
        this.sampling.add(symbol);
        const timeout = AbortSignal.timeout(2000);
        try {
          const bars = await this.analysisReader.callTool('mt5_get_closed_candles', {symbol,timeframe:'M15',count:10},
            AbortSignal.any([this.controller.signal, timeout]));
          if (!timeout.aborted && rangeBreak(symbol,bars,this.now())) breakout = slot;
        } catch { /* A failed optional read is never an analysis trigger. */ }
        finally { this.sampling.delete(symbol); }
        if (this.progress.get(symbol) !== progress || this.ready.get(symbol)?.state !== s ||
            this.running.has(symbol) || this.paused || this.controller.signal.aborted || this.dataIssue(symbol) ||
            this.feeIssue(s) || !this.tracking(symbol) || discovery.pauseVersion !== this.pauseVersion ||
            discovery.permissions !== this.deps.permissionVersion?.() || closeSlot(this.now()) !== slot ||
            this.now() - slot >= 90_000) continue;
      }
      // An exceptional M15 review is an off-cycle API spend that can open a
      // mid-hour order, so it only triggers while auto entry is on. Flat
      // exposure is enforced by tracking(); fresh data by the poll/sample
      // checks above. The regular H1 cycle below is unaffected.
      const reviewAllowed = !this.deps.autoEnabled || this.deps.autoEnabled();
      const reviewClose = reviewAllowed ? (confirmed?.lastClose ?? breakout) : undefined;
      if (confirmed && !reviewAllowed) confirmed.issue = "LIMIT";
      if (!recovering && reviewClose === undefined && h1 === start && !fingerprint) continue;

      const budget = this.deps.budget.check();
      if (!budget.allowed) {
        if (confirmed && reviewClose !== undefined) confirmed.issue = "BUDGET";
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

      if (this.slotsFull()) {
        if (confirmed && reviewClose !== undefined) confirmed.issue = "BUDGET";
        continue;
      }
      const decision = this.gate(symbol).shouldAnalyze({
        closedH1CandleTime: h1,
        ...(fingerprint ? { setupFingerprint: fingerprint } : {}),
        ...(reviewClose !== undefined ? { confirmedM15Close: reviewClose } : {}),
        nowMs: this.now(),
      }, recovering);
      if (!decision.analyze) {
        if (confirmed && reviewClose !== undefined) confirmed.issue = "LIMIT";
        if (
          decision.reason !== "no-new-information" &&
          this.lastGateSkip.get(symbol) !== `${h1}:${decision.reason}`
        ) {
          this.lastGateSkip.set(symbol, `${h1}:${decision.reason}`);
          this.deps.emit({ type: "gate-skip", at, symbol, reason: decision.reason });
        }
        continue;
      }
      if (confirmed) confirmed.phase = "REVIEWED";
      const discoverySlot = decision.reason === "m15-review" ? breakout : undefined;
      const trigger = discoverySlot !== undefined
        ? `fresh M15 range break ${new Date(discoverySlot).toISOString()} (review only, not an entry signal)`
        : decision.reason === "m15-review"
        ? `fresh review after M15 confirmation ${new Date(confirmed!.lastClose).toISOString()}`
        : decision.reason === "new-h1-candle" && h1 !== start
          ? `new closed H1 candle ${h1}`
          : fingerprint
            ? `price broke the last closed H1 range (${fingerprint})`
            : `analysis on start (H1 ${h1})`;
      this.launch(symbol, recovering ? `fresh analysis after data recovery (H1 ${h1})` : trigger, s, recovering, discoverySlot);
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
      const observation = this.currentWatch(symbol)?.observation;
      return {
        symbol,
        ...(observation ? {opportunity: structuredClone(observation)} : {}),
        m15Checks: this.m15Checks.get(symbol)?.map(check => ({...check})) ?? [],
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
        ...(p?.holdStage ? { holdStage: p.holdStage } : {}),
        ...(p?.evidence ? { holdEvidence: { ...p.evidence, opinions: { ...p.evidence.opinions } } } : {}),
        holdHistory: this.holdHistory.get(symbol)?.map(record => ({ ...record })) ?? [],
        ...(p?.shadow ? { frameShadow: { ...p.shadow, frames: { ...p.shadow.frames }, gaps: { ...p.shadow.gaps },
          gapHints: { ...p.shadow.gapHints }, counts: { ...this.frameCounts.get(symbol) } } } : {}),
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

  private launch(symbol: string, trigger: string, state: ReadyPoll, recovering = false, discoverySlot?: number): void {
    this.recovery.delete(symbol); // a manual run also supersedes any queued recovery
    const progress: AnalysisProgress = { completedAgents: [], ...(recovering ? {recovery: "running" as const} : {}) };
    this.progress.set(symbol, progress);
    this.pendingUsage++;
    const run = this.analyze(symbol, trigger, state, progress, recovering, discoverySlot)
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
    discoverySlot?: number,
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
    let result: AnalysisResult | undefined;
    let initial: MarketContext | null = null;
    let promptText: string | undefined;
    let priorWatch: Observation | undefined;
    // Write-only replay snapshot. Fail-open: never changes a signal, retries a
    // submission or masks a Desk failure.
    // Conditional-force measurement only: an eligible cycle (fresh data, no
    // blocking gaps, verified FLAT when exposure is reported, auto entry on
    // when that gate is wired) whose Trader proposed a READY direction.
    // Never gates execution; safety vetoes below remain authoritative.
    const forcedDirectional = () => {
      const plan = result?.traderReport && readDecision(result.traderReport, symbol, 'TRADER_PROPOSAL');
      if (!plan || plan.decision === 'HOLD' || plan.status !== 'READY_TO_EXECUTE') return false;
      if (!state.tick_fresh || !state.h1_valid || state.h1_stale) return false;
      if (initial && (blockingGaps(initial).H4 || blockingGaps(initial).H1 || blockingGaps(initial).M15)) return false;
      if ((result?.exposure !== undefined && result.exposure !== 'FLAT') ||
          (result?.exposureAfter !== undefined && result.exposureAfter !== 'FLAT')) return false;
      if (this.deps.autoEnabled && !this.deps.autoEnabled()) return false;
      return true;
    };
    const snapshot = (final: Decision | null, stage?: HoldStage, signal?: DeskSignal, dataReason?: string, failureCode?: string) => {
      if (!this.deps.snapshots) return;
      try {
        const record = buildCycleSnapshot({
          cycleId: cycle_id, symbol, trigger, final, stage, dataReason, failureCode,
          recordedAt: signal?.at ?? this.iso(),
          ...(progress.startedAt ? { startedAt: progress.startedAt } : {}),
          duplicate: progress.result?.duplicate === true,
          forcedDirectional: forcedDirectional(),
          model: this.deps.modelLabel?.(),
          promptVersions: {
            holdDiagnostics: catalog.holdDiagnosticsVersion,
            entryDiagnostics: catalog.entryDiagnosticsVersion,
          },
          promptText,
          poll: state,
          context: initial ?? null,
          watch: priorWatch ?? null,
          result,
          signal,
          evidence: progress.evidence ?? null,
        });
        this.deps.snapshots.append(this.deps.portfolio ? {...record,position_scope:'symbol',position_by_symbol:{
          [symbol]:{before:result?.exposure ?? 'UNKNOWN',after:result?.exposureAfter ?? 'UNKNOWN'}}} : record);
      } catch { /* Telemetry must not change a signal or mask a Desk failure. */ }
    };
    const record = (final: Decision | null, stage?: HoldStage, signal?: DeskSignal, dataReason?: string, failureCode?: string) => {
      snapshot(final, stage, signal, dataReason, failureCode);
      if (!this.deps.diagnostics) return;
      try {
        const evidence = progress.evidence;
        const plan = result?.traderReport && readDecision(result.traderReport, symbol, 'TRADER_PROPOSAL');
        const main = signal?.ai ?? (result?.status === 'completed' ? parseFinalDecision(result.answer, symbol) : null);
        this.deps.diagnostics.append(makeDiagnosticRecord({
          ...(this.deps.portfolio ? {positionScope: 'symbol' as const, exposure:result?.exposure ?? 'UNKNOWN',
            exposureAfter:result?.exposureAfter ?? 'UNKNOWN'} : {}),
          cycleId: cycle_id, symbol, state, final, trigger, at: signal?.at ?? this.iso(),
          forcedDirectional: forcedDirectional(),
          ...(progress.startedAt ? {startedAt:progress.startedAt} : {}),
          ...(stage ? {stage} : {}), ...(dataReason ? {dataReason} : {}), ...(failureCode ? {failureCode} : {}),
          ...(result?.agentDiagnostics ? {agents:result.agentDiagnostics} : {}),
          ...(plan ? {trader:plan.decision,
            ...(plan.decision !== 'HOLD' ? {traderStatus:plan.status, traderConditions:plan.conditions.length} : {})} : {}),
          ...(main ? {mainDecision:main.decision} : {}),
          ...(signal ? {signal, teamComplete:completeTeam, duplicate:progress.result?.duplicate === true} : {}),
          ...(evidence ? {reason:evidence.reason, wait:evidence.wait, marketReason:evidence.marketReason ?? null,
            limitReason:evidence.limitReason ?? null, reasonExcerpt:evidence.reasonExcerpt} : {}),
          ...(main?.decision === 'HOLD' && plan && plan.decision !== 'HOLD' && plan.status === 'READY_TO_EXECUTE' && result?.challenger ? {
            riskReview: {proposalId: plan.proposal_id, report: result.challenger.report},
            challengerApproved: challengerApproves(result.challenger.report,plan.proposal_id) } : {}),
          ...(main && main.decision !== 'HOLD' && result?.challenger ? {
            challengerApproved:challengerApproves(result.challenger.report,main.proposal_id)} : {}),
        }));
      } catch { /* Telemetry must not change a signal, retry a submission or mask a Desk failure. */ }
    };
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
      progress.holdStage = "DATA";
      progress.result = { at, final: "HOLD", displayStatus: "DATA_HOLD", duplicate: false, dataReason: reason };
      record('HOLD', 'DATA', undefined, reason);
      this.dataHold(symbol, [reason], at, "context");
    };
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
        progress.holdStage = "INTERRUPTED";
        progress.result = { at, final: "HOLD", displayStatus: "BLOCKED", duplicate: false };
        record('HOLD', 'INTERRUPTED');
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
      const tracking = this.tracking(symbol);
      const prior = tracking ? this.currentWatch(symbol)?.observation : undefined;
      priorWatch = prior;
      if (discoverySlot !== undefined && (!tracking || prior && watching(prior) ||
          closeSlot(this.now()) !== discoverySlot || this.now() - discoverySlot >= 90_000 ||
          Date.parse(initial.regime.M15.as_of_utc) !== discoverySlot || blockingGaps(initial).M15 ||
          !this.deps.budget.check().allowed || this.feeIssue(this.ready.get(symbol)?.state))) {
        return held("Không xác minh được nến M15 mới hoặc trạng thái Desk.");
      }
      if (trigger.startsWith("fresh review after M15") && (!prior || prior.phase !== "REVIEWED" ||
          prior.lastClose !== closeSlot(this.now()) || Date.parse(initial.regime.M15.as_of_utc) !== prior.lastClose ||
          blockingGaps(initial).M15 || !this.deps.budget.check().allowed || this.feeIssue(this.ready.get(symbol)?.state))) {
        return held("Không xác minh được điều kiện đánh giá M15 trong lượt mới.");
      }
      const at = this.iso();
      progress.startedAt = at;
      this.deps.emit({ type: "analysis-started", at, symbol, trigger, cycle_id });
      promptText = deskPrompt(symbol, trigger, state, at) + (this.deps.limitOrders ? `\n${limitInstructions}\n${entryComparison}` : "") +
        (tracking && this.deps.limitOrders ? `\n${catalog.entryAnalysisV34}` : "") +
        (tracking ? `\n${instructions(prior)}` : "");
      result = await this.deps.analyze(
        promptText,
        signalForTurn,
        update,
        session.tools,
        prior ? priorEvidence(prior) : undefined,
      );
    } catch (error) {
      this.deps.budget.record({ inputTokens: 0, outputTokens: 0 });
      if (turn.signal.aborted) return held();
      progress.failed = true;
      const message = error instanceof Error ? error.message : String(error);
      record(null, 'INTERNAL_ERROR', undefined, undefined, 'ANALYSIS_FAILED');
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
      const code = result.modelDenied ? 'MODEL_DENIED' : result.failureCode;
      const label = code && failureLabels.get(code);
      progress.failureReason = label ? `${label} (${code}). Chưa có tín hiệu.`
        : "Lượt AI không hoàn thành. Chưa có tín hiệu.";
      record(null, 'INTERNAL_ERROR', undefined, undefined, label ? code : 'ANALYSIS_FAILED');
      this.deps.emit({ type: "error", at: this.iso(), message: `${symbol}: ${progress.failureReason}`,
        ...(label ? { failureCode: code } : {}) });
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
    const main = parseFinalDecision(result.answer, symbol);
    const traderPlan = result.traderReport ? readDecision(result.traderReport, symbol, "TRADER_PROPOSAL") : null;
    // Bind checks to Trader even if Main omits the direction. Matching is not permission.
    const heldPlan = main?.decision === 'HOLD' && traderPlan && traderPlan.decision !== 'HOLD' &&
      traderPlan.status === 'READY_TO_EXECUTE' ? traderPlan : null;
    const heldReview = heldPlan && result.challenger
      ? {proposalId: heldPlan.proposal_id, report: result.challenger.report} : undefined;
    const veto = explicitVeto(heldReview);
    const boundChecks = heldPlan ? session.diagnostics(heldPlan, result.challenger) : [];
    // No prose or conflicting safety reasons. Only an independently approved MARKET
    // may continue to diagnostic final sizing when the unused LIMIT is out of range.
    const routeOnly = heldPlan?.order_type === 'MARKET' && heldReview &&
      challengerApproves(heldReview.report, heldReview.proposalId) &&
      boundChecks.some(c => c.matches && c.status === 'APPROVED') &&
      ['', 'LIMIT_REASON: OUTSIDE_BOUNDS'].includes(result.answer.trim().split(/\r?\n/).slice(0, -1).join('\n').trim());
    // An existing same-run attempt remains attributable on a risk-only HOLD.
    // A veto cannot initiate a missing read or satisfy session.issue().
    const checkOnly = heldPlan && main?.decision === 'HOLD' && !main.status &&
      (!veto || boundChecks.some(c => c.matches)) &&
      (riskOnlyHold(result.answer) || routeOnly) && result.exposure === 'FLAT' && result.exposureAfter === 'FLAT'
      ? heldPlan : null;
    const ai = checkOnly ?? main;
    // Progress is a count, not proof: reject extra, repeated or substituted roles too.
    const roster = this.deps.requiredAgents;
    const completeTeam = roster.length === 8 && new Set(roster).size === 8 &&
      result.agents.length === 8 && roster.every(name => result.agents.includes(name));
    let issue = session.issue(ai, result.challenger);
    const feeIssue = this.feeIssue(state) ?? this.feeIssue(this.ready.get(symbol)?.state);
    let prechecks = session.diagnostics(ai, result.challenger);
    if (checkOnly && completeTeam && result.challenger && !prechecks.length && !feeIssue &&
        !session.issue(null) && !this.paused && permissions === this.deps.permissionVersion?.() &&
        !signalForTurn.aborted && checkOnly.order_type && (checkOnly.order_type === 'MARKET' || this.deps.limitOrders) &&
        (checkOnly.decision === 'BUY' ? checkOnly.stop_loss < checkOnly.entry : checkOnly.stop_loss > checkOnly.entry)) {
      // One missing read only. Never backfill the Challenger's run id or use this
      // after-the-fact calculation to satisfy the approval contract.
      try {
        await session.tools.callTool('mt5_calculate_position_size', {
          symbol, side: checkOnly.decision.toLowerCase(), entry_price: checkOnly.entry, stop_loss_price: checkOnly.stop_loss,
        }, signalForTurn, undefined, checkOnly.proposal_id);
      } catch { /* session records UNAVAILABLE and fails closed */ }
      prechecks = session.diagnostics(ai, result.challenger);
      issue = session.issue(ai, result.challenger) ?? 'BLOCKED';
    }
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
    let stage: HoldStage | undefined;
    if (!completeTeam && issue !== "DATA_HOLD") {
      stage = "TEAM";
      issue = "BLOCKED";
      issueReason = "Cần đúng 8 chuyên gia, mỗi vai trò chỉ báo cáo một lần.";
    } else if (ai && ai.decision !== "HOLD" && ai.status === "READY_TO_EXECUTE" && issue !== "DATA_HOLD") {
      if ((result.exposure !== undefined || result.exposureAfter !== undefined) &&
          (result.exposure !== "FLAT" || result.exposureAfter !== "FLAT")) {
        stage = "EXPOSURE";
        issue = "BLOCKED";
        issueReason = "Chưa xác nhận không có vị thế ở cả đầu và cuối lượt phân tích.";
      } else if ((this.deps.limitOrders && !ai.order_type) || (!this.deps.limitOrders && ai.order_type === "LIMIT")) {
        issue = "BLOCKED";
        stage = "ORDER_TYPE";
        issueReason = "Thiếu loại lệnh hoặc Desk chưa cho phép LIMIT.";
      } else if (!matchesTrader(ai, result.traderReport)) {
        issue = "BLOCKED";
        stage = "TRADER";
        issueReason = "Đề xuất không khớp báo cáo Trader.";
      } else if (issue) {
        issueReason ??= "Thiếu phê duyệt sizing hợp lệ của Risk Challenger cho đúng đề xuất.";
      } else {
        // Agreement alone is insufficient if the proposed prices contradict the direction.
        const sign = ai.decision === "BUY" ? 1 : -1;
        if (sign * (ai.entry - ai.stop_loss) <= 0 || ai.take_profit.some(tp => sign * (tp - ai.entry) <= 0)) {
          issue = "BLOCKED";
          stage = "LEVELS";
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
            stage = "M15";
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
        stage = "INTERRUPTED";
        issueReason = "Quyền giao dịch đã thay đổi hoặc Desk đã dừng. Cần phân tích lại.";
      } else if (this.dataIssue(symbol)) {
        issue = "DATA_HOLD";
        issueReason = "Kiểm tra H1 và tick không còn hợp lệ khi xác nhận giá cuối.";
      } else if (this.feeIssue(this.ready.get(symbol)?.state)) {
        issue = "BLOCKED";
        stage = "FEE";
        issueReason = "Không xác nhận được phí giao dịch khi kiểm tra giá cuối.";
      } else if (!quote && !issue) {
        issue = "DATA_HOLD";
        issueReason = failure;
      }
    }
    const signal = await this.finalize(cycle_id, symbol, trigger, result, ai, issue, feeIssue, issueReason);
    if (checkOnly) {
      // The candidate may advance to sizing, never to execution in place of Main.
      signal.ai = main;
      signal.final = 'HOLD';
      signal.volume = null;
      signal.proposal_id = `hold_${cycle_id}`;
      if (!issue && !feeIssue && signal.finalCheck?.status === 'APPROVED') {
        signal.displayStatus = 'BLOCKED';
        signal.reasons.push('Sizing đạt nhưng thiếu quyết định đồng hướng của Main.');
        stage = 'AI_HOLD';
      }
    }
    // Descriptive only. Never infer LIMIT from side or price. A nonmatching trial can
    // still be identified by the original Trader's exact proposal, even after Main holds.
    // Keep matches scoped to the evaluated decision. Report Trader bindings separately.
    signal.prechecks = prechecks.map((attempt, index) => {
      const c = heldPlan ? {...attempt, matchesTrader: boundChecks[index]?.matches === true} : attempt;
      const tags = (result.entryTrials ?? []).filter(t => c.proposal && t.proposal === c.proposal &&
        t.side === c.side && t.entry === c.entry && t.stop === c.stop).map(t => t.type);
      if (traderPlan && traderPlan.decision !== "HOLD" && traderPlan.proposal_id === c.proposal &&
          traderPlan.decision.toLowerCase() === c.side && traderPlan.entry === c.entry &&
          traderPlan.stop_loss === c.stop && traderPlan.order_type) tags.push(traderPlan.order_type);
      const orderType = tags[0];
      return (orderType === "LIMIT" || orderType === "MARKET") && tags.every(t => t === orderType)
        ? {...c, orderType} : c;
    });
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
      stage = "INTERRUPTED";
      signal.reasons.push("Permissions changed or desk stopped during analysis; a fresh run is required");
    }
    // Attach diagnostics only after all vetoes. They cannot change approval, sizing or deduplication.
    if (signal.final !== "HOLD" && ai && ai.decision !== "HOLD") {
      signal.quality = signalQuality(initial, finalSnapshot, ai, signal.riskEngine, now);
    }
    if (signal.final === "HOLD") {
      if (signal.displayStatus === "DATA_HOLD") stage = "DATA";
      else if (!stage) {
        if (feeIssue) stage = "FEE";
        else if (!ai) stage = "FORMAT";
        else if (issue) {
          if (prechecks.some(c => c.matches && c.status === "REJECTED")) stage = "PRECHECK_REJECTED";
          else if (ai.decision !== "HOLD" && ai.status === "READY_TO_EXECUTE" &&
            (!result.challenger || !challengerApproves(result.challenger.report, ai.proposal_id))) stage = "CHALLENGER";
          else stage = "PREFLIGHT";
        } else if (signal.finalCheck?.status === "REJECTED") stage = "SIZING";
        else if (signal.finalCheck?.status !== "NOT_CHECKED") stage = "SIZING_UNAVAILABLE";
        else if (signal.displayStatus === "CONDITIONAL" || signal.displayStatus === "WATCHLIST") stage = signal.displayStatus;
        else stage = "AI_HOLD";
      }
      if (heldPlan && (stage === 'AI_HOLD' || stage === 'WATCHLIST')) {
        if (boundChecks.some(c => c.matches && c.status === 'REJECTED')) stage = 'PRECHECK_REJECTED';
        else if (veto) stage = 'CHALLENGER';
      }
      progress.holdStage = stage;
      if (completeTeam && stage !== "DATA" && stage !== "INTERRUPTED") {
        progress.evidence = holdEvidence(result, signal, this.deps.limitOrders === true);
      }
    }

    // A watch is never a signal. Reconcile before deduplication: two identical HOLDs
    // can still carry different levels. Do not inherit evidence across a permission change.
    if (this.tracking(symbol)) {
      const eligible = (stage === "AI_HOLD" || stage === "WATCHLIST") && ai?.decision === "HOLD" &&
        completeTeam && !issue && !feeIssue && !interrupted() && pauseVersion === this.pauseVersion &&
        result.exposure === "FLAT" && result.exposureAfter === "FLAT" && !blockingGaps(initial).M15 &&
        !this.dataIssue(symbol) && !this.feeIssue(this.ready.get(symbol)?.state);
      if (eligible) {
        const observation = reconcile(this.currentWatch(symbol)?.observation, result.answer, symbol, now);
        // An expired or reviewed plan must not prevent discovery forever. Retire it only
        // after a fresh hourly HOLD with no replacement, never during an active wait.
        const noPlan = !/M15_WATCH|WATCH_CHANGE/i.test(result.answer);
        const retired = observation && !watching(observation) && observation.phase !== 'CONFIRMED' &&
          noPlan && trigger.startsWith('new closed H1 candle');
        if (retired) this.watches.delete(symbol);
        else if (observation) this.watches.set(symbol, {observation, permissions, retryAt:0});
        if (this.deps.limitOrders && stage === 'AI_HOLD' && discoverySlot === undefined &&
            (!observation || retired) && noPlan && !prechecks.length &&
            !blockingGaps(initial).H1 && !blockingGaps(initial).H4) {
          progress.discovery = {lastSlot:closeSlot(now), permissions, pauseVersion};
        }
      } else this.watches.delete(symbol);
    }
    if (signal.displayStatus !== "DATA_HOLD" && completeTeam && ai && stage !== "INTERRUPTED") {
      const observation = observeFrames(initial, signal, result.gapSamples);
      progress.shadow = observation;
      const counts = this.frameCounts.get(symbol) ?? {};
      const increment = (key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
      increment("total");
      increment(observation.pattern);
      if (observation.counterTrend) increment("counterTrend");
      this.frameCounts.set(symbol, counts);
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
    let holdTrace: HoldTrace | undefined;
    if (stage && signal.final === "HOLD") {
      const history = this.holdHistory.get(symbol) ?? [];
      const e = progress.evidence;
      holdTrace = { h1: initial.regime.H1.as_of_utc, stage, reason: e?.reason ?? null, wait: e?.wait ?? null };
      history.unshift({ ...holdTrace, at: signal.at, duplicate, ...(e?.exposure ? { exposure: e.exposure } : {}) });
      this.holdHistory.set(symbol, history.slice(0, 10));
    }
    if (duplicate) {
      record(signal.final, stage, signal, issueReason);
      this.deps.emit({ type: "duplicate-suppressed", at: this.iso(), symbol, final: signal.final, ...(holdTrace ? {holdTrace} : {}) });
      return;
    }
    this.lastSignals.set(symbol, { key, at: this.now() });
    const event: DeskEvent = { type: "signal", at: this.iso(), signal, ...(holdTrace ? {holdTrace} : {}) };
    this.signalLog.push(event);
    if (this.signalLog.length > 200) this.signalLog.shift();
    // The existing entry adapter attaches its outcome before emit resolves. Never call it again.
    try { await this.deps.emit(event); }
    finally { record(signal.final, stage, signal, issueReason); }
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
          // Calculation only, never an order: one fresh read can clear a small
          // bridge-clock lead beyond the skew envelope. Anything else fails closed.
          const lead = sizingClockLeadMs(riskEngine, request, this.now());
          if (lead) {
            await delay(Math.min(lead + 5, 1005), undefined, { signal: this.controller.signal });
            riskEngine = await this.deps.mt5.callTool("mt5_calculate_position_size", request, this.controller.signal);
          }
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
            finalCheck = sizingObservation(r, false, sizingProblem(r, request, this.now()));
            const distanceReason = entryDistanceReason(r);
            if (distanceReason) reasons.push(distanceReason);
            const otherReasons = r.reasons?.filter(
              (reason) => !distanceReason || !/^entry .+ points from executable price /.test(reason),
            );
            if (otherReasons?.length) reasons.push(...otherReasons.map((reason) => `Risk Engine: ${reason}`));
            else if (!distanceReason) reasons.push(...finalCheck.reasons);
            final = "HOLD";
          }
        } catch {
          finalCheck = {status:"UNAVAILABLE", reasons:["Không nhận được kết quả tính khối lượng hợp lệ từ Risk Engine (SIZING_UNAVAILABLE)"]};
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
