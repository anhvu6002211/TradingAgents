/**
 * Daily AI budget for the Forex desk: full desk runs, tokens and estimated cost per UTC day.
 *
 * When any limit is reached, AI analysis stops for the rest of the UTC day while MT5 polling
 * continues. The guard never switches to another (paid) provider. State is persisted to a JSON
 * file so restarts cannot reset the day's spend.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type AiBudgetLimits = {
  maxRunsPerDay: number;
  maxTokensPerDay: number;
  /** Optional: only enforced when prices are configured. */
  maxCostPerDay?: number;
  /** Price per 1M input/output tokens in the provider's billing currency (ViLao pricing is set by the operator). */
  inputPricePerMTok?: number;
  outputPricePerMTok?: number;
  currency?: string;
};

export type AiUsage = { inputTokens: number; outputTokens: number };

type DayState = { day: string; runs: number; inputTokens: number; outputTokens: number; cost: number | null };

export type BudgetVerdict =
  | { allowed: true; state: DayState }
  | { allowed: false; reason: string; state: DayState };

const num = (value: string | undefined): number | undefined => {
  if (value === undefined || !value.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid non-negative number: ${value}`);
  return parsed;
};

/** Daily count limits are opt-in. An explicit zero still pauses that activity. */
export function dailyCountLimit(value: string | undefined): number {
  if (value?.trim().toLowerCase() === "unlimited") return Infinity;
  return num(value) ?? Infinity;
}

export function budgetLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): AiBudgetLimits {
  const maxCost = num(env.FOREX_AI_MAX_COST_PER_DAY);
  const inPrice = num(env.FOREX_AI_INPUT_PRICE_PER_MTOK);
  const outPrice = num(env.FOREX_AI_OUTPUT_PRICE_PER_MTOK);
  return {
    maxRunsPerDay: dailyCountLimit(env.FOREX_AI_MAX_RUNS_PER_DAY),
    maxTokensPerDay: dailyCountLimit(env.FOREX_AI_MAX_TOKENS_PER_DAY),
    ...(maxCost !== undefined ? { maxCostPerDay: maxCost } : {}),
    ...(inPrice !== undefined ? { inputPricePerMTok: inPrice } : {}),
    ...(outPrice !== undefined ? { outputPricePerMTok: outPrice } : {}),
    currency: env.FOREX_AI_COST_CURRENCY?.trim() || "USD",
  };
}

export class AiBudgetGuard {
  private state: DayState;

  constructor(
    private readonly limits: AiBudgetLimits,
    private readonly statePath?: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.state = this.load();
  }

  private today(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private fresh(): DayState {
    return {
      day: this.today(),
      runs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cost: this.pricesKnown() ? 0 : null,
    };
  }

  private pricesKnown(): boolean {
    return this.limits.inputPricePerMTok !== undefined && this.limits.outputPricePerMTok !== undefined;
  }

  private load(): DayState {
    if (!this.statePath) return this.fresh();
    try {
      const saved = JSON.parse(readFileSync(this.statePath, "utf8")) as DayState;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(saved.day) || saved.day > this.today() ||
          new Date(saved.day).toISOString().slice(0, 10) !== saved.day ||
          ![saved.runs, saved.inputTokens, saved.outputTokens].every(v => Number.isSafeInteger(v) && v >= 0) ||
          !(saved.cost === null || (Number.isFinite(saved.cost) && saved.cost >= 0))) {
        throw new Error("Invalid AI budget state");
      }
      return saved.day === this.today() ? saved : this.fresh();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.fresh();
      throw new Error("Cannot verify AI budget; refusing to reset usage", { cause: error });
    }
  }

  private save(): void {
    if (!this.statePath) return;
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.statePath);
  }

  private rollover(): void {
    if (this.state.day > this.today()) throw new Error("UTC clock moved backwards; AI paused");
    if (this.state.day !== this.today()) {
      this.state = this.fresh();
      this.save();
    }
  }

  /** Whether one more full desk run may start now. */
  check(): BudgetVerdict {
    this.rollover();
    const s = this.state;
    const { maxRunsPerDay, maxTokensPerDay, maxCostPerDay, currency } = this.limits;
    if (s.runs >= maxRunsPerDay)
      return { allowed: false, reason: `daily AI run limit reached (${s.runs}/${maxRunsPerDay})`, state: s };
    const tokens = s.inputTokens + s.outputTokens;
    if (tokens >= maxTokensPerDay)
      return {
        allowed: false,
        reason: `daily AI token budget reached (${tokens}/${maxTokensPerDay})`,
        state: s,
      };
    if (maxCostPerDay !== undefined && (!this.pricesKnown() || s.cost === null))
      return { allowed: false, reason: "AI pricing or historical cost unavailable", state: s };
    if (maxCostPerDay !== undefined && s.cost !== null && s.cost >= maxCostPerDay)
      return {
        allowed: false,
        reason: `daily AI cost budget reached (${s.cost.toFixed(4)}/${maxCostPerDay} ${currency})`,
        state: s,
      };
    return { allowed: true, state: s };
  }

  /** Records a finished (or failed) run's usage. */
  record(usage: AiUsage): DayState {
    this.rollover();
    const s = this.state;
    s.runs += 1;
    s.inputTokens += usage.inputTokens;
    s.outputTokens += usage.outputTokens;
    if (this.pricesKnown()) {
      const cost =
        (usage.inputTokens / 1e6) * (this.limits.inputPricePerMTok ?? 0) +
        (usage.outputTokens / 1e6) * (this.limits.outputPricePerMTok ?? 0);
      s.cost = (s.cost ?? 0) + cost;
    }
    this.save();
    return { ...s };
  }

  snapshot(): DayState & { limits: AiBudgetLimits } {
    this.rollover();
    return { ...this.state, limits: this.limits };
  }
}
