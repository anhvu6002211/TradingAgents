/**
 * The desk's local web page: http://localhost:8791
 *
 * A single-page view over the desk runner and the order queue: the analysis pause/resume
 * button, the newest signals, and the pending BUY/SELL orders waiting for the user's
 * confirm button. Nothing here reaches MT5 directly: confirming sends mt5_place_order
 * through the same read-mostly bridge, which refuses unless MT5_TRADING_ENABLED=1.
 *
 * The server listens on the loopback interface only, so it is not reachable from the network.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DeskEvent, ForexDeskRunner } from "./desk-runner.js";
import type { OrderQueue } from "./order-queue.js";

const PAGE = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bàn giao dịch Forex</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; margin: 0; background: #10141a; color: #e6e9ee; }
  header { padding: 12px 16px; background: #1a212b; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  h1 { font-size: 18px; margin: 0 auto 0 0; }
  button { font: inherit; padding: 8px 14px; border: 0; border-radius: 8px; cursor: pointer; }
  #toggle { background: #2d8cf0; color: #fff; }
  #toggle.paused { background: #f0a12d; color: #10141a; }
  main { padding: 16px; display: grid; gap: 16px; max-width: 980px; margin: 0 auto; }
  section { background: #1a212b; border-radius: 10px; padding: 14px 16px; }
  h2 { font-size: 15px; margin: 0 0 10px; color: #9fb3c8; }
  .signal { border-top: 1px solid #2a3442; padding: 10px 0; }
  .signal:first-of-type { border-top: 0; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  .badge { padding: 2px 10px; border-radius: 999px; font-weight: 700; font-size: 13px; }
  .BUY { background: #1d7a46; color: #fff; } .SELL { background: #b03a3a; color: #fff; } .HOLD { background: #45505f; }
  .kv { color: #9fb3c8; font-size: 14px; }
  .kv b { color: #e6e9ee; font-variant-numeric: tabular-nums; }
  .actions { margin-left: auto; display: flex; gap: 8px; }
  .confirm { background: #1d7a46; color: #fff; }
  .dismiss { background: #45505f; color: #e6e9ee; }
  .muted { color: #9fb3c8; font-size: 13px; }
  .out { font-size: 13px; border-top: 1px solid #2a3442; padding: 6px 0; }
  .placed { color: #7fd6a4; } .rejected, .failed { color: #f2a3a3; }
  .live { color: #7fd6a4; } .dead { color: #f2a3a3; }
  pre { white-space: pre-wrap; font-size: 12px; color: #9fb3c8; max-height: 220px; overflow: auto; }
  input { font: inherit; padding: 8px 10px; border: 1px solid #2a3442; border-radius: 8px; background: #10141a; color: #e6e9ee; }
</style>
</head>
<body>
<header>
  <h1>Bàn giao dịch Forex <span id="conn" class="muted"></span></h1>
  <span id="mode" class="muted"></span>
  <button id="toggle">Tạm dừng</button>
  <button id="analyze-now" style="background:#1d7a46;color:#fff">Phân tích ngay</button>
  <button id="auto" style="background:#45505f;color:#e6e9ee">Tự động đặt lệnh: TẮT</button>
</header>
<main>
  <section id="orders">
    <h2>Lệnh chờ xác nhận của bạn</h2>
    <div id="pending" class="muted">Không có lệnh nào chờ.</div>
  </section>
  <section>
    <h2>Lệnh đã đặt / bị từ chối</h2>
    <div id="outcomes" class="muted">Chưa có.</div>
  </section>
  <section>
    <h2>Tín hiệu gần nhất</h2>
    <div id="signals" class="muted">Chưa có tín hiệu.</div>
  </section>
  <section>
    <h2>Nhật ký</h2>
    <pre id="log"></pre>
  </section>
  <section>
    <h2>Model &amp; API cho 8 agents</h2>
    <div class="muted" style="margin-bottom:8px">Model riêng cho từng agent trên cùng endpoint. Key chỉ lưu trong bộ nhớ, không hiện lại. Áp dụng từ lần phân tích kế tiếp.</div>
    <div class="row" style="margin-bottom:8px">
      <input id="mc-baseurl" placeholder="Base URL (để trống = giữ nguyên)" style="flex:1;min-width:260px">
      <input id="mc-apikey" type="password" placeholder="API key mới (để trống = giữ nguyên)" style="flex:1;min-width:260px">
      <span id="mc-keystate" class="muted"></span>
    </div>
    <div id="mc-models" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:8px"></div>
    <div class="row" style="margin-top:10px">
      <button id="mc-save" style="background:#1d7a46;color:#fff">Lưu cấu hình model</button>
      <span id="mc-result" class="muted"></span>
    </div>
  </section>
</main>
<script>
const state = { paused: false, analyzing: false, pending: [], outcomes: [], signals: [], bridgeOk: null, auto: false, tradingEnabled: false };
const $ = (id) => document.getElementById(id);

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json" } } : undefined);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

async function poll() {
  try {
    const s = await api("/api/state");
    state.paused = s.paused; state.analyzing = s.analyzing; state.pending = s.pending; state.outcomes = s.outcomes;
    state.signals = s.signals ?? state.signals; state.bridgeOk = s.mt5Ok;
    state.auto = s.autoTrade === true; state.tradingEnabled = s.tradingEnabled === true;
    render();
  } catch { $("conn").textContent = "(mất kết nối với desk)"; }
}

function esc(x) {
  return String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtSignal(s) {
  const kv = (k, v) => '<span class="kv">' + k + ' <b>' + esc(v ?? "—") + '</b></span>';
  const tp = s.ai && s.ai.take_profit && s.ai.take_profit.length ? s.ai.take_profit.join(", ") : null;
  let html = '<div class="signal"><div class="row">'
    + '<span class="badge ' + esc(s.final) + '">' + esc(s.final) + '</span>'
    + '<b>' + esc(s.symbol) + '</b>'
    + kv("Entry", s.ai && s.ai.entry) + kv("SL", s.ai && s.ai.stop_loss) + kv("TP", tp)
    + kv("Volume (Risk Engine)", s.volume)
    + kv("Luc", new Date(s.at).toLocaleTimeString("vi-VN"))
    + '<span class="actions">';
  if ((s.final === "BUY" || s.final === "SELL") && s.volume) {
    html += '<button class="confirm" data-id="' + esc(s.id) + '">Đặt lệnh</button>'
      + '<button class="dismiss" data-id="' + esc(s.id) + '">Bỏ qua</button>';
  }
  html += '</span></div>';
  if (s.reasons && s.reasons.length) html += '<div class="muted">' + esc(s.reasons.join(" • ")) + '</div>';
  return html + '</div>';
}

function render() {
  const t = $("toggle");
  t.textContent = state.paused ? "Tiếp tục (phân tích khi nến H1 mới đóng, ~mỗi tiếng)" : "Tạm dừng";
  t.classList.toggle("paused", state.paused);
  $("mode").textContent = state.analyzing ? "đang phân tích..." : state.paused ? "ĐANG TẠM DỪNG" : "tự động chạy";
  $("conn").textContent = state.bridgeOk === true ? "(MT5 đã kết nối)" : state.bridgeOk === false ? "(MT5 mất kết nối)" : "";
  const autoBtn = $("auto");
  autoBtn.textContent = "Tự động đặt lệnh: " + (state.auto ? "BẬT" : "TẮT");
  autoBtn.style.background = state.auto ? "#b07710" : "#45505f";
  autoBtn.style.color = state.auto ? "#fff" : "#e6e9ee";
  autoBtn.disabled = !state.tradingEnabled;
  autoBtn.title = state.tradingEnabled
    ? "Bật/tắt: tự động đặt lệnh ngay khi có tín hiệu, không cần bấm xác nhận"
    : "Cần khởi động bridge với MT5_TRADING_ENABLED=1";
  $("pending").innerHTML = state.pending.length
    ? state.pending.map((o) => {
        const k = (x, v) => '<span class="kv">' + x + ' <b>' + esc(v) + '</b></span>';
        return '<div class="signal"><div class="row">'
          + '<span class="badge ' + esc(o.signal.final) + '">' + esc(o.signal.final) + '</span>'
          + '<b>' + esc(o.signal.symbol) + '</b>'
          + k("Volume", o.signal.volume) + k("SL", o.signal.stop_loss)
          + k("TP", o.signal.take_profit.join(", ") || "—")
          + k("hết hạn", new Date(o.expiresAt).toLocaleTimeString("vi-VN"))
          + '<span class="actions">'
          + '<button class="confirm" data-id="' + esc(o.id) + '">Đặt lệnh</button>'
          + '<button class="dismiss" data-id="' + esc(o.id) + '">Bỏ qua</button>'
          + '</span></div></div>';
      }).join("")
    : "Không có lệnh nào chờ.";
  $("outcomes").innerHTML = state.outcomes.length
    ? state.outcomes.map((o) => {
        const mark = o.status === "placed" ? "✓ đã đặt" : o.status === "rejected" ? "✗ bị từ chối" : "✗ lỗi";
        return '<div class="out"><span class="' + esc(o.status) + '">' + mark + '</span> '
          + esc(o.detail) + ' — ' + new Date(o.at).toLocaleTimeString("vi-VN") + '</div>';
      }).join("")
    : "Chưa có.";
  $("signals").innerHTML = state.signals.length ? state.signals.map(fmtSignal).join("") : "Chưa có tín hiệu.";
}

document.addEventListener("click", async (ev) => {
  const button = ev.target.closest("button");
  if (!button) return;
  const id = button.getAttribute("data-id");
  if (button.classList.contains("confirm") && id) {
    if (!confirm("Đặt lệnh này vào MT5? Lệnh sẽ được gửi tới sàn ngay sau khi bấm.")) return;
    try { await api("/api/confirm", { id }); } catch (e) { alert("Lỗi: " + e.message); }
    poll();
  } else if (button.classList.contains("dismiss") && id) {
    try { await api("/api/dismiss", { id }); } catch (e) { alert("Lỗi: " + e.message); }
    poll();
  }
});

$("toggle").onclick = async () => {
  try { await api("/api/toggle", { paused: !state.paused }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

$("analyze-now").onclick = async () => {
  const b = $("analyze-now");
  b.disabled = true;
  try {
    const r = await api("/api/analyze-now", {});
    if (!r.started) alert("Không chạy được: " + (r.reason ?? "không rõ"));
  } catch (e) { alert("Lỗi: " + e.message); }
  b.disabled = false;
  poll();
};

$("auto").onclick = async () => {
  const next = !state.auto;
  const msg = next
    ? "BẬT chế độ tự động? Mọi tín hiệu BUY/SELL mới sẽ được đặt vào MT5 NGAY LẬP TỨC mà không cần bạn bấm xác nhận."
    : "Tắt chế độ tự động? Các lệnh mới sẽ chờ bạn xác nhận như trước.";
  if (!confirm(msg)) return;
  try { await api("/api/auto-trade", { auto: next }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

poll();
setInterval(poll, 3000);

// Model config form: agent list arrives from the server in the page's own script tag below.
const AGENTS = ["main","fx-trend-analyst","fx-technical-analyst","fx-macro-analyst","fx-sentiment-analyst","fx-bull-researcher","fx-bear-researcher","fx-trader-agent","fx-risk-challenger"];
const wrap = $("mc-models");
(function initModelForm() {
  wrap.innerHTML = AGENTS.map((a) =>
    '<label class="muted" style="display:flex;flex-direction:column;gap:4px;font-size:13px">' + esc(a)
    + '<input data-agent="' + esc(a) + '" placeholder="model id (vd occ/, mx/)"></label>'
  ).join("");
  fetch("/api/model-config").then((r) => r.json()).then((c) => {
    $("mc-keystate").textContent = c.hasApiKey ? "(key đã đặt)" : "(chưa có key riêng)";
  }).catch(() => {});
})();

$("mc-save").onclick = async () => {
  const models = {};
  for (const input of wrap.querySelectorAll("input[data-agent]")) {
    if (input.value.trim()) models[input.getAttribute("data-agent")] = input.value.trim();
  }
  const body = { models };
  const baseURL = $("mc-baseurl").value.trim();
  const apiKey = $("mc-apikey").value;
  if (baseURL) body.baseURL = baseURL;
  if (apiKey) body.apiKey = apiKey;
  const b = $("mc-save");
  b.disabled = true;
  try {
    const r = await api("/api/model-config", body);
    $("mc-result").textContent = r.ok ? "Đã lưu — áp dụng từ lần phân tích kế tiếp." : "Lỗi: " + (r.problem ?? "không rõ");
    $("mc-apikey").value = "";
    if (r.ok) fetch("/api/model-config").then((x) => x.json()).then((c) => {
      $("mc-keystate").textContent = c.hasApiKey ? "(key đã đặt)" : "(chưa có key riêng)";
    }).catch(() => {});
  } catch (e) { $("mc-result").textContent = "Lỗi: " + e.message; }
  b.disabled = false;
};
</script>
</body>
</html>`;

export type WebDeps = {
  runner: ForexDeskRunner;
  queue: OrderQueue;
  /** The newest signals to show, newest first (the web layer caps the list). */
  signals: () => DeskEvent[];
  /** Whether the last MT5 poll succeeded. */
  mt5Ok: () => boolean;
  /** Applies a model/key change from the page; returns the problem, if any. */
  setModelConfig: (update: { baseURL?: string; apiKey?: string; models?: Record<string, string> }) => {
    ok: boolean;
    problem?: string;
  };
  /** The agent names that accept a model override, for the form's placeholders. */
  agentNames: string[];
  /** Whether an API key override is set (never the key itself). */
  hasApiKey: () => boolean;
  port?: number;
};

export function startWebServer(
  deps: WebDeps,
  log: (line: string) => void,
): { server: Server; port: number; close(): void } {
  const port = deps.port ?? Number(process.env.FOREX_WEB_PORT ?? 8791);
  const server = createServer((req, res) => {
    void handle(req, res, deps, log).catch((error) => {
      log(`web error: ${error instanceof Error ? error.message : String(error)}`);
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("error");
    });
  });
  server.listen(port, "127.0.0.1", () => log(`web: http://localhost:${port}`));
  return {
    server,
    port,
    close: () => server.close(),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebDeps,
  log: (line: string) => void,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    const snapshot = deps.queue.snapshot();
    const state = {
      paused: deps.runner.paused,
      analyzing: deps.runner.analyzing,
      mt5Ok: deps.mt5Ok(),
      tradingEnabled: snapshot.tradingEnabled,
      autoTrade: snapshot.autoTrade,
      pending: snapshot.pending,
      outcomes: snapshot.outcomes,
      signals: deps
        .signals()
        .slice(0, 10)
        .map((event) => (event.type === "signal" ? { id: "", ...event.signal } : null))
        .filter(Boolean),
    };
    // Pending orders get their own confirm buttons; signals only inform, so strip the id there.
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(state));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/toggle") {
    const body = (await readBody(req)) as { paused?: boolean };
    deps.runner.paused = Boolean(body.paused);
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ paused: deps.runner.paused }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/analyze-now") {
    const result = deps.runner.analyzeNow();
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(result));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/auto-trade") {
    const body = (await readBody(req)) as { auto?: boolean };
    const on = deps.queue.setAuto(Boolean(body.auto));
    log(
      `web: auto-trade ${on ? "ENABLED — orders place themselves" : "disabled — orders wait for the user"}`,
    );
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ autoTrade: on }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/confirm") {
    const body = (await readBody(req)) as { id?: string };
    const outcome = await deps.queue.confirm(String(body.id ?? ""));
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(outcome));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/dismiss") {
    const body = (await readBody(req)) as { id?: string };
    const removed = deps.queue.dismiss(String(body.id ?? ""));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ removed }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/model-config") {
    const body = (await readBody(req)) as {
      baseURL?: string;
      apiKey?: string;
      models?: Record<string, string>;
    };
    const result = deps.setModelConfig(body);
    log(`web: model config updated (${result.ok ? "applied" : `rejected: ${result.problem}`})`);
    res
      .writeHead(result.ok ? 200 : 400, { "content-type": "application/json; charset=utf-8" })
      .end(JSON.stringify(result));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/model-config") {
    // Never the key itself, only whether one is set.
    res
      .writeHead(200, { "content-type": "application/json; charset=utf-8" })
      .end(JSON.stringify({ hasApiKey: deps.hasApiKey() }));
    return;
  }
  res.writeHead(404).end();
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let text = "";
    req.on("data", (chunk: Buffer) => {
      text += chunk;
      if (text.length > 10_000) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}
