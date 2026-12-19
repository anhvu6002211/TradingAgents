import { DEFAULT_LIMITS, MODEL, type Limits } from "../contracts/limits.js";
import type { ModelRoute } from "../contracts/model.js";
import type { AgentContext } from "../engine/delegation.js";
import { resolveContextWindow } from "../engine/factory.js";
import { serverModelLimits } from "../models/openai-compatible.js";
import type { ProviderDeps } from "../models/providers.js";
import { resolveForexRouting } from "./engine.js";
import type { ModelConfig } from "./model-config.js";

type Report = { window?: number; input?: number; output?: number };
const endpoint = (route: ModelRoute) => route.provider === "openai-compatible" ? route.baseURL.replace(/\/+$/, "") : "";

/** One cache per analyzer. Do not retain secrets or leak configured limits to other routes. */
export function deskModelResolver(deps: ProviderDeps = {}, now = Date.now) {
  const cache = new Map<string, { expires: number; pending: Promise<Report> }>();
  async function probe(route: ModelRoute): Promise<Report> {
    if (route.provider === "openai-compatible") {
      return (await serverModelLimits({ ...route, ...(deps.fetch ? { fetch: deps.fetch } : {}) })) ?? {};
    }
    const result = await resolveContextWindow(route, deps);
    return result.notice ? {} : result;
  }
  function metadata(route: ModelRoute) {
    const key = JSON.stringify([route.provider, endpoint(route), route.model, route.contextWindow ?? null]);
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.pending;
    const pending = probe(route).catch((): Report => ({}));
    cache.set(key, { expires: now() + 300_000, pending });
    return pending;
  }
  async function limitsFor(route: ModelRoute, output: Limits["output"]) {
    const reported = await metadata(route);
    const known = reported.window ?? route.contextWindow;
    const contextWindow = Math.min(known ?? MODEL.fallbackContextWindow, route.contextWindow ?? Infinity);
    const inputLimit = Math.min(contextWindow, reported.input ?? MODEL.fallbackContextWindow);
    const cap = Math.min(reported.output ?? MODEL.defaultOutputTokens, Math.floor(contextWindow / 4));
    if (cap < 1) throw new Error("Unusable model context limit");
    return {
      contextWindow, inputLimit,
      maxOutputTokens: Math.min(cap, output.stepTokens),
      finalOutputTokens: Math.min(cap, output.finalTokens),
      fallbackWindow: known === undefined,
      fallbackInput: reported.input === undefined,
    };
  }
  return async (base: ModelRoute, overrides: ModelConfig, limits = DEFAULT_LIMITS) => {
    const model = { ...base, model: overrides.models.main?.trim() || base.model };
    if (model.provider === "openai-compatible") {
      if (overrides.baseURL) model.baseURL = overrides.baseURL;
      if (overrides.apiKey) model.apiKey = overrides.apiKey;
    }
    if (model.model !== base.model || endpoint(model) !== endpoint(base)) delete model.contextWindow;
    // Validate all IDs before probing. Main and specialists use the same immutable route snapshot.
    const routing = resolveForexRouting({ model }, overrides.models);
    const [main, entries] = await Promise.all([
      limitsFor(model, limits.output),
      Promise.all([...routing.agentModels].map(async ([id, route]) =>
        [id, await limitsFor(route, limits.output)] as const)),
    ]);
    const agentContexts = new Map<string, AgentContext>(entries);
    return {
      model, main, routing, agentContexts,
      contextWindow: main.contextWindow,
      modelLimits: { input: main.inputLimit, output: main.maxOutputTokens },
    };
  };
}
