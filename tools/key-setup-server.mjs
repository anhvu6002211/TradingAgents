/**
 * Local key setup page (localhost only). Run:
 *
 *   node tools/key-setup-server.mjs
 *
 * Then open http://127.0.0.1:8899 in a browser, pick a provider, paste the key,
 * and it writes ~/.tauric/tradingagents/credentials.json and config.json — the
 * same files the Forex desk (and its eight agents) read at startup.
 *
 * Binds to 127.0.0.1 only, never writes the key into a log, and serves nothing
 * but this page.
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PORT = 8899;
const HOST = "127.0.0.1";
const HOME_DIR = join(homedir(), ".tauric", "tradingagents");
const CREDENTIALS_FILE = join(HOME_DIR, "credentials.json");
const CONFIG_FILE = join(HOME_DIR, "config.json");

const PROVIDERS = [
  { id: "openai-compatible", label: "OpenAI-compatible server (OpenRouter, vLLM, ...)", keyField: "model", keyVars: "TRADINGAGENTS_MODEL_API_KEY" },
  { id: "anthropic", label: "Anthropic", keyField: "anthropic", keyVars: "ANTHROPIC_API_KEY" },
  { id: "openai", label: "OpenAI", keyField: "openai", keyVars: "OPENAI_API_KEY" },
  { id: "google", label: "Google Gemini", keyField: "google", keyVars: "GEMINI_API_KEY" },
  { id: "deepseek", label: "DeepSeek", keyField: "deepseek", keyVars: "DEEPSEEK_API_KEY" },
  { id: "openrouter", label: "OpenRouter (hosted)", keyField: "openrouter", keyVars: "OPENROUTER_API_KEY" },
];

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function mask(value) {
  if (!value) return null;
  return `${value.slice(0, 6)}…${value.slice(-4)} (${value.length} chars)`;
}

const PAGE = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TradingAgents — thêm key</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; max-width: 640px; margin: 0 auto; padding: 2rem 1rem; }
  h1 { font-size: 1.3rem; }
  label { display: block; margin: 1rem 0 .25rem; font-weight: 600; }
  select, input, button { font: inherit; padding: .5rem; border-radius: 6px; border: 1px solid #8886; background: canvas; color: canvastext; width: 100%; box-sizing: border-box; }
  button { margin-top: 1.5rem; cursor: pointer; background: #2563eb; color: #fff; border: none; }
  #status { margin-top: 1rem; padding: .75rem; border-radius: 6px; display: none; }
  .ok { background: #dcfce7; color: #14532d; }
  .err { background: #fee2e2; color: #7f1d1d; }
  .note { color: #888; font-size: .85rem; }
  code { background: #8882; padding: .1rem .3rem; border-radius: 4px; }
</style>
</head>
<body>
<h1>TradingAgents — thêm key cho 8 agents</h1>
<p class="note">Cả 8 agents dùng chung một model/key này. Trang chỉ chạy trên máy bạn (127.0.0.1) và ghi vào <code>${CREDENTIALS_FILE}</code>.</p>
<form id="f">
  <label for="provider">Provider</label>
  <select id="provider">${PROVIDERS.map((p) => `<option value="${p.id}">${p.label}</option>`).join("")}</select>
  <label for="model">Model (ví dụ: anthropic/claude-sonnet-4-5 hoặc tên model theo server)</label>
  <input id="model" placeholder="provider/model-id" autocomplete="off">
  <label for="baseURL" style="display:none">Base URL (chỉ dành cho OpenAI-compatible)</label>
  <input id="baseURL" placeholder="https://openrouter.ai/api/v1" style="display:none" autocomplete="off">
  <label for="key">API key</label>
  <input id="key" type="password" placeholder="sk-..." autocomplete="off">
  <button>Lưu key</button>
</form>
<div id="status"></div>
<h2>Hiện trạng</h2>
<pre id="current">Đang tải…</pre>
<script>
  const providerEl = document.getElementById("provider");
  const baseURLLabel = baseURL.previousElementSibling;
  function toggleBase() {
    const on = providerEl.value === "openai-compatible";
    baseURL.style.display = on ? "" : "none";
    baseURLLabel.style.display = on ? "" : "none";
  }
  providerEl.addEventListener("change", toggleBase);
  toggleBase();

  const statusEl = document.getElementById("status");
  const currentEl = document.getElementById("current");
  function show(text, ok) {
    statusEl.textContent = text;
    statusEl.className = ok ? "ok" : "err";
    statusEl.style.display = "block";
  }
  async function refresh() {
    const r = await fetch("/current");
    const j = await r.json();
    currentEl.textContent = JSON.stringify(j, null, 2);
  }
  document.getElementById("f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = {
      provider: providerEl.value,
      model: document.getElementById("model").value.trim(),
      baseURL: document.getElementById("baseURL").value.trim(),
      key: document.getElementById("key").value,
    };
    if (!body.model) return show("Nhập model trước đã.", false);
    if (!body.key) return show("Nhập key trước đã.", false);
    const r = await fetch("/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    show(j.ok ? "Đã lưu! Chạy lại desk: node dist/forex/desk-main.js --analyze-now" : "Lỗi: " + (j.error || "?"), j.ok);
    if (j.ok) document.getElementById("key").value = "";
    refresh();
  });
  refresh();
</script>
</body>
</html>`;

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE.replace("${CREDENTIALS_FILE}", CREDENTIALS_FILE));
    return;
  }
  if (req.method === "GET" && req.url === "/current") {
    const creds = readJson(CREDENTIALS_FILE);
    const config = readJson(CONFIG_FILE);
    const masked = {};
    for (const p of PROVIDERS) {
      if (creds[p.keyField]) masked[p.id] = mask(creds[p.keyField]);
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ config, keys: masked, files: { credentials: CREDENTIALS_FILE, config: CONFIG_FILE } }));
    return;
  }
  if (req.method === "POST" && req.url === "/save") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 64_000) req.destroy();
    });
    req.on("end", () => {
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        res.writeHead(400).end(JSON.stringify({ ok: false, error: "bad json" }));
        return;
      }
      const provider = PROVIDERS.find((p) => p.id === data.provider);
      const key = typeof data.key === "string" ? data.key.trim() : "";
      const model = typeof data.model === "string" ? data.model.trim() : "";
      if (!provider || !key || /[\r\n]/.test(key) || key.length < 8) {
        res.writeHead(400).end(JSON.stringify({ ok: false, error: "provider/key không hợp lệ" }));
        return;
      }
      if (provider.id === "openai-compatible" && data.baseURL && !/^https?:\/\//.test(data.baseURL)) {
        res.writeHead(400).end(JSON.stringify({ ok: false, error: "baseURL phải là http(s)" }));
        return;
      }
      mkdirSync(HOME_DIR, { recursive: true });
      // Keep the other stored keys.
      const creds = readJson(CREDENTIALS_FILE);
      creds[provider.keyField] = key;
      if (provider.id === "openai-compatible") {
        if (data.baseURL) creds.modelEndpoint = data.baseURL;
      }
      try {
        writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
      } catch (error) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: String(error) }));
        return;
      }
      // config.json: choose the model, and the server's baseURL when applicable.
      const config = readJson(CONFIG_FILE);
      const providerBlock = config.providers?.[provider.id] ?? {};
      if (provider.id === "openai-compatible" && data.baseURL) providerBlock.baseURL = data.baseURL;
      config.providers = { ...config.providers, [provider.id]: providerBlock };
      // Model naming: the config file wants a single "provider/model" string (parseChoice in settings.ts).
      const bare = model.replace(new RegExp(`^(${provider.id}|openai-compatible)/`), "");
      config.model =
        provider.id === "openai-compatible" ? `openai-compatible/${bare}` : `${provider.id}/${bare}`;
      try {
        writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
      } catch (error) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: String(error) }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, credentials: CREDENTIALS_FILE, config: CONFIG_FILE }));
    });
    return;
  }
  res.writeHead(404).end("not found");
});

if (!existsSync(HOME_DIR)) mkdirSync(HOME_DIR, { recursive: true });
server.listen(PORT, HOST, () => {
  console.log(`Key setup: http://${HOST}:${PORT}  (Ctrl+C to stop)`);
});
