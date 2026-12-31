/** Shared entry checks. Paper has no write transport. Only the opt-in launcher supplies a live port. */
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { AutoTradingController } from "./auto-controller.js";
import { FOREX_AGENT_NAMES } from "./catalog.js";
import { ForexDeskRunner, type DeskDeps, type DeskSignal } from "./desk-runner.js";
import { limitMinutes, readDecision, triggerConfirmed } from "./entry-contract.js";
import { approvedSizing, clockSkewMs, freshTick, sizingClockLeadMs, sizingObservation, sizingProblem } from "./market-context.js";

export const portfolioProtocol = 1;
export const scannerPortfolioProtocol = 1;
const positive = z.number().positive();
const limit = positive.max(0.01);
const proof = z.object({
  balance: positive, equity: positive, volume: positive,
  account_currency: z.string().min(1),
  existing_known_risk: z.number().nonnegative(), positions_with_unknown_risk: z.literal(0),
  config: z.object({ per_trade_risk_pct: limit, max_total_risk_pct: positive.max(0.04), costs_currency: z.string().min(1) }),
  sizing: z.object({ approved: z.literal(true), volume: positive, estimated_risk: positive,
    combined_risk: positive, existing_risk: z.number().nonnegative(), allowed_risk: positive }),
});
const flat = z.object({ count: z.literal(0), positions: z.array(z.unknown()).length(0),
  account_currency: z.string(), unknown_risk_count: z.literal(0) });
const frame = z.object({ quality: z.object({ valid: z.literal(true), stale: z.literal(false) }) });
const snapshot = z.object({ symbol: z.string(), analysis_allowed: z.literal(true), as_of_utc: z.iso.datetime(),
  tick: z.object({ fresh: z.literal(true), time_utc: z.iso.datetime(), bid: positive, ask: positive }),
  timeframes: z.object({ H4: frame, H1: frame, M15: frame }) });

const portfolioRows = z.object({ count:z.int().nonnegative().max(3), account_currency:z.literal('VNC'),
  unknown_risk_count:z.literal(0), total_known_risk:z.number().nonnegative(), positions:z.array(z.object({
    symbol:z.string(), stop_loss:positive, risk_known:z.literal(true),
    risk_to_stop_account_currency:z.number().nonnegative(),
  })) });
function budgetProblem(raw: unknown, currency: string, volume: number, portfolio = false) {
  const parsed = proof.safeParse(raw);
  if (!parsed.success) return 'invalid_budget_proof';
  const { balance, equity, config, sizing, account_currency } = parsed.data;
  const cap = Math.min(balance, equity) * Math.min(config.per_trade_risk_pct, config.max_total_risk_pct);
  // JSON/float representation only; far below one cent of risk at account scale.
  const eps = 1e-8 * Math.max(1, balance, equity, sizing.combined_risk, sizing.estimated_risk, sizing.allowed_risk, cap);
  if (account_currency !== currency || config.costs_currency !== currency) return 'currency_mismatch';
  if (Math.abs(parsed.data.volume - sizing.volume) > 1e-9) return 'inconsistent_volume';
  // A recheck may return a higher maximum when spread/costs move. Retain the
  // already-approved lot, never resize up; a lower maximum still blocks.
  if (volume > sizing.volume + 1e-9) return 'volume_above_max';
  if (portfolio ? config.max_total_risk_pct !== 0.04 || config.per_trade_risk_pct !== 0.01
                : config.max_total_risk_pct > 0.01 || sizing.existing_risk > eps) return 'risk_budget';
  if (Math.abs(parsed.data.existing_known_risk - sizing.existing_risk) > eps ||
      Math.abs(sizing.combined_risk - (sizing.estimated_risk + sizing.existing_risk)) > eps ||
      sizing.combined_risk > Math.min(balance,equity)*config.max_total_risk_pct + eps ||
      sizing.estimated_risk > sizing.allowed_risk + eps ||
      sizing.allowed_risk > cap + eps) return 'risk_budget';
  return undefined;
}
function recheckObservation(raw: unknown, prefix: string, problem: string) {
  const observation = sizingObservation(raw, false, problem);
  observation.reasons.unshift(`Kiểm tra lại trước khi gửi không đạt (${prefix}_${problem.toLowerCase()})`);
  return observation;
}

function withinBudget(raw: unknown, currency: string, volume: number) {
  return budgetProblem(raw, currency, volume) === undefined;
}

export type PaperOrder = Readonly<{
  mode: "PAPER"; cycle: string; symbol: string; side: "buy" | "sell";
  price: number; volume: number; stopLoss: number; takeProfit: number | null;
}>;
export type LiveEntry = {
  cycle: string; symbol: string; side: "buy" | "sell"; entry_price: number;
  volume: number; stop_loss: number; take_profit: number | null; expires_ms: number;
};
export const limitProtocol = 1;
export const watchOnlyProtocol = 1;
export type LivePort = (order: LiveEntry, authorized: () => boolean,
  plan: { trigger: unknown; targets: number[] }) => Promise<"CONFIRMED" | "REFUSED">;
type PaperLimit = PaperOrder & { readonly expires: number };
type LimitTick = z.infer<typeof snapshot>["tick"];
const sizedQuote = snapshot.pick({ tick: true, as_of_utc: true });

// A touch is provisional until the sizing quote and the last read both confirm it.
function limitState(p: PaperLimit, tick: LimitTick) {
  const buy = p.side === "buy";
  const quote = buy ? tick.ask : tick.bid;
  if (tick.ask < tick.bid || (buy ? quote > p.price : quote < p.price)) return "wait";
  if ((p.symbol === "BTCUSDc" && Math.abs(quote - p.price) > 250) ||
      (buy ? tick.bid <= p.stopLoss : tick.ask >= p.stopLoss)) return "cancel";
  return "touch";
}
export type EntryOutcome = "WATCH_ONLY" | "PAPER_PENDING" | "PAPER_EXPIRED" | "PAPER_CANCELED" | "LIMIT_ADVISORY" | "LIVE_CONFIRMED" | "LIVE_REFUSED" | "LIVE_UNCERTAIN" | "PAPER_OPEN" | "DISABLED" | "NOT_READY" | "BUSY" | "EXPOSURE" |
  "STALE" | "RISK_REJECTED" | "PREFLIGHT_FAILED";

/** Own the runner: accept only newly emitted signals from a locally validated turn, never a web payload or log. */
type Inputs = Omit<DeskDeps, "permissionVersion" | "requiredAgents">;
type Audit = (result: { cycle: string; symbol: string; status: EntryOutcome }) => void;

export function createPaperAutoDesk(deps: Inputs, controller: AutoTradingController, currency: string, audit: Audit) {
  const { runner, stop, position, pending, checkLimit, cancelLimit } = autoDesk(deps, controller, currency, audit);
  return {
    async pollOnce() { await runner.pollOnce(); await checkLimit(); },
    idle: () => runner.idle(), position, pending, cancelLimit, stop,
    setPaperAuto: (on: boolean) => controller.setAutoEntry(!runner.paused && on === true),
    emergencyStop: () => controller.setEmergencyStop(true),
  };
}

export function createLiveAutoDesk(deps: Inputs, controller: AutoTradingController, audit: Audit, submit: LivePort, submitLimit?: LivePort) {
  if (typeof submit !== "function" || controller.canAutoEntry()) throw new Error("Live requires manual activation after startup");
  const { runner, stop } = autoDesk(deps, controller, "VNC", audit, submit, submitLimit);
  return { runner, stop };
}

/** A single, fresh scanner candidate. No LIMIT port or access to the primary Desk's transport. */
export function createScannerDemoReview(deps: Inputs, controller: AutoTradingController, currency: string, audit: Audit, submitDemo: LivePort) {
  if (deps.symbols.length !== 1 || !/^[A-Z]{3}$/.test(currency) || typeof submitDemo !== "function")
    throw new Error("Invalid scanner review");
  const { runner, stop } = autoDesk({ ...deps, limitOrders: true }, controller, currency, audit, submitDemo, undefined, true);
  return { runner, stop };
}

function autoDesk(deps: Inputs, controller: AutoTradingController, currency: string, audit: Audit, submit?: LivePort, submitLimit?: LivePort, requireTarget = false) {
  const now = deps.now ?? Date.now;
  let position: PaperOrder | undefined;
  let pending: PaperLimit | undefined;
  let holdRevision = 0;
  let busy = false;
  const portfolio = deps.portfolio === true && !!submit && !submitLimit && !requireTarget && currency === 'VNC';
  const allowedMarkets = new Set(deps.portfolioSymbols ?? ['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc']);
  let queue = Promise.resolve();
  // Analyze concurrently; serialize the entire position read, re-sizing and write.
  // A queued signal must retain the original permission revision and pass freshness again.
  function enqueue(s: DeskSignal): Promise<EntryOutcome> {
    if (!portfolio) return offer(s);
    const revision = controller.version;
    const job = queue.then(() => revision === controller.version ? offer(s) : 'DISABLED' as const);
    queue = job.then(() => undefined, () => undefined);
    return job;
  }
  const roster = [...FOREX_AGENT_NAMES];
  const runner = new ForexDeskRunner({
    ...deps,
    // Exceptional M15 reviews only trigger while auto entry is on.
    autoEnabled: () => controller.canAutoEntry(),
    requiredAgents: roster,
    limitOrders: deps.limitOrders === true,
    permissionVersion: () => controller.version,
    async emit(event) {
      // Recovery cannot make a pre-outage paper quote valid again.
      if (event.type === "data-hold" && pending?.symbol === event.symbol) holdRevision++;
      if (event.type !== "signal") return deps.emit(event);
      const s = event.signal;
      const status = await enqueue(s);
      s.execution = status;
      audit({ cycle: s.cycle_id, symbol: s.symbol, status });
      await deps.emit(event);
    },
  });

  async function offer(s: DeskSignal): Promise<EntryOutcome> {
    if (s.watchOnly || deps.watchOnly?.includes(s.symbol)) return "WATCH_ONLY";
    const revision = controller.version;
    const enabled = () => controller.canAutoEntry() && controller.version === revision && !runner.paused && !stopped;
    if (!enabled()) return "DISABLED";
    if (busy) return "BUSY";
    if (position || pending) return "EXPOSURE";
    const p = readDecision(s.answer, s.symbol, "FINAL_DECISION");
    if (!p || p.decision === "HOLD" || p.status !== "READY_TO_EXECUTE" || p.decision !== s.final ||
        s.displayStatus !== s.final || p.proposal_id !== s.proposal_id || s.reasons.length ||
        roster.length !== 8 || s.missingAgents.length || s.agentsConsulted.length !== 8 ||
        !roster.every(name => s.agentsConsulted.includes(name)) || !s.volume) return "NOT_READY";
    // A validated, explicit [] means no fixed TP. Missing/invalid fields fail readDecision.
    const target = p.take_profit[0] ?? null;
    if (requireTarget && target === null) return "NOT_READY";
    const isLimit = p.order_type === "LIMIT";
    if (deps.limitOrders && !p.order_type) return "NOT_READY";
    if (isLimit && (!deps.limitOrders || p.trigger?.kind !== "IMMEDIATE")) return "NOT_READY";
    const buy = p.decision === "BUY";
    const side = buy ? "buy" : "sell";
    const protectedAt = (price: number) => buy
      ? p.stop_loss < price && p.take_profit.every(tp => tp > price)
      : p.stop_loss > price && p.take_profit.every(tp => tp < price);
    if (!protectedAt(p.entry)) return "NOT_READY";
    const args = { symbol: s.symbol, side, entry_price: p.entry, stop_loss_price: p.stop_loss };
    const finalProblem = sizingProblem(s.riskEngine, args, now()) ?? budgetProblem(s.riskEngine, currency, s.volume, portfolio);
    if (finalProblem) { s.entryCheck = recheckObservation(s.riskEngine, "final", finalProblem); return "RISK_REJECTED"; }
    busy = true;
    try {
      const isFlat = async (proofToMatch?: unknown) => {
        const raw = await deps.mt5.callTool("mt5_get_open_positions", {});
        if (portfolio) {
          const result = portfolioRows.safeParse(raw);
          if (!result.success || !allowedMarkets.has(s.symbol) || result.data.positions.some(p=>!allowedMarkets.has(p.symbol))) return false;
          const {count,positions,total_known_risk} = result.data;
          const sum = positions.reduce((n,p)=>n+p.risk_to_stop_account_currency,0);
          return count === positions.length && new Set(positions.map(p=>p.symbol)).size === count &&
            !positions.some(p=>p.symbol===s.symbol) && Math.abs(sum-total_known_risk) <= 1e-8 &&
            (proofToMatch === undefined || total_known_risk <= proof.parse(proofToMatch).existing_known_risk + 1e-8);
        }
        const result = flat.safeParse(raw);
        return result.success && result.data.account_currency === currency;
      };
      if (!(await isFlat())) return "EXPOSURE";
      if (!enabled()) return "DISABLED";
      const raw = await deps.mt5.callTool("mt5_get_market_snapshot", { symbol: s.symbol });
      const parsed = snapshot.safeParse(raw);
      if (!parsed.success || parsed.data.symbol !== s.symbol || !triggerConfirmed(p, raw)) return "STALE";
      const { tick, as_of_utc } = parsed.data;
      const quote = buy ? tick.ask : tick.bid;
      if (isLimit && (buy ? p.entry >= quote : p.entry <= quote)) return "STALE";
      if (s.symbol === "BTCUSDc" && Math.abs(quote - p.entry) > 250) return "RISK_REJECTED";
      const price = isLimit ? p.entry : quote;
      const tickAt = Date.parse(tick.time_utc), snapshotAt = Date.parse(as_of_utc), checkedAt = now();
      if (tick.ask < tick.bid || !protectedAt(price) || tickAt < checkedAt - 30_000 ||
          tickAt > checkedAt + clockSkewMs || tickAt > snapshotAt + clockSkewMs ||
          snapshotAt > checkedAt + clockSkewMs) {
        s.entryCheck = { status: "UNVERIFIED", reasons: ["Báo giá kiểm tra lại đã cũ hoặc lệch đồng hồ quá giới hạn (snapshot_clock)"] };
        return "STALE";
      }
      if (!enabled()) return "DISABLED";
      // Calculation only: one fresh read can clear a small bridge-clock lead
      // beyond the skew envelope, exactly as final sizing already does.
      const sizingRead = async (request: typeof args) => {
        let result = await deps.mt5.callTool("mt5_calculate_position_size", request);
        const lead = sizingClockLeadMs(result, request, now());
        if (lead) {
          await delay(Math.min(lead + 5, 1005));
          result = await deps.mt5.callTool("mt5_calculate_position_size", request);
        }
        return result;
      };
      // Validate the proposed entry again, then size at the simulated executable quote if it moved.
      const recheck = await sizingRead(args);
      const originalProblem = sizingProblem(recheck, args, now()) ?? budgetProblem(recheck, currency, s.volume, portfolio);
      if (originalProblem) {
        s.entryCheck = recheckObservation(recheck, "original", originalProblem);
        return "RISK_REJECTED";
      }
      if (!enabled()) return "DISABLED";
      const actual = { ...args, entry_price: price };
      const sized = price === p.entry ? recheck : await sizingRead(actual);
      if (!(await isFlat(sized))) return "EXPOSURE";
      if (!enabled()) return "DISABLED";
      const time = now();
      const state = runner.analysisStatus().find(item => item.symbol === s.symbol);
      if (!state || state.dataIssue || state.feeIssue || !freshTick(s.at, time) ||
          tickAt < time - 30_000 || tickAt > time + clockSkewMs ||
          !approvedSizing(s.riskEngine, args, time) || !approvedSizing(recheck, args, time)) return "STALE";
      const quoteProblem = sizingProblem(sized, actual, time) ?? budgetProblem(sized, currency, s.volume, portfolio);
      if (quoteProblem) {
        s.entryCheck = recheckObservation(sized, "quote", quoteProblem);
        return "RISK_REJECTED";
      }
      if (submit) {
        const deadline = Math.min(Date.parse(s.at), Date.parse(tick.time_utc),
          ...[s.riskEngine, recheck, sized].map(r => Date.parse((r as { tick: { time_utc: string } }).tick.time_utc))) + 30_000;
        const authorized = () => {
          const market = runner.analysisStatus().find(item => item.symbol === s.symbol);
          return enabled() && now() < deadline && !!market && !market.dataIssue && !market.feeIssue;
        };
        if (!authorized()) return "DISABLED";
        try {
          const port = isLimit ? submitLimit : submit;
          if (!port) return "LIMIT_ADVISORY";
          const result = await port({ cycle: s.cycle_id, symbol: s.symbol, side, entry_price: p.entry,
            volume: s.volume, stop_loss: p.stop_loss, take_profit: target, expires_ms: deadline }, authorized,
            { trigger: p.trigger, targets: p.take_profit });
          if (result === "CONFIRMED") return "LIVE_CONFIRMED";
          if (result === "REFUSED") return "LIVE_REFUSED";
          throw new Error("Unverified entry");
        } catch {
          stopped = true;
          controller.setEmergencyStop(true);
          return "LIVE_UNCERTAIN";
        }
      }
      // Synchronous reservation across ALL symbols. Only a paper position can be created here.
      const paper: PaperOrder = { mode: "PAPER", cycle: s.cycle_id, symbol: s.symbol, side, price,
        volume: s.volume, stopLoss: p.stop_loss, takeProfit: target };
      if (isLimit) {
        pending = Object.freeze({ ...paper, expires: now() + limitMinutes * 60_000 });
        return "PAPER_PENDING";
      }
      position = Object.freeze(paper);
      return "PAPER_OPEN";
    } catch { return "PREFLIGHT_FAILED"; }
    finally { busy = false; }
  }

  let stopped = false;
  function release(p: PaperLimit, status: "PAPER_CANCELED" | "PAPER_EXPIRED" | "PAPER_OPEN") {
    pending = undefined;
    audit({ cycle: p.cycle, symbol: p.symbol, status });
  }
  function cancelLimit(cycle: string, version: number) {
    if (!pending || pending.cycle !== cycle || stopped || runner.paused || !controller.canAutoManage() ||
        controller.version !== version || now() >= pending.expires) return false;
    release(pending, "PAPER_CANCELED");
    return true;
  }
  async function checkLimit() {
    const p = pending;
    if (!p || busy || submit || stopped) return;
    if (now() >= p.expires) return release(p, "PAPER_EXPIRED");
    const version = controller.version;
    const enabled = () => controller.version === version && controller.canAutoEntry() && !runner.paused && !stopped && pending === p;
    if (!enabled()) return;
    const revision = holdRevision;
    const marketReady = () => {
      const market = runner.analysisStatus().find(m => m.symbol === p.symbol);
      return revision === holdRevision && !!market && !market.dataIssue && !market.feeIssue;
    };
    if (!marketReady()) return;
    busy = true;
    try {
      const raw = await deps.mt5.callTool("mt5_get_market_snapshot", { symbol: p.symbol });
      const snap = snapshot.parse(raw);
      const { tick } = snap;
      const validRead = (read: z.infer<typeof snapshot>, earliest: number) =>
        read.symbol === p.symbol && freshTick(read.tick.time_utc, now()) &&
        Date.parse(read.tick.time_utc) >= earliest && Date.parse(read.tick.time_utc) <= Date.parse(read.as_of_utc) &&
        Date.parse(read.as_of_utc) <= now();
      if (!enabled() || !marketReady() || !validRead(snap, 0)) return;
      if (now() >= p.expires) return release(p, "PAPER_EXPIRED");
      const initial = limitState(p, tick);
      if (initial === "wait") return;
      if (initial === "cancel") return release(p, "PAPER_CANCELED");
      const args = { symbol: p.symbol, side: p.side, entry_price: p.price, stop_loss_price: p.stopLoss };
      const proof = await deps.mt5.callTool("mt5_calculate_position_size", args);
      const exposure = flat.safeParse(await deps.mt5.callTool("mt5_get_open_positions", {}));
      if (!enabled()) return;
      if (now() >= p.expires) return release(p, "PAPER_EXPIRED");
      if (!marketReady()) return;
      if (!exposure.success || exposure.data.account_currency !== currency ||
          !approvedSizing(proof, args, now()) || !withinBudget(proof, currency, p.volume)) {
        return release(p, "PAPER_CANCELED");
      }
      const sized = sizedQuote.parse(proof);
      if (Date.parse(sized.tick.time_utc) < Date.parse(tick.time_utc) ||
          Date.parse(sized.as_of_utc) < Date.parse(snap.as_of_utc)) return;
      const duringSizing = limitState(p, sized.tick);
      if (duringSizing === "wait") return;
      if (duringSizing === "cancel") return release(p, "PAPER_CANCELED");

      // Read again after the asynchronous checks. Never use a wider spread than
      // Python budgeted for, or substitute a new entry price for the limit.
      const last = await deps.mt5.callTool("mt5_get_market_snapshot", { symbol: p.symbol });
      if (!enabled()) return;
      if (now() >= p.expires) return release(p, "PAPER_EXPIRED");
      if (!marketReady() || !freshTick(tick.time_utc, now()) || !approvedSizing(proof, args, now())) return;
      const final = snapshot.parse(last);
      if (!validRead(final, Date.parse(sized.tick.time_utc)) || Date.parse(final.as_of_utc) < Date.parse(sized.as_of_utc)) return;
      const latest = limitState(p, final.tick);
      if (latest === "cancel") return release(p, "PAPER_CANCELED");
      const rounding = Number.EPSILON * (final.tick.ask + sized.tick.ask);
      if (latest !== "touch" || final.tick.ask - final.tick.bid > sized.tick.ask - sized.tick.bid + rounding) return;
      const { expires, ...filled } = p;
      position = Object.freeze(filled);
      release(p, "PAPER_OPEN");
    } catch { if (pending === p) audit({ cycle: p.cycle, symbol: p.symbol, status: "PREFLIGHT_FAILED" }); }
    finally { busy = false; }
  }
  return {
    runner, position: () => position, pending: () => pending, checkLimit, cancelLimit,
    stop() { stopped = true; runner.paused = true; runner.stop(); controller.setAutoEntry(false); },
  };
}
