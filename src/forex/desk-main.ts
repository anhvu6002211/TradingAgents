/**
 * Forex desk entry point (read-only). Build with `npm run build`, then:
 *
 *   node dist/forex/desk-main.js --check        MT5 connection + data check, no AI call
 *   node dist/forex/desk-main.js --once         one MT5 poll (AI only if --analyze-now)
 *   node dist/forex/desk-main.js                Balanced loop: poll MT5, AI only on new H1 close
 *   node dist/forex/desk-main.js --analyze-now  also run one desk analysis right away
 *
 * No command here can place, modify or close an order.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadSettings, resolvePaths } from "../config/index.js";
import type { ModelRoute } from "../contracts/model.js";
import { VERSION } from "../contracts/product.js";
import { resolveContextWindow } from "../engine/factory.js";
import { AiBudgetGuard, budgetLimitsFromEnv } from "./ai-budget.js";
import { BALANCED_POLICY_DEFAULTS } from "./balanced-policy.js";
import { createForexCatalog, FOREX_AGENT_NAMES } from "./catalog.js";
import { type AnalysisResult, type DeskEvent, type DeskSignal, ForexDeskRunner } from "./desk-runner.js";
import { createForexMt5Engine } from "./engine.js";
import { applyModelConfig, readModelConfig } from "./model-config.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { OrderQueue } from "./order-queue.js";
import { startWebServer } from "./web.js";

/** The catalog's default model id for an agent, when it names one. */
function defaultAgentModel(name: string): string | undefined {
  return createForexCatalog().agents.find((a) => a.name === name)?.model;
}

type Json = Record<string, unknown>;

const args = new Set(process.argv.slice(2));
const deskDir = resolve(process.env.FOREX_DESK_DIR?.trim() || ".forex-desk");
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
  onLog: (line) => appendFileSync(join(deskDir, "bridge.log"), `${stamp()} ${line}\n`),
});

async function check(): Promise<number> {
  const health = (await mt5.callTool("mt5_health_check", {})) as Json;
  if (health.connected !== true) {
    out(`[FAIL] MT5 not connected: ${String(health.error)}`);
    return 1;
  }
  const account = health.account as Json;
  out(
    `[OK] MT5 connected | broker ${account.broker} | server ${account.server} | currency ${account.currency} | type ${String(account.account_type).toUpperCase()}`,
  );
  const snap = (await mt5.callTool("mt5_get_account_snapshot", {})) as Json;
  out(
    `     balance ${snap.balance} equity ${snap.equity} margin ${snap.margin} free ${snap.margin_free} level ${snap.margin_level_pct}`,
  );
  const positions = (await mt5.callTool("mt5_get_open_positions", {})) as Json;
  out(
    `[OK] open positions ${positions.count}, known risk ${positions.total_known_risk}, unknown ${positions.unknown_risk_count}`,
  );
  for (const warning of (positions.warnings as string[]) ?? []) out(`     [WARN] ${warning}`);
  let ok = true;
  for (const symbol of symbols) {
    try {
      const m = (await mt5.callTool("mt5_get_market_snapshot", { symbol })) as Json;
      const tick = m.tick as Json;
      out(
        `[${m.analysis_allowed ? "OK" : "HOLD"}] ${symbol} bid ${tick.bid} ask ${tick.ask} spread ${tick.spread_points} pts tick ${tick.time_utc}`,
      );
      for (const [tf, data] of Object.entries(m.timeframes as Record<string, Json>)) {
        const q = data.quality as Json;
        out(
          `     ${tf}: ${q.closed_count} closed candles, last close ${q.last_closed_close_utc}, valid ${q.valid}, stale ${q.stale}`,
        );
      }
      for (const reason of (m.hold_reasons as string[]) ?? []) out(`     [HOLD] ${reason}`);
    } catch (error) {
      ok = false;
      out(`[FAIL] ${symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return ok ? 0 : 1;
}

async function buildAnalyzer(): Promise<(prompt: string, signal: AbortSignal) => Promise<AnalysisResult>> {
  const paths = resolvePaths();
  const settings = await loadSettings(process.env, { paths });
  if (!settings.model) {
    throw new Error(
      `No AI model configured (${settings.problems.join("; ") || "set TRADINGAGENTS_BASE_URL, TRADINGAGENTS_MODEL and TRADINGAGENTS_MODEL_API_KEY"}).`,
    );
  }
  const model = settings.model;
  const context = await resolveContextWindow(model, { chatgptAuthPath: paths.chatgptAuth });
  out(
    `AI model: ${model.provider}/${model.model} (context ${context.window} tokens). No other provider is used as fallback.`,
  );
  return async (prompt, signal) => {
    // A fresh engine per run: no stale market data carried over from an earlier analysis. Per-agent
    // model overrides and credentials are re-read here, so the web page's changes apply next run.
    const overrides = readModelConfig(deskDir);
    const withOverride = (id: string): ModelRoute => {
      const route: ModelRoute = { ...model, model: id };
      if (overrides.baseURL && route.provider === "openai-compatible") route.baseURL = overrides.baseURL;
      if (overrides.apiKey && route.provider === "openai-compatible") route.apiKey = overrides.apiKey;
      return route;
    };
    const agentModels = new Map<string, ModelRoute>();
    for (const name of FOREX_AGENT_NAMES) {
      const id = overrides.models[name] ?? defaultAgentModel(name);
      if (id) agentModels.set(id, withOverride(id));
    }
    const mainOverride = overrides.models.main;
    const runModel = mainOverride ? withOverride(mainOverride) : model;
    const { engine } = createForexMt5Engine(
      {
        model: runModel,
        limits: settings.limits,
        version: VERSION,
        contextWindow: context.window,
        modelLimits: {
          ...(context.input ? { input: context.input } : {}),
          ...(context.output ? { output: context.output } : {}),
        },
        secrets: settings.keys,
        chatgptAuthPath: paths.chatgptAuth,
        asks: false,
        agentModels,
      },
      { mt5 },
    );
    const turn = engine.ask(prompt, { signal });
    const agents = new Set<string>();
    /** Run id -> agent name, so completion events (which carry no name) resolve back. */
    const runs = new Map<string, string>();
    for await (const envelope of turn.events) {
      const event = envelope.event;
      if (event.type === "agent.started" && event.agent !== "main") {
        if (envelope.run) runs.set(envelope.run, event.agent);
        out(`  - agent started: ${event.label ?? event.agent} [model ${event.model}]`);
      }
      // Only a finished agent counts as consulted: a started one may have failed before reporting.
      const runAgent = envelope.run ? runs.get(envelope.run) : undefined;
      if ((event.type === "agent.completed" || event.type === "agent.capped") && runAgent) {
        agents.add(runAgent);
      }
      if (event.type === "agent.failed") {
        if (runAgent) agents.delete(runAgent);
        out(`  - agent FAILED: ${runAgent ?? "unknown"}: ${event.error?.message ?? ""}`);
      }
    }
    const outcome = await turn.outcome;
    if (outcome.status !== "completed" && outcome.error)
      out(`  [AI ERROR] ${outcome.error.message ?? JSON.stringify(outcome.error)}`);
    return { answer: outcome.answer, usage: outcome.usage, agents: [...agents], status: outcome.status };
  };
}

function report(event: DeskEvent): void {
  if (event.type !== "poll") appendJsonl("events.jsonl", event);
  switch (event.type) {
    case "poll":
      return;
    case "data-hold":
      out(`${event.at} [HOLD] ${event.symbol}: ${event.reasons.join("; ")}`);
      return;
    case "data-ok":
      out(`${event.at} [DATA OK] ${event.symbol}`);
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
      out(
        `\n${event.at} ===== ${s.symbol} SIGNAL (for your review only; nothing was sent to the broker) =====`,
      );
      out(`FINAL: ${s.final}${s.volume !== null ? ` | Risk Engine volume ${s.volume} lot` : ""}`);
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
  out(`Forex desk (READ-ONLY) | symbols ${symbols.join(", ")} | poll ${pollSeconds}s | data dir ${deskDir}`);
  if (args.has("--check")) return check();

  const budget = new AiBudgetGuard(budgetLimitsFromEnv(), join(deskDir, "ai-budget.json"));
  const b = budget.snapshot();
  out(
    `AI budget today: ${b.runs}/${b.limits.maxRunsPerDay} runs, ${b.inputTokens + b.outputTokens}/${b.limits.maxTokensPerDay} tokens, cost ${b.cost ?? "not priced"}`,
  );
  const analyze = await buildAnalyzer();
  // Trading is armed only when the bridge says so: its mt5_place_order raises unless
  // MT5_TRADING_ENABLED=1, and this flag mirrors that decision on this side too.
  const tradingEnabled = process.env.MT5_TRADING_ENABLED?.trim() === "1";
  const queue = new OrderQueue(mt5, () => tradingEnabled);
  let lastPollOk = false;
  let webPort = Number(process.env.FOREX_WEB_PORT ?? 8791);
  const runner = new ForexDeskRunner({
    mt5,
    analyze,
    budget,
    emit: async (event) => {
      if (event.type === "signal") {
        const s = event.signal as DeskSignal;
        const queued = await queue.offer({
          at: s.at,
          symbol: s.symbol,
          final: s.final,
          entry: s.ai?.entry,
          stop_loss: s.ai?.stop_loss,
          take_profit: s.ai?.take_profit,
          volume: s.volume,
        });
        if (queued && !queue.autoTrade)
          out(
            `${event.at} [ORDER WAITING] ${s.final} ${s.symbol}: confirm at http://localhost:${webPort} within 1 hour`,
          );
        else if (queued)
          out(
            `${event.at} [AUTO TRADE] ${s.final} ${s.symbol}: auto mode placed the order without confirmation`,
          );
      }
      if (event.type === "data-ok" || event.type === "baseline") lastPollOk = true;
      if (event.type === "data-hold" || event.type === "error") lastPollOk = false;
      report(event);
    },
    symbols,
    requiredAgents: FOREX_AGENT_NAMES,
    gate: {
      cooldownMs:
        Number(process.env.FOREX_COOLDOWN_MINUTES ?? 60) * 60_000 || BALANCED_POLICY_DEFAULTS.cooldownMs,
      maxCallsPerUtcDay: Number(
        process.env.FOREX_MAX_RUNS_PER_SYMBOL_PER_DAY ?? BALANCED_POLICY_DEFAULTS.maxCallsPerUtcDay,
      ),
    },
    analyzeOnStart: args.has("--analyze-now"),
  });
  const web = startWebServer(
    {
      runner,
      queue,
      signals: () => runner.recentSignals(),
      mt5Ok: () => lastPollOk,
      setModelConfig: (update) => applyModelConfig(deskDir, update, FOREX_AGENT_NAMES),
      agentNames: FOREX_AGENT_NAMES,
      hasApiKey: () => readModelConfig(deskDir).apiKey !== undefined,
    },
    out,
  );
  webPort = web.port;
  out(
    `Web desk: http://localhost:${webPort} (chi may nay) | dat lenh: ${tradingEnabled ? "BAT (MT5_TRADING_ENABLED=1)" : "TAT (thieu MT5_TRADING_ENABLED=1)"}`,
  );

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    out("Stopping...");
    runner.stop();
    web.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  do {
    await runner.pollOnce();
    if (args.has("--once")) break;
    await new Promise((r) => setTimeout(r, pollSeconds * 1000));
  } while (!stopping);
  await runner.idle();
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
