import { readFileSync, writeFileSync } from "node:fs";

const creds = JSON.parse(readFileSync(joinHome("credentials.json"), "utf8"));
function joinHome(name) {
  return process.env.USERPROFILE + "/.tauric/tradingagents/" + name;
}

const res = await fetch("https://api.vilao.ai/v1/models", {
  headers: { Authorization: `Bearer ${creds.model}` },
});
const list = await res.json();
const m = list.data[0];
console.log("subscribed model id:", m.id);

const chat = await fetch("https://api.vilao.ai/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${creds.model}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: m.id, messages: [{ role: "user", content: "say ok" }], max_tokens: 10 }),
});
const out = await chat.json();
console.log("chat status:", chat.status);
console.log("chat response:", JSON.stringify(out).slice(0, 500));

// Persist the exact id for the config step.
writeFileSync(new URL("./vilao-model-id.txt", import.meta.url), m.id);
