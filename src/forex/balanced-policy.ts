export type BalancedAnalysisInput = {
  /** ISO-8601 timestamp of the most recently completed H1 candle. */
  closedH1CandleTime: string;
  /** Stable fingerprint of a materially changed setup; empty when no setup is present. */
  setupFingerprint?: string;
  /** Injectable clock for deterministic tests. */
  nowMs?: number;
};

export type BalancedAnalysisDecision =
  | { analyze: true; reason: "new-h1-candle" | "setup-changed" | "data-recovery"; callsToday: number }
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
};

export const BALANCED_POLICY_DEFAULTS = {
  pollIntervalMs: 10_000,
  cooldownMs: 60 * 60 * 1000,
  maxCallsPerUtcDay: 6,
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
    if (!recovery && !newCandle && !changedSetup) {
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
    if (!freshClose && this.lastAnalysisAt !== undefined && now - this.lastAnalysisAt < cooldown) {
      return { analyze: false, reason: "cooldown", callsToday: this.callsToday };
    }

    this.lastAnalysisAt = now;
    this.lastH1CandleTime = input.closedH1CandleTime;
    if (setup) this.lastSetupFingerprint = setup;
    this.callsToday += 1;

    return {
      analyze: true,
      reason: recovery ? "data-recovery" : newCandle ? "new-h1-candle" : "setup-changed",
      callsToday: this.callsToday,
    };
  }
}
