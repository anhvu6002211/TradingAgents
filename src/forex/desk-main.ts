/**
 * Forex desk entry point (read-only). Build with `npm run build`, then:
 *
 *   node dist/forex/desk-main.js --check        MT5 connection + data check, no AI call
 *   node dist/forex/desk-main.js --once         one MT5 poll (AI only if --analyze-now)
 *   node dist/forex/desk-main.js                Balanced loop: poll MT5, AI only on new H1 close
 *   node dist/forex/desk-main.js --analyze-now  also run one desk analysis right away
 *
 * Analysis-only: refuse armed launchers, never enqueue signals for execution.
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadSettings, resolvePaths } from "../config/index.js";
import { VERSION } from "../contracts/product.js";
import { deskModelResolver } from "./model-context.js";
import { AiBudgetGuard, budgetLimitsFromEnv, dailyCountLimit } from "./ai-budget.js";
import { AuditLog, auditPath } from "./audit-log.js";
import { AutoTradingController } from "./auto-controller.js";
import { BALANCED_POLICY_DEFAULTS } from "./balanced-policy.js";
import { FOREX_AGENT_NAMES } from "./catalog.js";
import { type DeskDeps, type DeskEvent, ForexDeskRunner } from "./desk-runner.js";
import { createForexMt5Engine } from "./engine.js";
import { ExecutionGateway } from "./execution-gateway.js";
import { checkContext, checkFinalQuote } from "./market-context.js";
import { applyModelConfig, readModelConfig } from "./model-config.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { OrderQueue } from "./order-queue.js";
import { PositionManager, parsePositionProposal, positionEvalPrompt } from "./position-manager.js";
import { startWebServer } from "./web.js";

type Json = Record<string, unknown>;

if ((process.env.MT5_TRADING_ENABLED ?? "0").trim() !== "0") {
  throw new Error("Analysis only: refusing a launcher with trading permission");
}
const args = new Set(process.argv.slice(2));
const realCheck = args.has("--real-readonly");
if (realCheck && (!args.has("--check") || args.size !== 2 || process.env.MT5_TRADING_ENABLED !== "0" ||
    !/^\d+$/.test(process.env.MT5_LOGIN ?? "") || !process.env.MT5_SERVER?.trim() || process.env.MT5_PASSWORD)) {
  throw new Error("REAL read-only requires --check, trading OFF, a pinned account/server and no password");
}
const expectedAccount = realCheck ? "real" : "demo";
const uiOnly = args.has("--ui-only");
if (uiOnly && args.size !== 1) throw new Error("--ui-only cannot be combined with worker flags");
const configDir = resolve(process.env.FOREX_DESK_DIR?.trim() || ".forex-desk");
const deskDir = uiOnly ? join(configDir, "profiles", "desk-ui-only") : configDir;
if (existsSync(join(deskDir, "offline-only.json"))) {
  throw new Error("Offline-only profile: use start-full-astra-test.ps1, not desk-main.");
}
mkdirSync(deskDir, { recursive: true });
const symbols = (process.env.MT5_ALLOWED_SYMBOLS?.trim() || "EURUSD,GBPUSD,XAUUSD,BTCUSD")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const pollSeconds = Math.min(60, Math.max(5, Number(process.env.FOREX_POLL_SECONDS ?? 10) || 10));

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const stamp = () => new Date().toISOString();
const appendJsonl = (file: string, value: unknown) =>
  appendFileSync(join(deskDir, file), `${JSON.stringify(value)}\n`);

const mt5 = new Mt5McpClient({
  readOnlyAccount: expectedAccount,
  onLog: (line) => appendFileSync(join(deskDir, "bridge.log"), `${stamp()} ${line}\n`),
});

async function check(): Promise<number> {
  const health = (await mt5.callTool("mt5_health_check", {})) as Json;
  if (health.connected !== true) {
    out(`[FAIL] MT5 not connected: ${String(health.error)}`);
    return 1;
  }
  const account = health.account as Json;
  if (account?.account_type !== expectedAccount || (realCheck && (health.bridge_mode !== "read-only" ||
      account.server !== process.env.MT5_SERVER))) throw new Error("Unexpected account or bridge mode");
  out(
    `[OK] MT5 connected | broker ${account.broker} | server ${account.server} | currency ${account.currency} | type ${String(account.account_type).toUpperCase()}`,
  );
  const snap = (await mt5.callTool("mt5_get_account_snapshot", {})) as Json;
  if (snap?.account_type !== expectedAccount || (realCheck && snap.server !== account.server) ||
      !Number.isFinite(snap.balance) || !Number.isFinite(snap.equity)) {
    out("[BLOCKED] Invalid or mismatched account snapshot");
    return 1;
  }
  out(
    `     balance ${snap.balance} equity ${snap.equity} margin ${snap.margin} free ${snap.margin_free} level ${snap.margin_level_pct}`,
  );
  const positions = (await mt5.callTool("mt5_get_open_positions", {})) as Json;
  out(
    `[OK] open positions ${positions.count}, known risk ${positions.total_known_risk}, unknown ${positions.unknown_risk_count}`,
  );
  for (const warning of (positions.warnings as string[]) ?? []) out(`     [WARN] ${warning}`);
  let ok = symbols.length > 0 && Array.isArray(positions.positions) && positions.positions.length === positions.count
    && positions.positions.length <= 1 && positions.unknown_risk_count === 0;
  if (!ok) out("[BLOCKED] Missing symbols, invalid positions or unknown exposure");
  const checks = health.fee_checks as Record<string, Json> | undefined;
  for (const symbol of symbols) {
    const fee = checks?.[symbol];
    if (fee?.status !== "OK" || fee.unit_confirmed !== true) {
      ok = false;
      out(
        `[BLOCKED] ${symbol}: ${fee?.reason ?? "fee check unavailable"}; ${fee?.setting ?? "check configuration"}; verify MT5_COSTS_CURRENCY`,
      );
      continue;
    }
    out(`[OK] ${symbol}: ${fee.setting} in account currency`);
    try {
      // Use the same context → fresh snapshot ordering and validation as the runner.
      const ctx = await mt5.callTool("mt5_get_market_context", { symbol });
      const checked = checkContext(ctx, symbol, Date.now());
      const m = (await mt5.callTool("mt5_get_market_snapshot", { symbol })) as Json;
      const tick = m.tick as Json;
      const quote = typeof checked === "string" ? { ok: false as const, reason: checked }
        : checkFinalQuote(m, checked, Date.now());
      if (!quote.ok || typeof tick?.spread_points !== "number" || !Number.isFinite(tick.spread_points) || tick.spread_points < 0) {
        ok = false;
        out(`[DATA_HOLD] ${symbol}: ${quote.ok ? "Invalid spread" : quote.reason}`);
        for (const reason of (m.hold_reasons as string[]) ?? []) out(`     [DATA_HOLD] ${reason}`);
        continue;
      }
      out(
        `[OK] ${symbol} bid ${tick.bid} ask ${tick.ask} spread ${tick.spread_points} pts tick ${tick.time_utc}`,
      );
      for (const [tf, data] of Object.entries(m.timeframes as Record<string, Json>)) {
        const q = data.quality as Json;
        out(
          `     ${tf}: ${q.closed_count} closed candles, last close ${q.last_closed_close_utc}, valid ${q.valid}, stale ${q.stale}`,
        );
      }
    } catch (error) {
      ok = false;
      out(`[FAIL] ${symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return ok ? 0 : 1;
}

async function buildAnalyzer(): Promise<DeskDeps["analyze"]> {
  const paths = resolvePaths();
  const settings = await loadSettings(process.env, { paths });
  if (!settings.model) {
    throw new Error(
      `No AI model configured (${settings.problems.join("; ") || "set TRADINGAGENTS_BASE_URL, TRADINGAGENTS_MODEL and TRADINGAGENTS_MODEL_API_KEY"}).`,
    );
  }
  const model = settings.model;
  const resolveModels = deskModelResolver({ chatgptAuthPath: paths.chatgptAuth });
  return async (prompt, signal, progress, marketTools) => {
    const overrides = readModelConfig(deskDir);
    const { model: runModel, main, routing, contextWindow, modelLimits, agentContexts } =
      await resolveModels(model, overrides, settings.limits);
    out(`AI model: ${runModel.provider}/${runModel.model} (context ${contextWindow}${main.fallbackWindow ? " fallback" : ""}, input ${main.inputLimit}${main.fallbackInput ? " capped" : ""}).`);
    const { engine } = createForexMt5Engine(
      {
        model: runModel,
        limits: settings.limits,
        version: VERSION,
        contextWindow,
        modelLimits,
        agentContexts,
        secrets: settings.keys,
        chatgptAuthPath: paths.chatgptAuth,
        asks: false,
      },
      { mt5, ...(marketTools ? { marketTools } : {}), routing },
    );
    const turn = engine.ask(prompt, { signal });
    const agents = new Set<string>();
    /** Run id -> agent name, so completion events (which carry no name) resolve back. */
    const runs = new Map<string, string>();
    let traderReport: string | undefined;
    let challenger: { run: string; report: string } | undefined;
    let eligibleChallenger: string | undefined;
    let traderStarts = 0;
    for await (const envelope of turn.events) {
      const event = envelope.event;
      if (event.type === "agent.started" && event.agent !== "main") {
        if (envelope.run) runs.set(envelope.run, event.agent);
        if (event.agent === "fx-trader-agent") {
          traderStarts++;
          traderReport = undefined;
          eligibleChallenger = undefined;
          challenger = undefined;
        } else if (event.agent === "fx-risk-challenger") {
          eligibleChallenger = traderReport ? envelope.run : undefined;
          challenger = undefined;
        }
        out(`  - agent started: ${event.label ?? event.agent} [model ${event.model}]`);
      }
      // Only a finished agent counts as consulted: a started one may have failed before reporting.
      const runAgent = envelope.run ? runs.get(envelope.run) : undefined;
      if (event.type === "agent.completed" && runAgent) {
        if (runAgent === "fx-trader-agent" && traderStarts === 1) traderReport = event.report;
        if (runAgent === "fx-risk-challenger" && envelope.run && envelope.run === eligibleChallenger)
          challenger = { run: envelope.run, report: event.report };
        agents.add(runAgent);
        progress?.([...agents]);
      }
      if (event.type === "agent.capped" && runAgent && agents.delete(runAgent)) progress?.([...agents]);
      if (event.type === "agent.failed") {
        if (runAgent && agents.delete(runAgent)) progress?.([...agents]);
        out(`  - agent FAILED: ${runAgent ?? "unknown"}: ${event.error?.message ?? ""}`);
      }
    }
    const outcome = await turn.outcome;
    if (outcome.status !== "completed" && outcome.error)
      out(`  [AI ERROR] ${outcome.error.message ?? JSON.stringify(outcome.error)}`);
    return { ...(traderReport ? { traderReport } : {}), ...(challenger ? { challenger } : {}),
      answer: outcome.answer, usage: outcome.usage, agents: [...agents], status: outcome.status,
      modelDenied: /please subscribe to model/i.test(outcome.error?.message ?? "") };
  };
}

function report(event: DeskEvent): void {
  if (event.type !== "poll") appendJsonl("events.jsonl", event);
  switch (event.type) {
    case "poll":
      return;
    case "data-hold":
      out(
        `${event.at} [${event.reasons[0]?.startsWith("BLOCKED:") ? "BLOCKED" : "DATA_HOLD"}] ${event.symbol}: ${event.reasons.join("; ")}`,
      );
      return;
    case "data-ok":
      out(`${event.at} [POLL OK] ${event.symbol}: chỉ kiểm tra H1 và tick`);
      return;
    case "baseline":
      out(
        `${event.at} [WAIT] ${event.symbol}: last closed H1 ${event.h1}; next analysis after a new H1 close`,
      );
      return;
    case "gate-skip":
      out(`${event.at} [SKIP] ${event.symbol}: ${event.reason}`);
      return;
    case "budget-exhausted":
      out(`${event.at} [AI BUDGET] ${event.reason}`);
      return;
    case "analysis-started":
      out(`${event.at} [AI] ${event.symbol}: eight-agent desk run - ${event.trigger}`);
      return;
    case "duplicate-suppressed":
      out(`${event.at} [DUP] ${event.symbol}: same ${event.final} signal suppressed`);
      return;
    case "error":
      out(`${event.at} [ERROR] ${event.message}`);
      return;
    case "signal": {
      const s = event.signal;
      appendJsonl("signals.jsonl", s);
      out(`\n${event.at} ===== ${s.symbol} SIGNAL (check order status separately) =====`);
      out(
        `FINAL: ${s.final} [${s.displayStatus}]${s.volume !== null ? ` | Risk Engine volume ${s.volume} lot` : ""}`,
      );
      if (s.ai)
        out(
          `AI proposal: ${s.ai.decision} entry ${s.ai.entry} SL ${s.ai.stop_loss} TP ${JSON.stringify(s.ai.take_profit)}`,
        );
      for (const reason of s.reasons) out(`  reason: ${reason}`);
      out(`Agents consulted (${s.agentsConsulted.length}/8): ${s.agentsConsulted.join(", ")}`);
      out(`Tokens: in ${s.usage.inputTokens} out ${s.usage.outputTokens}`);
      out(s.answer);
      out("=====\n");
      return;
    }
  }
}

async function main(): Promise<number> {
  out(`Forex desk | symbols ${symbols.join(", ")} | poll ${pollSeconds}s | data dir ${deskDir}`);
  if (uiOnly) out("UI ONLY: no MT5 bridge, AI worker or external requests.");
  if (args.has("--check")) return check();

  // The separately approved 19-slot probe never grants the worker a spending allowance.
  // Polling and --check remain available without enabling the variable-length AI loop.
  const budget = new AiBudgetGuard({ ...budgetLimitsFromEnv(), maxRunsPerDay: 0 }, join(deskDir, "ai-budget.json"));
  out("Analysis paused: no approved per-request budget for the full Trading Cycle.");
  const b = budget.snapshot();
  const perSymbol = dailyCountLimit(process.env.FOREX_MAX_RUNS_PER_SYMBOL_PER_DAY);
  const limit = (n: number) => (n === Infinity ? "unlimited" : String(n));
  out(
    `AI budget today: ${b.runs}/${limit(b.limits.maxRunsPerDay)} runs, ` +
      `${b.inputTokens + b.outputTokens}/${limit(b.limits.maxTokensPerDay)} tokens, ` +
      `${limit(perSymbol)} runs per symbol, cost ${b.cost ?? "not priced"}`,
  );
  // A read-only data worker must not require provider credentials or probe model metadata.
  const analyze: DeskDeps["analyze"] = budget.check().allowed ? await buildAnalyzer() : async () => {
    throw new Error("AI requests blocked: no approved cycle budget");
  };
  const tradingEnabled = false; // Analysis only, including manual confirmations.
  const audit = new AuditLog(auditPath(deskDir), out);
  const controller = new AutoTradingController(join(deskDir, "auto-state.json"), (e) =>
    audit.append({ kind: e.kind as never, detail: e.detail }),
  );
  const gateway = new ExecutionGateway(mt5, () => tradingEnabled, controller);
  const queue = new OrderQueue(
    mt5,
    () => tradingEnabled,
    gateway,
    () => controller.canAutoEntry(),
  );
  let webPort = Number(process.env.FOREX_WEB_PORT ?? 8791);
  const recentEvents: string[] = [];
  let lastPollAt: string | null = null;
  const runner = new ForexDeskRunner({
    mt5,
    analyze,
    budget,
    permissionVersion: () => controller.version,
    emit: (event) => {
      if (event.type !== "poll") {
        const detail = event.type === "signal" ? `${event.signal.symbol} ${event.signal.displayStatus} ${event.signal.cycle_id}`
          : event.type === "budget-exhausted" ? event.reason : "symbol" in event ? event.symbol : "";
        recentEvents.unshift(`${event.at} ${event.type} ${detail}`);
        if (recentEvents.length > 30) recentEvents.pop();
      }
      report(event);
    },
    symbols,
    requiredAgents: FOREX_AGENT_NAMES,
    gate: {
      cooldownMs:
        Number(process.env.FOREX_COOLDOWN_MINUTES ?? 60) * 60_000 || BALANCED_POLICY_DEFAULTS.cooldownMs,
      maxCallsPerUtcDay: perSymbol,
    },
    analyzeOnStart: args.has("--analyze-now"),
  });
  const positionManager = new PositionManager({
    mt5,
    gateway,
    controller,
    audit,
    emit: (event) => {
      if (event.type === "executed")
        out(`${event.at} [POSITION ${event.ok ? "OK" : "FAILED"}] #${event.ticket}: ${event.detail}`);
      else if (event.type === "proposal")
        out(
          `${event.at} [POSITION PROPOSAL] #${event.ticket}: ${event.proposal.action} — ${event.proposal.reasons}`,
        );
      else if (event.type === "error") out(`${event.at} [POSITION ERROR] ${event.message}`);
    },
    evaluate: async (position) => {
      // Do not mistake a newer signal for the thesis of an existing ticket.
      const result = await analyze(positionEvalPrompt(position), new AbortController().signal);
      budget.record(result.usage);
      out(
        `[POSITION EVAL] #${position.ticket} ${position.symbol}: agents ${result.agents.length}, tokens ${result.usage.inputTokens}/${result.usage.outputTokens}`,
      );
      if (result.status !== "completed" || !FOREX_AGENT_NAMES.every((name) => result.agents.includes(name)))
        return null;
      return parsePositionProposal(result.answer);
    },
    budgetAvailable: () => !runner.paused && budget.check().allowed,
    evalMinutes: Math.max(15, Number(process.env.FOREX_POSITION_EVAL_MINUTES ?? 60) || 60),
  });
  const routes = uiOnly ? readModelConfig(configDir).models : undefined;
  if (uiOnly) runner.paused = true;
  const web = startWebServer(
    {
      ...(routes ? { uiOnlyRoutes: ["main", ...FOREX_AGENT_NAMES].map(role => ({
        role, model: routes[role] || "Chưa cấu hình", status: "BLOCKED" as const,
      })) } : {}),
      runner,
      worker: () => ({ lastPollAt, pollSeconds, usage: budget.snapshot(), events: recentEvents }),
      queue,
      controller,
      positions: () => positionManager.snapshot() as unknown as Record<string, unknown>[],
      signals: () => runner.recentSignals(),
      setModelConfig: (update) => applyModelConfig(deskDir, update, FOREX_AGENT_NAMES),
      agentNames: FOREX_AGENT_NAMES,
      hasApiKey: () => readModelConfig(deskDir).apiKey !== undefined,
    },
    out,
  );
  webPort = web.port;
  out(
    `Web desk: http://localhost:${webPort} | DEMO READ-ONLY | giao dịch: TẮT`,
  );

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    out("Stopping...");
    controller.setAutoEntry(false);
    controller.setAutoPositionManagement(false);
    queue.clear();
    runner.stop();
    web.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (uiOnly) {
    await new Promise<void>((done) => web.server.once("close", () => done()));
    return 0;
  }
  do {
    await runner.pollOnce();
    lastPollAt = new Date().toISOString();
    if (!args.has("--once")) {
      await positionManager
        .sync()
        .catch((e) => out(`[POSITION SYNC ERROR] ${e instanceof Error ? e.message : String(e)}`));
    }
    if (args.has("--once")) break;
    await new Promise((r) => setTimeout(r, pollSeconds * 1000));
  } while (!stopping);
  await runner.idle();
  if (args.has("--once")) web.close();
  return 0;
}

main()
  .then((code) => {
    mt5.close();
    process.exitCode = code;
  })
  .catch((error) => {
    out(`[FATAL] ${error instanceof Error ? error.message : String(error)}`);
    mt5.close();
    process.exitCode = 1;
  });
