/**
 * Per-agent model overrides and API credentials, editable at runtime from the web page.
 *
 * `model-config.json` (in the desk data dir) maps agent names to model ids on the session's
 * endpoint, plus an optional endpoint and API key. The key is kept in memory only — it is written
 * nowhere and echoed nowhere; the web page shows only whether one is set.
 *
 * Shape:
 * {
 *   "baseURL": "https://api.vilao.ai/v1",       optional; else the start-up endpoint stays
 *   "apiKey":  "...",                           write-only from the web; never sent back
 *   "models": { "main": "spd/", "fx-trend-analyst": "occ/", ... }
 * }
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentFile } from "../agents/agent-file.js";

/** The agent names a model can be set for: the desk's eight specialists plus the main agent. */
export const CONFIGURABLE_AGENTS = ["main"] as const;

export type ModelConfig = {
  baseURL?: string;
  /** In memory only; never persisted back to disk and never returned by the web API. */
  apiKey?: string;
  models: Record<string, string>;
};

const CONFIG_FILE = "model-config.json";

export function readModelConfig(deskDir: string): ModelConfig {
  const path = join(deskDir, CONFIG_FILE);
  try {
    if (!existsSync(path)) return { models: {} };
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ModelConfig>;
    // The key lives in memory only: a file that somehow holds one is dropped, not kept.
    return {
      ...(raw.baseURL ? { baseURL: raw.baseURL } : {}),
      models: raw.models && typeof raw.models === "object" ? { ...raw.models } : {},
    };
  } catch {
    return { models: {} };
  }
}

/** Applies an update from the web page; returns the problem, if any. The key is not echoed back. */
export function applyModelConfig(
  deskDir: string,
  update: { baseURL?: string; apiKey?: string; models?: Record<string, string> },
  validAgents: readonly string[],
): { ok: boolean; problem?: string } {
  const models: Record<string, string> = {};
  for (const [name, model] of Object.entries(update.models ?? {})) {
    const trimmed = String(model).trim();
    if (!trimmed) continue;
    if (name !== "main" && !validAgents.includes(name))
      return { ok: false, problem: `agent không rõ: ${name}` };
    if (!/^[\w .@/-]+$/.test(trimmed)) return { ok: false, problem: `model không hợp lệ: ${trimmed}` };
    models[name] = trimmed;
  }
  const current = readModelConfig(deskDir);
  const next: ModelConfig = {
    ...(update.baseURL?.trim()
      ? { baseURL: update.baseURL.trim() }
      : current.baseURL
        ? { baseURL: current.baseURL }
        : {}),
    models: { ...current.models, ...models },
  };
  // Empty string models delete an override.
  for (const name of Object.keys(models)) if (!models[name]) delete next.models[name];
  if (update.apiKey !== undefined) {
    if (update.apiKey.trim()) current.apiKey = update.apiKey.trim();
    else delete current.apiKey;
  }
  const path = join(deskDir, CONFIG_FILE);
  const { apiKey: _kept, ...persisted } = next;
  writeFileSync(path, JSON.stringify(persisted, null, 2));
  return { ok: true };
}

/** The models an agent list runs on after the overrides, keyed by agent name. */
export function agentModelOverrides(
  config: ModelConfig,
  agents: readonly AgentFile[],
): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const agent of agents) {
    const override = config.models[agent.name];
    if (override) overrides[agent.name] = override;
    else if (agent.model) overrides[agent.name] = agent.model;
  }
  if (config.models.main) overrides.main = config.models.main;
  return overrides;
}
