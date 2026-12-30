import { appendFileSync, existsSync, renameSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

/**
 * Write-only cycle snapshot recorder for offline replay.
 *
 * One JSONL record per completed analysis cycle: market context inputs, prompt
 * identity, agent outputs, Trader proposal, sizing checks and the final
 * decision. Nothing in the trading path reads these records back. Recording is
 * fail-open: a write error is counted and reported through onError, never
 * thrown into a cycle. Secrets and account identifiers are scrubbed before
 * anything reaches disk. Rotation keeps at most two files (current + ".1").
 */

const SECRET_KEY = /(api[_-]?key|secret|password|passwd|authorization|bearer|credential|account(_|-)?(id|number|login)|login|balance|equity)/i;
const MAX_STRING = 20_000;
const MAX_ARRAY = 500;
const MAX_DEPTH = 8;

export function scrubSnapshot(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[truncated]` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[depth-limit]";
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map(item => scrubSnapshot(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined) continue;
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : scrubSnapshot(item, depth + 1);
  }
  return out;
}

export type TriggerSource =
  | "M15_CONFIRMED" | "M15_RANGE_BREAK" | "H1_CLOSE" | "SETUP_CHANGED"
  | "DATA_RECOVERY" | "MANUAL" | "START" | "OTHER";

export function classifyTrigger(trigger: string): TriggerSource {
  if (trigger.startsWith("fresh review after M15 confirmation")) return "M15_CONFIRMED";
  if (trigger.startsWith("fresh M15 range break")) return "M15_RANGE_BREAK";
  if (trigger.startsWith("new closed H1 candle")) return "H1_CLOSE";
  if (trigger.startsWith("price broke the last closed H1 range")) return "SETUP_CHANGED";
  if (trigger.startsWith("fresh analysis after data recovery")) return "DATA_RECOVERY";
  if (trigger.startsWith("manual") || trigger.startsWith("phân tích ngay theo yêu cầu (H1 ")) return "MANUAL";
  if (trigger.startsWith("analysis on start")) return "START";
  return "OTHER";
}

export type CycleSnapshotInput = {
  cycleId: string;
  symbol: string;
  trigger: string;
  startedAt?: string;
  recordedAt: string;
  final: string | null;
  stage?: string | undefined;
  duplicate?: boolean;
  model?: string | undefined;
  promptVersions?: Record<string, number | string>;
  promptText?: string | undefined;
  poll?: unknown;
  context?: unknown;
  watch?: unknown;
  result?: {
    answer?: string | undefined;
    traderReport?: string | undefined;
    opinions?: Record<string, string> | undefined;
    challenger?: { run: string; report: string } | undefined;
    agents?: string[];
    agentDiagnostics?: unknown;
    usage?: unknown;
    exposure?: string | undefined;
    exposureAfter?: string | undefined;
    status?: string | undefined;
  } | undefined;
  signal?: {
    proposal_id?: string;
    displayStatus?: string;
    reasons?: string[];
    ai?: unknown;
    volume?: number | null;
    prechecks?: unknown;
    finalCheck?: unknown;
    entryCheck?: unknown;
    quality?: unknown;
    execution?: string;
    /** Raw sizing response; only the decision fields are kept. */
    riskEngine?: unknown;
  } | undefined;
  evidence?: unknown;
  forcedDirectional?: boolean;
  dataReason?: string | undefined;
  failureCode?: string | undefined;
};

function sizingSummary(raw: unknown) {
  if (!raw || typeof raw !== "object") return raw ?? null;
  const r = raw as Record<string, unknown>;
  return {
    approved: r.approved ?? null,
    decision: r.decision ?? null,
    volume: r.volume ?? null,
    reasons: Array.isArray(r.reasons) ? r.reasons : [],
  };
}

export function buildCycleSnapshot(input: CycleSnapshotInput) {
  const { signal, result } = input;
  const body = {
    schema_version: 1,
    kind: "cycle-snapshot",
    cycle_id: input.cycleId,
    symbol: input.symbol,
    trigger: input.trigger,
    trigger_source: classifyTrigger(input.trigger),
    forced_directional: input.forcedDirectional === true,
    analysis_started_at: input.startedAt ?? null,
    recorded_at: input.recordedAt,
    final_decision: input.final,
    hold_stage: input.stage ?? null,
    duplicate: input.duplicate === true,
    data_reason: input.dataReason ?? null,
    failure_code: input.failureCode ?? null,
    model: input.model ?? null,
    prompt_versions: input.promptVersions ?? null,
    prompt_sha256: input.promptText
      ? createHash("sha256").update(input.promptText).digest("hex") : null,
    prompt_text: input.promptText ?? null,
    poll: input.poll ?? null,
    context: input.context ?? null,
    watch: input.watch ?? null,
    agents: result ? {
      consulted: result.agents ?? [],
      status: result.status ?? null,
      exposure: result.exposure ?? null,
      exposure_after: result.exposureAfter ?? null,
      opinions: result.opinions ?? null,
      trader_report: result.traderReport ?? null,
      challenger: result.challenger ?? null,
      diagnostics: result.agentDiagnostics ?? null,
      answer: result.answer ?? null,
      usage: result.usage ?? null,
    } : null,
    proposal: signal?.ai ?? null,
    signal: signal ? {
      proposal_id: signal.proposal_id ?? null,
      display_status: signal.displayStatus ?? null,
      reasons: signal.reasons ?? [],
      volume: signal.volume ?? null,
      prechecks: signal.prechecks ?? null,
      final_check: signal.finalCheck ?? null,
      entry_check: signal.entryCheck ?? null,
      quality: signal.quality ?? null,
      execution: signal.execution ?? null,
      risk_engine: sizingSummary(signal.riskEngine),
    } : null,
    evidence: input.evidence ?? null,
  };
  return scrubSnapshot(body) as typeof body;
}

export type SnapshotRecorderOptions = {
  /** Rotate when the current file would exceed this size. Default 64 MiB. */
  maxBytes?: number;
  onError?: (message: string) => void;
};

export class SnapshotRecorder {
  private bytes: number | undefined;
  writeErrors = 0;
  written = 0;

  constructor(
    private readonly filePath: string,
    private readonly options: SnapshotRecorderOptions = {},
  ) {}

  private get maxBytes() {
    return this.options.maxBytes ?? 64 * 1024 * 1024;
  }

  /** Append one record. Never throws into the caller. */
  append(record: unknown): boolean {
    try {
      const line = `${JSON.stringify(record)}\n`;
      if (this.bytes === undefined) {
        this.bytes = existsSync(this.filePath) ? statSync(this.filePath).size : 0;
      }
      if (this.bytes > 0 && this.bytes + line.length > this.maxBytes) {
        // Keep exactly one previous generation; retention is capped at
        // roughly 2 x maxBytes on disk.
        renameSync(this.filePath, `${this.filePath}.1`);
        this.bytes = 0;
      }
      appendFileSync(this.filePath, line, { mode: 0o600 });
      this.bytes += line.length;
      this.written++;
      return true;
    } catch (error) {
      this.writeErrors++;
      try {
        this.options.onError?.(
          `Snapshot recorder write failed (${this.writeErrors}): ${error instanceof Error ? error.message : String(error)}`,
        );
      } catch { /* Reporting must not break a cycle either. */ }
      return false;
    }
  }
}
