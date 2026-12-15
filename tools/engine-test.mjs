import { loadSettings } from "../dist/config/index.js";
import { resolveContextWindow } from "../dist/engine/factory.js";
import { createEngine } from "../dist/engine/factory.js";
import { resolvePaths } from "../dist/config/index.js";

const paths = resolvePaths();
const settings = await loadSettings(process.env, { paths });
console.log("model:", settings.model.provider, JSON.stringify(settings.model.model));
const context = await resolveContextWindow(settings.model, { chatgptAuthPath: paths.chatgptAuth });
console.log("context:", context.window);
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
  if (envelope.event.type === "agent.failed") console.log("AGENT FAILED:", JSON.stringify(envelope.event.error).slice(0, 300));
}
const outcome = await turn.outcome;
console.log("status:", outcome.status, "| answer:", JSON.stringify(outcome.answer.slice(0, 100)));
console.log("error:", outcome.error ? JSON.stringify(outcome.error).slice(0, 300) : "none");
process.exit(0);
