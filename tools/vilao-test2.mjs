import { readFileSync } from "node:fs";

const creds = JSON.parse(
  readFileSync(process.env.USERPROFILE + "/.tauric/tradingagents/credentials.json", "utf8"),
);
const id = readFileSync(new URL("./vilao-model-id.txt", import.meta.url), "utf8").trim();

// Mimic the app: tools + larger payload.
const body = {
  model: id,
  messages: [
    { role: "system", content: "You are a trading desk. ".repeat(200) },
    { role: "user", content: "Say OK." },
  ],
  tools: [
    {
      type: "function",
      function: {
        name: "mt5_get_market_snapshot",
        description: "Get the MT5 market snapshot for a symbol.",
        parameters: { type: "object", properties: { symbol: { type: "string" } } },
      },
    },
  ],
  max_tokens: 100,
};
const chat = await fetch("https://api.vilao.ai/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${creds.model}`, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const out = await chat.json();
console.log("status:", chat.status);
console.log(JSON.stringify(out).slice(0, 400));
