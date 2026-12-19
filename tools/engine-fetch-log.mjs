import { readFileSync } from "node:fs";
import { loadSettings, resolvePaths } from "../dist/config/index.js";
import { resolveContextWindow, createEngine } from "../dist/engine/factory.js";

// Log the exact HTTP request the engine makes: wrap globalThis.fetch.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes("vilao")) {
    console.log("FETCH:", u);
    if (init?.headers) {
      const h = init.headers;
      const auth = h.get ? h.get("authorization") : h["authorization"] ?? h["Authorization"];
      console.log("AUTH header:", auth ? auth.slice(0, 14) + "...(len " + auth.length + ")" : "MISSING");
    }
    if (init?.body) {
      const body = typeof init.body === "string" ? init.body : await init.body;
      try {
        const parsed = JSON.parse(body);
        console.log("BODY model:", JSON.stringify(parsed.model), "| keys:", Object.keys(parsed).join(","));
      } catch {
        console.log("BODY (unparsed), length:", body.length);
      }
    }
  }
  return originalFetch(url, init);
};

const paths = resolvePaths();
const settings = await loadSettings(process.env, { paths });
const context = await resolveContextWindow(settings.model, { chatgptAuthPath: paths.chatgptAuth });
const engine = createEngine({
  model: settings.model,
  limits: settings.limits,
  version: "1.0.2",
  contextWindow: context.window,
  secrets: settings.keys,
  asks: false,
});
const turn = engine.ask("Say OK and nothing else.", { signal: new AbortController().signal });
for await (const envelope of turn.events) {
  if (envelope.event.type === "agent.failed")
    console.log("AGENT FAILED:", JSON.stringify(envelope.event.error).slice(0, 200));
}
const outcome = await turn.outcome;
console.log("status:", outcome.status, "| answer:", JSON.stringify(outcome.answer.slice(0, 60)));
process.exit(0);
