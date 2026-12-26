export type BalancedAnalysisInput = {
  /** ISO-8601 timestamp of the most recently completed H1 candle. */
  closedH1CandleTime: string;
  /** Stable fingerprint of a materially changed setup; empty when no setup is present. */
  setupFingerprint?: string;
  /** Only an independently verified, newly closed M15 may request a fresh review. */
  confirmedM15Close?: number;
  /** Injectable clock for deterministic tests. */
  nowMs?: number;
};

export type BalancedAnalysisDecision =
  | { analyze: true; reason: "new-h1-candle" | "setup-changed" | "data-recovery" | "m15-review"; callsToday: number }
  | {
      analyze: false;
      reason: "no-new-information" | "cooldown" | "daily-call-limit" | "invalid-candle-time";
      callsToday: number;
    };

export type AnalysisGateOptions = {
  cooldownMs?: number;
  maxCallsPerUtcDay?: number;
  /** Prioritize a strictly newer, closed H1 over the rolling setup cooldown. */
  syncToH1?: boolean;
  /**
   * Minimum spacing between exceptional M15 reviews (watch CONFIRMED or range
   * break) for this symbol. Caps off-cycle API spend at one triggered cycle
   * per interval; the regular H1 cycle is unaffected. Default 2 hours.
   */
  m15ReviewMinIntervalMs?: number;
};

export const BALANCED_POLICY_DEFAULTS = {
  pollIntervalMs: 10_000,
  cooldownMs: 60 * 60 * 1000,
  maxCallsPerUtcDay: 6,
  m15ReviewMinIntervalMs: 2 * 60 * 60 * 1000,
} as const;

/**
 * Throttles full multi-agent analysis. The caller may poll MT5 frequently, but must invoke
 * the AI team only when this gate returns analyze=true.
 *
 * This is an in-memory gate: callers that need limits across restarts must persist its state.
 */
export class BalancedAnalysisGate {
  private lastAnalysisAt: number | undefined;
  private lastH1CandleTime: string | undefined;
  private lastSetupFingerprint: string | undefined;
  private lastReviewH1: number | undefined;
  private lastReviewAt: number | undefined;
  private currentUtcDay: string | undefined;
  private callsToday = 0;

  constructor(private readonly options: AnalysisGateOptions = {}) {}

  shouldAnalyze(input: BalancedAnalysisInput, recovery = false): BalancedAnalysisDecision {
    const now = input.nowMs ?? Date.now();
    const candleTime = Date.parse(input.closedH1CandleTime);
    if (!Number.isFinite(now) || !Number.isFinite(candleTime)) {
      return { analyze: false, reason: "invalid-candle-time", callsToday: this.callsToday };
    }

    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.currentUtcDay) {
      this.currentUtcDay = day;
      this.callsToday = 0;
    }

    const setup = input.setupFingerprint?.trim() ?? "";
    const previous = this.lastH1CandleTime === undefined ? undefined : Date.parse(this.lastH1CandleTime);
    // MT5 identifies each closed bar by its OPEN time. Never advance on an
    // unfinished bar, a backwards feed or a different spelling of the same instant.
    if (this.options.syncToH1 && (candleTime + 3_600_000 > now || candleTime % 3_600_000 !== 0 ||
        (previous !== undefined && candleTime < previous))) {
      return { analyze: false, reason: "invalid-candle-time", callsToday: this.callsToday };
    }
    const newCandle = this.options.syncToH1 ? previous === undefined || candleTime > previous
      : input.closedH1CandleTime !== this.lastH1CandleTime;
    const changedSetup = setup.length > 0 && setup !== this.lastSetupFingerprint;
    // One exceptional review per already analysed H1, not a general cooldown reduction.
    // A second cap spaces triggered reviews at least m15ReviewMinIntervalMs apart
    // (default 2h per symbol) so repeated confirmations cannot spam off-cycle calls.
    const close = input.confirmedM15Close;
    const reviewInterval = this.options.m15ReviewMinIntervalMs ??
      BALANCED_POLICY_DEFAULTS.m15ReviewMinIntervalMs;
    const review = !recovery && !newCandle && this.options.syncToH1 === true &&
      close !== undefined && close === Math.floor(now / 900_000) * 900_000 &&
      close > candleTime + 3_600_000 && close < candleTime + 7_200_000 &&
      this.lastReviewH1 !== candleTime && this.lastAnalysisAt !== undefined && close > this.lastAnalysisAt &&
      (this.lastReviewAt === undefined || now - this.lastReviewAt >= reviewInterval);
    if (!recovery && !newCandle && !changedSetup && !review) {
      return { analyze: false, reason: "no-new-information", callsToday: this.callsToday };
    }

    const maxCalls = this.options.maxCallsPerUtcDay ?? BALANCED_POLICY_DEFAULTS.maxCallsPerUtcDay;
    if (this.callsToday >= maxCalls) {
      return { analyze: false, reason: "daily-call-limit", callsToday: this.callsToday };
    }

    // A one-use recovery reservation replaces the normal cooldown, never the daily cap.
    const cooldown = recovery ? BALANCED_POLICY_DEFAULTS.pollIntervalMs
      : this.options.cooldownMs ?? BALANCED_POLICY_DEFAULTS.cooldownMs;
    const freshClose = this.options.syncToH1 && newCandle && !recovery;
    if (!freshClose && !review && this.lastAnalysisAt !== undefined && now - this.lastAnalysisAt < cooldown) {
      return { analyze: false, reason: "cooldown", callsToday: this.callsToday };
    }

    if (review) { this.lastReviewH1 = candleTime; this.lastReviewAt = now; }
    this.lastAnalysisAt = now;
    this.lastH1CandleTime = input.closedH1CandleTime;
    if (setup) this.lastSetupFingerprint = setup;
    this.callsToday += 1;

    return {
      analyze: true,
      reason: recovery ? "data-recovery" : newCandle ? "new-h1-candle" : review ? "m15-review" : "setup-changed",
      callsToday: this.callsToday,
    };
  }
}
