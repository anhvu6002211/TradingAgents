import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import type { AgentDiagnostic } from "./desk-review.js";
import type { Decision, DeskSignal, PollSymbolState } from "./desk-runner.js";
import { classifyTrigger } from "./snapshot-recorder.js";
import { uniqueJson } from "./entry-contract.js";

// Observation only. No raw model answers, bridge objects, account values or provider errors.
export const HOLD_REASON_CODES = [
  "MARKET_NO_SETUP", "AGENT_DISAGREEMENT", "CONSENSUS_REJECTED", "CONFIDENCE_REJECTED",
  "STALE_MARKET_DATA", "INVALID_MARKET_DATA", "SPREAD_REJECTED", "RR_REJECTED", "RISK_REJECTED",
  "EXECUTION_BLOCKED", "INTERNAL_ERROR", "NOT_PROVIDED", "FEE_UNVERIFIED", "RISK_UNVERIFIED",
  "RISK_NOT_CHECKED", "CHALLENGER_REJECTED", "MAIN_HOLD_AFTER_APPROVAL",
  "TEAM_INCOMPLETE", "WAIT_CONFIRMATION", "EXPOSURE", "INTERRUPTED", "INVALID_PROPOSAL", "HIGH_COST",
  "DATA_GAP", "TREND_CONFLICT", "NO_STRUCTURE", "RETEST_REQUIRED", "LOW_NET_RR",
] as const;
export type HoldReasonCode = typeof HOLD_REASON_CODES[number];

type CycleInput = {
  positionScope?: 'symbol'; exposure?: string; exposureAfter?: string;
  cycleId: string; symbol: string; state: Extract<PollSymbolState,{ok:true}>; startedAt?: string;
  at: string; final: Decision | null; stage?: string; dataReason?: string; failureCode?: string;
  agents?: AgentDiagnostic[]; signal?: DeskSignal; mainDecision?: Decision; trader?: Decision;
  duplicate?: boolean; reason?: string | null; marketReason?: string | null; limitReason?: string | null;
  reasonExcerpt?: string; wait?: string | null; teamComplete?: boolean; challengerApproved?: boolean;
  traderStatus?: string; traderConditions?: number;
  // Transient only; neither identifier nor report is copied to the record.
  riskReview?: { proposalId: string; report: string };
  /** Raw trigger text; only its classification is recorded. */
  trigger?: string;
  /** Conditional-force cycle: eligible data/exposure and Trader READY direction. */
  forcedDirectional?: boolean;
};

// Three Trader setup states, measured separately from the final decision:
// NO_SETUP (plain HOLD), WAITING (directional CONDITIONAL/WATCHLIST proposal
// with outstanding conditions, final decision still HOLD, never executable),
// READY (READY_TO_EXECUTE sent to risk verification).
export type SetupState = 'NO_SETUP' | 'WAITING' | 'READY';
function setupState(input: CycleInput): SetupState | null {
  if (!input.trader) return null;
  if (input.trader === 'HOLD') return 'NO_SETUP';
  return input.traderStatus === 'READY_TO_EXECUTE' ? 'READY' : 'WAITING';
}

// Route-level codes the prompt allows (reasonCodes in desk-runner) that are not primary
// diagnostic codes. Map them instead of dropping a provided reason into NOT_PROVIDED:
// a required close beyond a level is a confirmation wait; no level/stop/setup means
// there is no actionable market setup.
const REASON_ALIASES: Record<string, HoldReasonCode> = {
  BREAK_ABOVE: 'WAIT_CONFIRMATION', BREAK_BELOW: 'WAIT_CONFIRMATION',
  NO_LEVEL: 'MARKET_NO_SETUP', NO_STOP: 'MARKET_NO_SETUP', WAIT_SETUP: 'MARKET_NO_SETUP',
  LOW_NET_RR: 'RR_REJECTED',
};

export function explicitVeto(review: CycleInput['riskReview']) {
  if (!review) return false;
  const lines = review.report.trim().split(/\r?\n/).map(line => line.trim());
  if (lines.filter(line => /^(?:\*\*)?RISK_(?:VERDICT|APPROVAL)\s*:/.test(line)).length !== 1) return false;
  const json = /^RISK_VERDICT\s*:\s*(\{.*\})$/.exec(lines.at(-1) ?? '')?.[1];
  if (!json) return false;
  try {
    const verdict = uniqueJson(json) as {proposal_id?: unknown; verdict?: unknown};
    return !!verdict && Object.keys(verdict).length === 2 && verdict.proposal_id === review.proposalId && verdict.verdict === 'REJECTED';
  } catch { return false; }
}

function primary(input: CycleInput): HoldReasonCode {
  if (input.mainDecision === 'HOLD' && ['AI_HOLD','WATCHLIST','PREFLIGHT','PRECHECK_REJECTED','CHALLENGER'].includes(input.stage ?? '') &&
      input.signal?.prechecks?.some(a => (a.matchesTrader || a.matches) && a.status === 'REJECTED')) return 'RISK_REJECTED';
  if (input.mainDecision === 'HOLD' && input.stage === 'CHALLENGER' && explicitVeto(input.riskReview))
    return 'CHALLENGER_REJECTED';
  if (input.mainDecision === 'HOLD' && input.stage === 'AI_HOLD' && input.signal?.finalCheck?.status === 'APPROVED')
    return 'MAIN_HOLD_AFTER_APPROVAL';
  if (input.mainDecision === 'HOLD' && ['RISK_UNVERIFIED','CHALLENGER_REJECTED','RISK_NOT_CHECKED'].includes(input.reason ?? '') &&
      ['AI_HOLD','CHALLENGER','PREFLIGHT','PRECHECK_REJECTED','SIZING','SIZING_UNAVAILABLE','WATCHLIST'].includes(input.stage ?? '')) {
    const attempts = input.signal?.prechecks ?? [];
    const final = input.signal?.finalCheck?.status;
    if (final === 'REJECTED' || attempts.some(a => (a.matches || a.matchesTrader) && a.status === 'REJECTED')) return 'RISK_REJECTED';
    if (explicitVeto(input.riskReview)) return 'CHALLENGER_REJECTED';
    if (final === 'APPROVED') return 'MAIN_HOLD_AFTER_APPROVAL';
    if ((!final || final === 'NOT_CHECKED') && !attempts.some(a => a.run !== null)) return 'RISK_NOT_CHECKED';
    return 'RISK_UNVERIFIED';
  }
  const structured = [input.reason, input.marketReason, input.limitReason]
    .find(value => typeof value === 'string' && value !== 'CHALLENGER_REJECTED' &&
      (HOLD_REASON_CODES.includes(value as HoldReasonCode) || value in REASON_ALIASES));
  if (structured) return REASON_ALIASES[structured] ?? structured as HoldReasonCode;
  switch (input.stage) {
    case 'DATA': return /DATA_GAP|missing \d+ nến|data gap/i.test(input.dataReason ?? '') ? 'DATA_GAP'
      : /STALE|đã cũ|quá hạn|hết hạn|not fresh/i.test(input.dataReason ?? '')
      ? 'STALE_MARKET_DATA' : 'INVALID_MARKET_DATA';
    case 'TEAM': return 'TEAM_INCOMPLETE';
    case 'TRADER': return input.trader && input.trader !== input.mainDecision ? 'AGENT_DISAGREEMENT' : 'INVALID_PROPOSAL';
    case 'FORMAT': case 'ORDER_TYPE': case 'LEVELS': return 'INVALID_PROPOSAL';
    case 'SIZING': case 'PRECHECK_REJECTED': return 'RISK_REJECTED';
    case 'PREFLIGHT': case 'CHALLENGER': case 'SIZING_UNAVAILABLE': return 'RISK_UNVERIFIED';
    case 'FEE': return 'FEE_UNVERIFIED';
    case 'EXPOSURE': case 'INTERRUPTED': case 'INTERNAL_ERROR': return input.stage;
    case 'CONDITIONAL': case 'M15': return 'WAIT_CONFIRMATION';
    case 'AI_HOLD': case 'WATCHLIST':
      switch (input.reason) {
        case 'LOW_NET_RR': return 'RR_REJECTED';
        case 'HIGH_COST': return 'HIGH_COST';
        case 'WAIT_SETUP': case 'NO_STRUCTURE': case 'NO_LEVEL': case 'NO_STOP': return 'MARKET_NO_SETUP';
        case 'DATA_GAP': return 'INVALID_MARKET_DATA';
        case 'WAIT_CONFIRMATION': case 'RETEST_REQUIRED': case 'BREAK_ABOVE': case 'BREAK_BELOW': return 'WAIT_CONFIRMATION';
        case 'RISK_UNVERIFIED': return 'RISK_UNVERIFIED';
      }
  }
  return 'NOT_PROVIDED';
}

const digest = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

export function makeDiagnosticRecord(input: CycleInput) {
  const {signal, state, stage} = input;
  const main = signal?.ai?.decision ?? input.mainDecision;
  const agents = (input.agents ?? []).map(({agent,status,started_at,completed_at,duration_ms,decision,confidence}) => ({
    agent, status, started_at, completed_at, duration_ms, confidence,
    decision: agent === 'fx-trader-agent' ? input.trader : decision,
  }));
  const votes = agents.filter(a => a.status === 'completed' && ['BUY','SELL','HOLD'].includes(a.decision ?? ''));
  const proposals = votes.filter(a => a.decision !== 'HOLD').map(a => ({source:a.agent, decision:a.decision}));
  if (input.trader && input.trader !== 'HOLD' && !proposals.some(p => p.source === 'fx-trader-agent')) {
    proposals.push({source:'fx-trader-agent',decision:input.trader});
  }
  if (main && main !== 'HOLD') proposals.push({source:'Main',decision:main});
  const prechecks = (signal?.prechecks ?? []).map(({run,side,entry,stop,matches,matchesTrader,status,reasons}) =>
    ({run,side,entry,stop,matches,matchesTrader,status,reasons}));
  const check = signal?.finalCheck;
  const riskCodes: HoldReasonCode[] = check?.status === 'REJECTED' ? ['RISK_REJECTED'] : [];
  if (check?.reasons.some(r => r.endsWith('(spread)'))) riskCodes.push('SPREAD_REJECTED');
  const execution = signal?.execution;
  const paper = execution?.startsWith('PAPER_') === true;
  const blocked = execution && ['DISABLED','BUSY','EXPOSURE','STALE','LIMIT_ADVISORY','WATCH_ONLY','PREFLIGHT_FAILED','RISK_REJECTED','LIVE_REFUSED'].includes(execution);
  const first = input.final === 'HOLD' ? primary(input) : null;
  const reasons = first ? [...new Set([first, ...riskCodes])] : [];
  const filters: {layer:string; input_decision?:string; output_decision?:string; passed:boolean; reason_codes:HoldReasonCode[]}[] = [];
  if (input.teamComplete !== undefined) filters.push({layer:'TEAM',passed:input.teamComplete,
    reason_codes:input.teamComplete ? [] : ['TEAM_INCOMPLETE']});
  if (signal && stage !== 'TEAM') filters.push({layer:'FORMAT',passed:!!main,reason_codes:main ? [] : ['INVALID_PROPOSAL']});
  if (main && main !== 'HOLD' && check && check.status !== 'NOT_CHECKED') {
    filters.push({layer:'signal-validator',input_decision:main,output_decision:main,passed:true,reason_codes:[]});
    filters.push({layer:'SIZING',input_decision:main,output_decision:check.status === 'APPROVED' ? main : 'HOLD',
      passed:check.status === 'APPROVED',reason_codes:check.status === 'APPROVED' ? [] : riskCodes.length ? riskCodes : ['RISK_UNVERIFIED']});
  }
  if (first && stage && !['AI_HOLD','TEAM','FORMAT','SIZING','SIZING_UNAVAILABLE'].includes(stage)) {
    filters.push({layer:stage,...(main ? {input_decision:main}:{}),output_decision:'HOLD',passed:false,reason_codes:[first]});
  }
  const body = {
    ...(input.positionScope ? {position_scope:input.positionScope,position_by_symbol:{[input.symbol]:{
      before:input.exposure,after:input.exposureAfter}}} : {}),
    schema_version: 2, cycle_id: input.cycleId, recorded_at: input.at, symbol: input.symbol,
    trigger_source: input.trigger ? classifyTrigger(input.trigger) : null,
    forced_directional: input.forcedDirectional === true,
    analysis_started_at: input.startedAt, duplicate:input.duplicate, failure_code:input.failureCode,
    market_snapshot: {tick_time_utc:state.tick_time_utc,bid:state.bid,ask:state.ask,spread_points:state.spread_points,
      last_closed_h1_open_utc:state.last_closed_h1_open_utc,h1_valid:state.h1_valid,h1_stale:state.h1_stale,tick_fresh:state.tick_fresh},
    agents, main:{available:!!main,decision:main,status:signal?.ai?.status,reason:input.reason,market_reason:input.marketReason,
      limit_reason:input.limitReason,reason_excerpt:input.reasonExcerpt,wait:input.wait,explicit_votes:votes.length,
      matching_votes:main && votes.length ? votes.filter(a=>a.decision===main).length : null,consensus_required:null},
    trader:input.trader,trader_status:input.traderStatus ?? null,
    setup_state:setupState(input),
    waiting_conditions:setupState(input) === 'WAITING' ? input.traderConditions ?? null : null,
    challenger_approved:input.challengerApproved,
    challenger_verdict:input.riskReview ? (explicitVeto(input.riskReview) ? 'REJECTED' :
      input.challengerApproved ? 'APPROVED' : 'UNVERIFIED') : input.challengerApproved ? 'APPROVED' : undefined,filters,
    risk:{available:!!check && !['NOT_CHECKED','UNAVAILABLE'].includes(check.status),decision:check?.status,
      reasons:check?.reasons ?? [],reason_codes:riskCodes,prechecks},
    execution:{available:!!execution,decision:execution,recheck:signal?.entryCheck,reason_codes:blocked ? ['EXECUTION_BLOCKED'] : []},
    paper_shadow:{available:paper,cycle_id:input.cycleId,...(paper ? {status:execution} : {})},
    final_decision:input.final,
    first_blocking_layer:first === 'CHALLENGER_REJECTED' ? 'CHALLENGER'
      : first === 'RISK_REJECTED' && prechecks.some(c => c.matchesTrader && c.status === 'REJECTED')
        ? 'PRECHECK_REJECTED' : stage,
    primary_hold_reason:first, all_hold_reasons:reasons,
    rejected:input.final === 'HOLD' ? proposals : [],
  };
  return {...body,metadata:{record_sha256:digest(body)}};
}
export type DiagnosticRecord = ReturnType<typeof makeDiagnosticRecord>;

// Read a bounded tail, never the entire lifetime journal. V1 included raw reports and is not served.
function tail(file: string) {
  const fd = openSync(file,'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0,size - 8*1024*1024);
    const buf = Buffer.alloc(size-start);
    const n = readSync(fd,buf,0,buf.length,start);
    const lines = buf.toString('utf8',0,n).split(/\r?\n/);
    if (start) lines.shift();
    return lines;
  } finally { closeSync(fd); }
}

export class HoldDiagnosticsStore {
  private readonly records: DiagnosticRecord[] = [];
  private skipped = 0;
  private writeErrors = 0;
  private readError = false;
  constructor(private readonly filePath: string, private readonly maxRecords = 500) {
    if (!existsSync(filePath)) return;
    try {
      for (const line of tail(filePath)) {
        if (!line) continue;
        try { this.accept(line,false); } catch { this.skipped++; }
      }
    } catch { this.readError = true; }
  }

  private accept(line:string, persist:boolean) {
    const record = JSON.parse(line) as DiagnosticRecord;
    const {metadata,...body} = record;
    if (record.schema_version !== 2 || !record.cycle_id || typeof record.cycle_id !== 'string' ||
      !['BUY','SELL','HOLD',null].includes(record.final_decision) || !Array.isArray(record.agents) ||
      !record.agents.every(a=>a && typeof a.agent==='string') || !Array.isArray(record.rejected) ||
      digest(body) !== metadata?.record_sha256 || this.records.some(r=>r.cycle_id===record.cycle_id)) throw Error('Invalid diagnostic');
    if (persist) appendFileSync(this.filePath, line+'\n',{mode:0o600});
    this.records.push(record);
    if (this.records.length > this.maxRecords) this.records.shift();
  }

  append(record: DiagnosticRecord) {
    try { this.accept(JSON.stringify(record),true); } catch { this.writeErrors++; }
  }

  recent(limit = 100) {
    return limit > 0 ? structuredClone(this.records.slice(-Math.ceil(limit)).reverse()) : [];
  }

  summary() {
    const rows = this.records, holds = rows.filter(r=>r.final_decision==='HOLD');
    const tally = (keys:string[]) => {
      const out:Record<string,number> = Object.create(null);
      for (const key of keys) out[key] = (out[key] ?? 0)+1;
      return out;
    };
    return {
      total_cycles:rows.length,window_limit:this.maxRecords,skipped:this.skipped,write_errors:this.writeErrors,read_error:this.readError,
      decisions:{BUY:rows.filter(r=>r.final_decision==='BUY').length,SELL:rows.filter(r=>r.final_decision==='SELL').length,HOLD:holds.length},
      errors:rows.filter(r=>r.final_decision===null).length,rejected_cycles:holds.filter(r=>r.rejected.length).length,
      hold_by_symbol:tally(holds.map(r=>r.symbol)),hold_by_layer:tally(holds.map(r=>r.first_blocking_layer ?? 'NOT_PROVIDED')),
      hold_by_agent:tally(holds.flatMap(r=>r.agents.filter(a=>a.status==='completed' && a.decision==='HOLD').map(a=>a.agent))),
      top_hold_reasons:tally(holds.map(r=>r.primary_hold_reason ?? 'NOT_PROVIDED')),
      setup_states:tally(rows.map(r=>r.setup_state).filter((s):s is SetupState => !!s)),
      trigger_sources:tally(rows.map(r=>r.trigger_source).filter((s):s is NonNullable<typeof s> => !!s)),
      waiting_cycles:rows.filter(r=>r.setup_state==='WAITING').length,
      forced_directional_cycles:rows.filter(r=>r.forced_directional).length,
      recent:this.recent(50),
    };
  }
  snapshot() { return this.summary(); }
}
