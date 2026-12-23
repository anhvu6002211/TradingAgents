import type { EventEnvelope } from "../contracts/index.js";
import { FOREX_AGENT_NAMES } from "./catalog.js";

const trader = "fx-trader-agent";
const risk = "fx-risk-challenger";
const debate = ["fx-bull-researcher", "fx-bear-researcher"];
const analysts = FOREX_AGENT_NAMES.filter(name => ![trader, risk, ...debate].includes(name));

export type AgentDiagnostic = {
  agent: string;
  status: "completed" | "failed" | "capped" | "missing";
  started_at?: string;
  completed_at?: string;
  duration_ms?: number;
  decision?: "BUY" | "SELL" | "HOLD" | "NEUTRAL" | "BULLISH" | "BEARISH";
  confidence?: number;
};

function confidence(lines: string[]) {
  const labels = lines.filter(line => /^\s*(confidence|độ tin cậy)\s*:/i.test(line));
  const match = labels.length === 1 && /:\s*(\d{1,3}(?:\.\d+)?)\s*(%)?\s*$/.exec(labels[0]!);
  if (!match) return undefined;
  const value = Number(match[1]) / (match[2] ? 100 : 1);
  return value <= 1 ? value : undefined;
}

/** A turn-local record. A late completion cannot repair an early start or overwrite a veto. */
export class DeskReview {
  private readonly runs = new Map<string, string>();
  private readonly started = new Set<string>();
  private readonly completed = new Set<string>();
  private invalid = false;
  private readonly opinions = new Map<string, string>();
  private readonly observations = new Map<string, AgentDiagnostic>();
  private proposal?: string;
  private verdict?: { run: string; report: string };

  observe({ run, event, ts }: Pick<EventEnvelope, "run" | "event"> & { ts?: string }) {
    if (event.type === "agent.started") {
      const name = event.agent;
      if (!run?.trim() || this.runs.has(run) || this.started.has(name) ||
          (name !== "main" && !FOREX_AGENT_NAMES.includes(name))) {
        this.invalid = true;
        return;
      }
      this.runs.set(run, name);
      this.started.add(name);
      this.observations.set(name, { agent: name, status: "missing", ...(ts ? {started_at: ts} : {}) });
      const prerequisites = name === risk ? [trader] : name === trader ? debate : debate.includes(name) ? analysts : [];
      if (prerequisites.some(role => !this.completed.has(role))) this.invalid = true;
      return;
    }
    if (event.type !== "agent.completed" && event.type !== "agent.failed" && event.type !== "agent.capped") return;
    const name = run && this.runs.get(run);
    if (name === "main") return; // the engine's outcome governs the coordinator
    const row = name && this.observations.get(name);
    if (row && ts && !row.completed_at) {
      row.completed_at = ts;
      const elapsed = Date.parse(ts) - Date.parse(row.started_at ?? "");
      if (Number.isFinite(elapsed) && elapsed >= 0) row.duration_ms = elapsed;
    }
    if (!run || !name || this.completed.has(name) || event.type !== "agent.completed" || !event.report.trim()) {
      this.invalid = true;
      if (name) this.completed.delete(name);
      if (row) {
        row.status = event.type === "agent.failed" ? "failed" : event.type === "agent.capped" ? "capped" : "missing";
        delete row.decision;
        delete row.confidence;
      }
      return;
    }
    this.completed.add(name);
    const lines = event.report.split(/\r?\n/);
    if (row && row.status === "missing") {
      row.status = "completed";
      const value = confidence(lines);
      if (value !== undefined) row.confidence = value;
    }
    // Only explicit, unambiguous labels. The researcher's role isn't a vote.
    if (name !== trader && name !== risk) {
      const labels = lines.filter(line => /^\s*(stance|bias|view|decision|quan điểm)\s*:/i.test(line));
      const tag = labels.length === 1 && /:\s*(BUY|SELL|HOLD|NEUTRAL|BULLISH|BEARISH)\s*$/i.exec(labels[0]!)?.[1];
      if (tag) {
        this.opinions.set(name, tag.toUpperCase());
        if (row && row.status === "completed") row.decision = tag.toUpperCase() as NonNullable<AgentDiagnostic["decision"]>;
      }
    }
    if (name === trader) this.proposal = event.report;
    if (name === risk) this.verdict = { run, report: event.report };
  }

  // Keep the approval contract separate from telemetry. Never persist free-form reports.
  diagnostics(): AgentDiagnostic[] {
    return FOREX_AGENT_NAMES.map(agent => ({ ...(this.observations.get(agent) ?? {agent, status: "missing" as const}) }));
  }

  summary() {
    const agents = FOREX_AGENT_NAMES.filter(name => this.completed.has(name));
    const valid = !this.invalid && agents.length === 8 && !!this.proposal && !!this.verdict;
    return { agents, valid, ...(valid ? { traderReport: this.proposal!, challenger: this.verdict! } : {}),
      ...(valid && this.opinions.size ? { opinions: Object.fromEntries(this.opinions) } : {}) };
  }
}
