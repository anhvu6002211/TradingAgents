/**
 * The desk's local web page: http://localhost:8791
 *
 * Read-only by default. Only the dedicated live desk permits toggling new entries.
 *
 * The server listens on the loopback interface only, so it is not reachable from the network.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DeskEvent, ForexDeskRunner } from "./desk-runner.js";
import type { OrderQueue } from "./order-queue.js";
import { simulatorPage } from "./simulator-page.js";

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
  #markets h2 { margin: 0; color: inherit; }
  #markets button { background: #2a405a; color: #e6e9ee; font-weight: 600; font-size: 14px; min-height: 40px; }
  #markets button:disabled { opacity: .55; cursor: not-allowed; }
  #markets button:enabled:hover { filter: brightness(1.2); }
  #markets #analyze-now { margin-left: auto; background: #2867a7; color: white; }
  .market { display: grid; grid-template-columns: minmax(100px,1fr) 2fr 1.5fr auto; gap: 12px; align-items: center; padding: 12px 0; border-top: 1px solid #334050; font-variant-numeric: tabular-nums; }
  .market small { display: block; margin-top: 4px; }
  #markets, .market > * { min-width: 0; overflow-wrap: anywhere; }
  #analysis-feedback:not(:empty) { border-top: 1px solid #334050; padding-top: 10px; }
  @media(max-width: 650px) {
    main { grid-template-columns: minmax(0,1fr); }
    .market { grid-template-columns: minmax(0,1fr) auto; gap: 6px 12px; }
    .market button { grid-column: 2; grid-row: 1; }
    .market .result { text-align: right; }
    #markets #analyze-now { width: 100%; }
  }
  input { font: inherit; padding: 8px 10px; border: 1px solid #2a3442; border-radius: 8px; background: #10141a; color: #e6e9ee; }
</style>
</head>
<body>
<header>
  <h1>Bàn giao dịch Forex <span id="conn" class="muted"></span></h1>
  <div id="mode" class="muted"></div>
  <div id="worker" class="muted">Chỉ phân tích · Chờ nhịp đầu tiên</div>
  <button id="toggle">Tạm dừng</button>
  <button id="auto" style="background:#45505f;color:#e6e9ee">Tự động đặt lệnh: TẮT</button>
  <button id="auto-pm" style="background:#45505f;color:#e6e9ee">AI tự quản vị thế: TẮT</button>
  <button id="estop" style="background:#b03a3a;color:#fff">■ EMERGENCY STOP</button>
</header>
<main>
  <section id="markets" aria-labelledby="markets-title">
    <div class="row">
      <h2 id="markets-title">Phân tích thị trường</h2>
      <span class="muted" id="market-count"></span>
      <button id="analyze-now" disabled>Phân tích tất cả</button>
    </div>
    <p class="muted" id="analysis-note">Desk kiểm tra đủ H4/H1/M15 trước khi gọi AI cho từng mã.</p>
    <div id="market-list">Đang lấy danh sách mã…</div>
    <div id="analysis-feedback" class="muted" role="status"></div>
  </section>
  <section class="row" aria-label="Mô phỏng giao dịch">
    <a href="/simulator" target="_blank" rel="noopener noreferrer" style="color:#bfddfc;font-weight:600">Mở mô phỏng BTCUSDc ↗</a>
    <span class="muted">Tab riêng · Giá giả lập · Không gửi lệnh thật hay gọi AI</span>
  </section>
  <section id="positions">
    <h2>Vị thế đang mở (của desk)</h2>
    <p class="muted">Chỉ theo dõi tài khoản demo. Mọi thay đổi vị thế đều bị khóa.</p>
    <div id="positions-list" class="muted">Không có vị thế nào.</div>
  </section>
  <section>
    <h2>So sánh mục tiêu / rủi ro · chỉ tham khảo</h2>
    <p class="muted">Mỗi mã lấy tín hiệu mới nhất trong 10 tín hiệu gần đây, tối đa 60 phút. Tính theo TP gần nhất và SL đã cộng đệm. Thứ hạng không quyết định lệnh.</p>
    <div id="comparison" class="muted"></div>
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
const state = { paused: false, analyzing: false, pending: [], outcomes: [], signals: [], bridgeOk: null, auto: false, autoPm: false, managementAvailable: false, managementStatus: "", estop: false, tradingEnabled: false, positions: [], proposals: [] };
const $ = (id) => document.getElementById(id);

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(state.session ? {"X-Desk-Session":state.session} : {}) } } : undefined);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

async function poll() {
  try {
    const s = await api("/api/state");
    if (s.uiOnlyRoutes) { renderUiOnly(s.uiOnlyRoutes); return; }
    state.paused = s.paused; state.analyzing = s.analyzing; state.pending = s.pending; state.outcomes = s.outcomes;
    state.signals = s.signals ?? state.signals; state.bridgeOk = s.mt5Ok;
    if (state.session && state.session !== s.liveSession) { location.reload(); return; }
    state.session = s.liveSession;
    state.auto = s.autoTrade === true; state.tradingEnabled = s.tradingEnabled === true;
    state.liveLimits = s.liveLimits === true;
    state.managementAvailable = !!state.session && s.managementAvailable === true;
    state.managementStatus = s.managementStatus ?? "";
    if (state.session) {
      $('mc-save').closest('section').hidden = true;
      $('auto-pm').hidden = !state.managementAvailable;
      $('positions').querySelector('h2').textContent = 'Vị thế toàn tài khoản · LIVE';
      const liveP = $('positions').querySelector('p');
      liveP.textContent = [s.liveStatus, s.limitStatus].filter(Boolean).join(' · ');
      const mgmtStatus = document.createElement("span");
      mgmtStatus.className = "muted";
      mgmtStatus.textContent = state.managementStatus;
      liveP.append(document.createTextNode(" · "), mgmtStatus);
    }
    state.autoPm = s.autoPositionManagement === true; state.estop = s.emergencyStop === true;
    state.positions = s.positions ?? [];
    const w = s.worker;
    state.budgetBlocked = w?.usage?.limits?.maxRunsPerDay === 0;
    $('log').textContent = (w?.events ?? []).join('\\n');
    const age = Date.now() - Date.parse(w?.lastPollAt);
    const heartbeat = !Number.isFinite(age) ? 'Đang chờ' : age > (w.pollSeconds * 2 + 10) * 1000 ? 'Trễ nhịp' : 'Đang chạy';
    const spend = w?.usage?.cost;
    $('worker').textContent = (state.session ? 'LIVE · Tiền thật · tối đa 1% / 1 vị thế · ' : 'Chỉ phân tích · Worker: ') + heartbeat + (w?.lastPollAt ? ' · ' + new Date(w.lastPollAt).toLocaleTimeString('vi-VN') : '')
      + ' · API hôm nay (ước tính): ' + (Number.isFinite(spend) ? spend.toFixed(4) + ' ' + w.usage.limits.currency : 'chưa có giá');
    state.markets = s.markets ?? [];
    render();
  } catch {
    $("conn").textContent = "(mất kết nối với desk)";
    state.markets = [];
    $("comparison").textContent = "Mất kết nối với Desk";
    renderMarkets();
  }
}

function esc(x) {
  return String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Display only. Never sort or modify the original signal or order arrays.
function compareSignals(signals, now) {
  const seen = new Set();
  const ranked = [];
  for (const s of signals) {
    if (seen.has(s.symbol)) continue;
    seen.add(s.symbol);
    const age = now - Date.parse(s.at);
    const stop = s.riskEngine?.stressed_stop_price;
    const entry = s.ai?.entry;
    const targets = s.ai?.take_profit;
    if (!(age >= 0 && age < 3600000) || !["BUY","SELL"].includes(s.final) || s.riskEngine?.approved !== true ||
        !Number.isFinite(entry) || entry <= 0 || !Number.isFinite(stop) || stop <= 0 || !Array.isArray(targets) || !targets.length) continue;
    const sign = s.final === "BUY" ? 1 : -1;
    const loss = sign * (entry - stop);
    if (!(loss > 0) || !targets.every(t => Number.isFinite(t) && t > 0)) continue;
    const ratio = targets.reduce((min, tp) => Math.min(min, sign * (tp - entry)), Infinity) / loss;
    if (Number.isFinite(ratio) && ratio > 0) ranked.push({symbol:s.symbol, final:s.final + (s.ai?.order_type === 'LIMIT' ? ' LIMIT (đề xuất)' : ''), at:s.at, ratio});
  }
  return ranked.sort((a,b) => b.ratio - a.ratio || a.symbol.localeCompare(b.symbol));
}

function fmtSignal(s) {
  const kv = (k, v) => '<span class="kv">' + k + ' <b>' + esc(v ?? "—") + '</b></span>';
  const tp = s.ai && s.ai.take_profit && s.ai.take_profit.length ? s.ai.take_profit.join(", ") : null;
  const rr = compareSignals([s], Date.parse(s.at))[0]?.ratio;
  let html = '<div class="signal"><div class="row">'
    + '<span class="badge ' + esc(s.displayStatus || s.final) + '">' + esc(s.displayStatus || s.final) + '</span>'
    + '<b>' + esc(s.symbol) + (s.watchOnly ? ' · Chỉ phân tích' : '') + '</b>'
    + (s.ai?.order_type === 'LIMIT' ? kv('Đề xuất', s.ai.decision + ' LIMIT · xem trạng thái thực thi tại mục vị thế') : '')
    + kv("Entry", s.ai && s.ai.entry) + kv("SL", s.ai && s.ai.stop_loss) + kv("TP", tp)
    + kv("Volume (Risk Engine)", s.volume) + kv("R/R", rr?.toFixed(2)) + kv("ID", s.proposal_id)
    + kv("Chu kỳ", s.cycle_id)
    + kv("Luc", new Date(s.at).toLocaleTimeString("vi-VN"))
    + '<span class="actions">';
  html += '</span></div>';
  if (s.agentsConsulted?.length || s.missingAgents?.length) {
    html += '<details><summary>Chuyên gia hoàn thành: ' + esc(s.agentsConsulted?.length || 0) + '/8</summary>'
      + '<div>' + esc((s.agentsConsulted || []).join(' · ')) + '</div>'
      + (s.missingAgents?.length ? '<div>Thiếu: ' + esc(s.missingAgents.join(' · ')) + '</div>' : '') + '</details>';
  }
  if (s.reasons && s.reasons.length) html += '<div class="muted">' + esc(s.reasons.join(" • ")) + '</div>';
  if (s.displayStatus === 'WATCHLIST') for (const w of s.watchlist || []) {
    html += '<div class="muted">' + esc(w.kind + ' · ' + w.side + ' · M15 ' + w.as_of_utc + ' · Theo dõi ' + w.trigger + ' · Vô hiệu ' + w.invalidation + ' · SL tham khảo ' + w.stop) + '</div>';
  }
  return html + '</div>';
}

function renderUiOnly(routes) {
  $("mode").textContent = "UI ONLY · Astra BLOCKED · MT5 NOT CONNECTED · Trading OFF";
  $("conn").textContent = "MT5: NOT CONNECTED";
  $("worker").textContent = "Worker: NOT STARTED · API: BLOCKED · 0 VND · Risk Engine: chưa chạy";
  $("markets-title").textContent = "Main + 8 Agents · Cấu hình hiện tại";
  $("analysis-note").textContent = "Chưa có quyền kết nối. Không có dữ liệu giá hoặc tín hiệu. Giới hạn: 1% tổng rủi ro, tối đa 1 vị thế.";
  $("market-list").innerHTML = routes.map(r => '<div class="market"><b>' + esc(r.role) + '</b><div class="muted">' + esc(r.model) + '</div><div class="badge BLOCKED">BLOCKED</div></div>').join("");
  for (const id of ['toggle','auto','auto-pm','estop']) $(id).disabled = true;
  $('mc-save').closest('section').hidden = true;
  $('log').textContent = 'Chỉ giao diện local. Không polling MT5, không gọi model.';
  $("analyze-now").disabled = true;
  $("signals").textContent = "Không có tín hiệu — chưa kết nối MT5/Astra.";
  $("positions-list").textContent = "Không đọc vị thế — MT5 NOT CONNECTED.";
  $("comparison").textContent = "Không có dữ liệu để so sánh.";
  $("mc-save").disabled = true;
}

function render() {
  const t = $("toggle");
  t.textContent = state.paused ? "Tiếp tục (phân tích khi nến H1 mới đóng, ~mỗi tiếng)" : "Tạm dừng";
  t.classList.toggle("paused", state.paused);
  $("mode").textContent = state.analyzing ? "đang phân tích..." : state.paused ? "ĐANG TẠM DỪNG" : "tự động chạy";
  const valid = state.markets.filter((m) => !m.dataIssue).length;
  $("conn").textContent = "(MT5: " + valid + "/" + state.markets.length + " mã qua kiểm tra nhanh H1 và tick)";
  renderMarkets();
  const autoBtn = $("auto");
  autoBtn.textContent = "Tự động đặt lệnh: " + (state.auto ? "BẬT" : "TẮT");
  autoBtn.style.background = state.auto ? "#b07710" : "#45505f";
  autoBtn.style.color = state.auto ? "#fff" : "#e6e9ee";
  autoBtn.disabled = !state.tradingEnabled || state.estop || (!state.auto && state.paused);
  autoBtn.title = state.tradingEnabled
    ? "Bật/tắt: tự động đặt lệnh ngay khi có tín hiệu, không cần bấm xác nhận"
    : "Chỉ phân tích · không có quyền giao dịch";
  const pmBtn = $("auto-pm");
  pmBtn.textContent = "AI tự quản vị thế: " + (state.autoPm ? "BẬT" : "TẮT");
  pmBtn.style.background = state.autoPm ? "#b07710" : "#45505f";
  pmBtn.style.color = state.autoPm ? "#fff" : "#e6e9ee";
  pmBtn.disabled = !state.tradingEnabled || !state.managementAvailable || state.estop || (!state.autoPm && state.paused);
  const es = $("estop");
  es.textContent = state.estop ? "■ DỪNG KHẨN CẤP ĐANG KÍCH HOẠT — bấm để mở khóa" : "■ EMERGENCY STOP";
  es.style.background = state.estop ? "#f0a12d" : "#b03a3a";
  $("positions-list").innerHTML = state.positions.length
    ? state.positions.map((p) => {
        const k = (x, v) => '<span class="kv">' + x + ' <b>' + esc(v) + '</b></span>';
        const pr = p.lastProposal;
        return '<div class="signal"><div class="row">'
          + '<span class="badge ' + esc(p.direction) + '">' + esc(p.direction) + '</span>'
          + '<b>' + esc(p.symbol) + ' #' + esc(p.ticket) + '</b>'
          + k("Vol", p.volume) + k("Vào", p.open_price) + k("Giờ", p.current_price)
          + k("SL", p.stop_loss ?? "—") + k("TP", p.take_profit ?? "—")
          + k("L/L thả nổi", p.floating_profit)
          + k("Đánh giá gần nhất", p.lastEvaluatedAt ? new Date(p.lastEvaluatedAt).toLocaleTimeString("vi-VN") : "chưa")
          + '</span></div>'
          + (pr ? '<div class="muted">Đề xuất: <b>' + esc(pr.action) + '</b> — ' + esc(pr.reasons || "")
            + ' (tin cậy: ' + esc(pr.confidence) + ')' + '</div>' : '')
          + '</div>';
      }).join("")
    : "Không có vị thế nào.";
  const ranked = compareSignals(state.signals, Date.now());
  $("comparison").textContent = ranked.length
    ? ranked.map((r,i) => (i+1) + ". " + r.symbol + " · " + r.final + " · " + r.ratio.toFixed(2) + "R · " + new Date(r.at).toLocaleTimeString("vi-VN")).join("   |   ")
    : "Chưa có tín hiệu đủ dữ liệu để so sánh.";
  $("signals").innerHTML = state.signals.length ? state.signals.map(fmtSignal).join("") : "Chưa có tín hiệu.";
}

$("toggle").onclick = async () => {
  try { await api("/api/toggle", { paused: !state.paused }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

let requesting = false;
function renderMarkets() {
  const rows = state.markets;
  const active = rows.filter((m) => m.running).length;
  const ready = rows.filter((m) => !m.running && !m.dataIssue).length;
  const locked = requesting || state.paused || state.budgetBlocked;
  $("market-count").textContent = active + " đang chạy · " + ready + " có thể kiểm tra";
  $("analyze-now").disabled = locked || !ready;
  $("analyze-now").textContent = "Phân tích tất cả" + (ready ? " (" + ready + " mã)" : "");
  $("analysis-note").textContent = state.budgetBlocked ? "Chỉ theo dõi dữ liệu. AI đang khóa vì chưa có ngân sách cho chu kỳ."
    : state.paused ? "Desk đang tạm dừng. Bấm Tiếp tục để phân tích."
    : state.auto && state.tradingEnabled && !state.estop
      ? "⚠ Tự động đặt lệnh đang bật. Mỗi mã có thể tạo lệnh thật."
      : "Desk kiểm tra đủ H4/H1/M15 trước khi gọi AI cho từng mã.";
  const list = $("market-list");
  if (!rows.length) { list.textContent = "Chưa lấy được danh sách mã."; return; }
  if (list.children.length !== rows.length) {
    list.replaceChildren(...rows.map(() => {
      const row = document.createElement("div");
      row.className = "market";
      row.innerHTML = '<b></b><div class="muted"></div><div class="result"></div><button>Phân tích</button>';
      return row;
    }));
  }
  rows.forEach((m, i) => {
    const [name, status, result, button] = list.children[i].children;
    name.textContent = m.symbol + (m.watchOnly ? ' · Chỉ phân tích' : '');
    const staleHold = !m.running && !m.failed && !m.dataIssue && m.result?.displayStatus === "DATA_HOLD";
    const count = m.completed + "/" + m.total + " agent";
    const label = m.running ? (m.completed === m.total ? "Đang tổng hợp" : "Đang phân tích")
      : m.failed ? (m.failureReason || "Phân tích lỗi") : m.result ? (m.result.displayStatus === "DATA_HOLD" ? "Dữ liệu bị chặn" : "Đã xong") : m.dataIssue || "Sẵn sàng";
    status.textContent = staleHold ? "Báo giá hiện tại hợp lệ · Lượt trước: " + count
      : label + (m.running || m.result || m.failed ? " · " + count : "");
    if (m.dataIssue && m.dataIssue !== label) status.appendChild(document.createElement("small")).textContent = m.dataIssue;
    const lastReason = m.result?.dataReason;
    if (lastReason && m.dataIssue !== "DATA_HOLD: " + lastReason)
      status.appendChild(document.createElement("small")).textContent = "Lần phân tích trước: " + lastReason;
    if (m.feeIssue) status.appendChild(document.createElement("small")).textContent = m.feeIssue;
    result.textContent = "—";
    if (m.dataIssue || m.failed) {
      result.textContent = m.failed ? 'AI_ERROR' : m.dataIssue && !m.dataIssue.startsWith('BLOCKED:') ? 'DATA_HOLD' : 'BLOCKED';
    } else if (m.result) {
      const badge = document.createElement("span");
      badge.className = "badge " + (m.result.displayStatus || m.result.final);
      badge.textContent = (staleHold ? "Lượt trước: " : "") + (m.result.displayStatus || m.result.final);
      result.replaceChildren(badge);
      result.appendChild(document.createElement("small")).textContent = new Date(m.result.at).toLocaleTimeString("vi-VN")
        + (m.result.duplicate ? " · Trùng, không gửi lại" : "");
    }
    button.disabled = locked || m.running || !!m.dataIssue;
    button.setAttribute("aria-label", "Phân tích " + m.symbol);
    button.onclick = () => requestAnalysis({ symbol: m.symbol });
  });
}

async function requestAnalysis(target) {
  if (requesting || state.paused) return;
  if (state.tradingEnabled && state.auto && !state.estop &&
      !confirm("Tự động đặt lệnh đang bật. Phân tích " + (target.symbol || "tất cả mã sẵn sàng") + " có thể tạo lệnh thật. Tiếp tục?")) return;
  requesting = true;
  renderMarkets();
  const feedback = $("analysis-feedback");
  feedback.textContent = "Đang gửi yêu cầu…";
  try {
    const r = await api("/api/analyze-now", target);
    const info = r.started ? ["Đã khởi chạy: " + r.symbols.join(", ")] : ["Không có mã nào được khởi chạy"];
    if (r.skipped.length) info.push("Bỏ qua: " + r.skipped.map((s) => s.symbol + " (" + s.reason + ")").join(", "));
    feedback.textContent = info.join(" · ");
  } catch (e) { feedback.textContent = "Lỗi: " + e.message; }
  await poll();
  requesting = false;
  renderMarkets();
}
$("analyze-now").onclick = () => requestAnalysis({ all: true });

$("auto").onclick = async () => {
  const next = !state.auto;
  const msg = next
    ? "BẬT giao dịch TIỀN THẬT? Tín hiệu mới đủ 8/8, SL/TP và kiểm tra rủi ro sẽ được gửi không hỏi lại. Tối đa 1 vị thế hoặc 1 lệnh chờ, rủi ro ước tính ≤ 1%." + (state.liveLimits ? " Bao gồm cả MARKET và LIMIT thật. LIMIT có thể khớp trong 60 phút dù Desk đã dừng hoặc Auto đã tắt." : "")
    : "Tắt Auto? Không gửi lệnh mới, không hủy lệnh đã gửi hoặc đóng vị thế.";
  if (!confirm(msg)) return;
  try { await api("/api/auto-trade", { auto: next }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

$("estop").onclick = async () => {
  const next = !state.estop;
  const msg = next
    ? "KÍCH HOẠT EMERGENCY STOP? Mọi đường đặt/sửa/đóng lệnh sẽ bị khóa ngay lập tức (cả backend)."
    : "MỞ KHÓA emergency stop? Cho phép giao dịch trở lại (các công tắc tự động vẫn đang TẮT).";
  if (!confirm(msg)) return;
  try { await api("/api/emergency-stop", { stop: next }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

$("auto-pm").onclick = async () => {
  const next = !state.autoPm;
  const msg = next
    ? "BẬT AI tự quản vị thế trên tài khoản THẬT? Desk sẽ TỰ THỰC HIỆN trên vị thế đang mở: đặt/sửa TP thật cả hai chiều, siết SL, chốt 50% một lần khi đạt ≥ 1R nếu hợp lệ, và đóng toàn bộ kể cả khi đang lỗ. Chỉ áp dụng khi vị thế có kế hoạch quản lý. Hoạt động độc lập với Tự động đặt lệnh. Không thể hoàn tác." + (state.liveLimits ? " AI cũng có thể hủy sớm lệnh LIMIT chưa khớp của Desk." : "")
    : "Tắt AI tự quản vị thế? Thao tác tự động tiếp theo sẽ dừng; thao tác đã thực hiện không thể hoàn tác.";
  if (!confirm(msg)) return;
  try { await api("/api/position-mgmt", { on: next }); } catch (e) { alert("Lỗi: " + e.message); }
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
  uiOnlyRoutes?: { role: string; model: string; status: "BLOCKED" }[];
  runner: ForexDeskRunner;
  worker?: () => { lastPollAt: string | null; pollSeconds: number; usage: unknown; events: string[] };
  queue: Pick<OrderQueue, "snapshot" | "dismiss" | "clear">;
  live?: { session: string; status(): string; blocked(): boolean; managementStatus?(): string; limitStatus?(): string; liveLimits?: boolean };
  controller: {
    snapshot(): { autoEntry: boolean; autoPositionManagement: boolean; emergencyStop: boolean };
    setAutoEntry(on: boolean): boolean;
    setAutoPositionManagement(on: boolean): boolean;
    setEmergencyStop(on: boolean): boolean;
  };
  positions: () => Record<string, unknown>[];
  /** The newest signals to show, newest first (the web layer caps the list). */
  signals: () => DeskEvent[];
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
  if (deps.live) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; connect-src 'self'");
    const host = req.headers.host;
    if (!host || !["127.0.0.1:8795", "localhost:8795"].includes(host) || (req.method === "POST" &&
        (req.headers.origin !== `http://${host}` || req.headers["x-desk-session"] !== deps.live.session ||
         !["/api/auto-trade", "/api/emergency-stop", "/api/toggle", "/api/analyze-now", "/api/position-mgmt"].includes(url.pathname)))) {
      res.writeHead(403).end("Local live Desk session required");
      return;
    }
  }
  if (deps.uiOnlyRoutes) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET") {
      res.writeHead(403).end("UI only: controls locked");
      return;
    }
  }
  if (
    req.method === "POST" &&
    (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json" ||
      (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`))
  ) {
    res.writeHead(403).end("Same-origin JSON required");
    return;
  }
  if (req.method === "GET" && url.pathname === "/simulator") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(simulatorPage);
    return;
  }
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    const snapshot = deps.queue.snapshot();
    const markets = deps.runner.analysisStatus();
    const state = {
      uiOnlyRoutes: deps.uiOnlyRoutes,
      liveSession: deps.live?.session, liveStatus: deps.live?.status(), limitStatus: deps.live?.limitStatus?.(),
      liveLimits: deps.live?.liveLimits === true,
      managementAvailable: !!deps.live?.managementStatus,
      managementStatus: deps.live?.managementStatus?.(),
      worker: deps.worker?.(),
      paused: deps.runner.paused,
      analyzing: deps.runner.analyzing,
      markets,
      mt5Ok: markets.some((market) => !market.dataIssue),
      tradingEnabled: snapshot.tradingEnabled,
      autoTrade: snapshot.autoTrade,
      autoPositionManagement: deps.controller.snapshot().autoPositionManagement,
      emergencyStop: deps.controller.snapshot().emergencyStop,
      positions: deps.positions(),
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
    if (typeof body?.paused !== 'boolean') { res.writeHead(400).end(); return; }
    if (deps.live && body.paused) {
      deps.controller.setAutoEntry(false);
      deps.controller.setAutoPositionManagement(false);
    }
    deps.runner.paused = body.paused;
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ paused: deps.runner.paused }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/analyze-now") {
    // A missing or malformed target must never turn a single click into a batch.
    const body = await readBody(req).catch(() => null);
    const target = body && typeof body === "object" && Object.keys(body).length === 1 ? body : null;
    if (target && "all" in target && target.all === true) {
      res
        .writeHead(200, { "content-type": "application/json; charset=utf-8" })
        .end(JSON.stringify(deps.runner.analyzeNow({ all: true })));
      return;
    }
    if (!target || !("symbol" in target) || typeof target.symbol !== "string" || !target.symbol.trim()) {
      res
        .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
        .end("Hãy chọn mã hoặc phân tích tất cả.");
      return;
    }
    const result = deps.runner.analyzeNow({ symbol: target.symbol });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(result));
    return;
  }
  if (deps.live?.managementStatus && req.method === 'POST' && url.pathname === '/api/position-mgmt') {
    const body = await readBody(req) as { on?: boolean };
    if (typeof body?.on !== 'boolean' || Object.keys(body).length !== 1) { res.writeHead(400).end(); return; }
    if (body.on && (deps.runner.paused || deps.live.blocked() || deps.controller.snapshot().emergencyStop)) {
      res.writeHead(409).end('Kiểm tra MT5, Algo Trading và trạng thái Desk.');
      return;
    }
    const on = deps.controller.setAutoPositionManagement(body.on);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ on }));
    return;
  }
  if (deps.live && req.method === "POST" && url.pathname === "/api/auto-trade") {
    const body = await readBody(req) as { auto?: boolean };
    if (typeof body?.auto !== 'boolean' || Object.keys(body).length !== 1) { res.writeHead(400).end(); return; }
    if (body.auto && (deps.runner.paused || deps.live.blocked() || deps.controller.snapshot().emergencyStop)) {
      res.writeHead(409).end("Kiểm tra MT5, quyền Algo Trading, trạng thái Desk và dừng khẩn cấp.");
      return;
    }
    const auto = deps.controller.setAutoEntry(body.auto);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ auto }));
    return;
  }
  if (req.method === "POST" && ["/api/confirm", "/api/auto-trade", "/api/position-mgmt"].includes(url.pathname)) {
    res.writeHead(403).end("Analysis only: trading and automation are disabled");
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/emergency-stop") {
    const body = (await readBody(req)) as { stop?: boolean };
    if (typeof body?.stop !== "boolean") {
      res.writeHead(400).end("Explicit emergency stop state required");
      return;
    }
    const active = deps.controller.setEmergencyStop(body.stop);
    if (active) deps.queue.clear();
    log(`web: EMERGENCY STOP ${active ? "ACTIVE — all execution locked" : "cleared"}`);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ emergencyStop: active }));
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
