import type { EventEnvelope } from "../contracts/index.js";
import { FOREX_AGENT_NAMES } from "./catalog.js";

const trader = "fx-trader-agent";
const risk = "fx-risk-challenger";
const debate = ["fx-bull-researcher", "fx-bear-researcher"];
const analysts = FOREX_AGENT_NAMES.filter(name => ![trader, risk, ...debate].includes(name));

/** A turn-local record. A late completion cannot repair an early start or overwrite a veto. */
export class DeskReview {
  private readonly runs = new Map<string, string>();
  private readonly started = new Set<string>();
  private readonly completed = new Set<string>();
  private invalid = false;
  private readonly opinions = new Map<string, string>();
  private proposal?: string;
  private verdict?: { run: string; report: string };

  observe({ run, event }: Pick<EventEnvelope, "run" | "event">) {
    if (event.type === "agent.started") {
      const name = event.agent;
      if (!run?.trim() || this.runs.has(run) || this.started.has(name) ||
          (name !== "main" && !FOREX_AGENT_NAMES.includes(name))) {
        this.invalid = true;
        return;
      }
      this.runs.set(run, name);
      this.started.add(name);
      const prerequisites = name === risk ? [trader] : name === trader ? debate : debate.includes(name) ? analysts : [];
      if (prerequisites.some(role => !this.completed.has(role))) this.invalid = true;
      return;
    }
    if (event.type !== "agent.completed" && event.type !== "agent.failed" && event.type !== "agent.capped") return;
    const name = run && this.runs.get(run);
    if (name === "main") return; // the engine's outcome governs the coordinator
    if (!run || !name || this.completed.has(name) || event.type !== "agent.completed" || !event.report.trim()) {
      this.invalid = true;
      if (name) this.completed.delete(name);
      return;
    }
    this.completed.add(name);
    // Only explicit, unambiguous labels. The researcher's role isn't a vote.
    if (name !== trader && name !== risk) {
      const labels = event.report.split(/\r?\n/).filter(line => /^\s*(stance|bias|view|decision|quan điểm)\s*:/i.test(line));
      const tag = labels.length === 1 && /:\s*(BUY|SELL|HOLD|NEUTRAL|BULLISH|BEARISH)\s*$/i.exec(labels[0]!)?.[1];
      if (tag) this.opinions.set(name, tag.toUpperCase());
    }
    if (name === trader) this.proposal = event.report;
    if (name === risk) this.verdict = { run, report: event.report };
  }

  summary() {
    const agents = FOREX_AGENT_NAMES.filter(name => this.completed.has(name));
    const valid = !this.invalid && agents.length === 8 && !!this.proposal && !!this.verdict;
    return { agents, valid, ...(valid ? { traderReport: this.proposal!, challenger: this.verdict! } : {}),
      ...(valid && this.opinions.size ? { opinions: Object.fromEntries(this.opinions) } : {}) };
  }
}
