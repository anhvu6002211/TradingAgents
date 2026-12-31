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
  #full-title { margin: 0; }
  #full-panel .row + .row, #full-panel p { margin: 10px 0 0; }
  #full-panel p:empty { display: none; }
  #full-panel button, #full-choice { background:#354659; color:#e6e9ee; min-height:40px; }
  #full-choice { flex:1 1 240px; min-width:0; max-width:100%; font:inherit; border:1px solid #829ab4; border-radius:6px; padding:6px; }
  #full-panel #full-save:enabled { background:#2867a7; color:white; }
  #full-panel :disabled { opacity:.6; cursor:not-allowed; }
  #markets h2 { margin: 0; color: inherit; }
  #markets button { background: #2a405a; color: #e6e9ee; font-weight: 600; font-size: 14px; min-height: 40px; }
  #markets button:disabled { opacity: .55; cursor: not-allowed; }
  #markets button:enabled:hover { filter: brightness(1.2); }
  #markets #analyze-now { margin-left: auto; background: #2867a7; color: white; }
  .market { display: grid; grid-template-columns: minmax(100px,1fr) 2fr 1.5fr auto; gap: 12px; align-items: center; padding: 12px 0; border-top: 1px solid #334050; font-variant-numeric: tabular-nums; }
  .market small { display: block; margin-top: 4px; }
  #markets, .market > * { min-width: 0; overflow-wrap: anywhere; }
  #analysis-feedback:not(:empty) { border-top: 1px solid #334050; padding-top: 10px; }
  main { max-width: 1160px; grid-template-columns: minmax(0,1fr); }
  section { min-width: 0; overflow-wrap: anywhere; }
  .stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr)); gap:12px; font-variant-numeric:tabular-nums; }
  .stats b { display:block; font-size:17px; color:#e6e9ee; margin:4px 0; }
  .scroll { overflow:auto; max-width:100%; margin-top:10px; }
  table { width:100%; border-collapse:collapse; font-size:13px; font-variant-numeric:tabular-nums; }
  th,td { white-space:nowrap; padding:9px 10px; text-align:right; border-bottom:1px solid #334050; }
  th { color:#bfddfc; font-weight:600; }
  th:first-child,td:first-child { position:sticky; left:0; text-align:left; background:#1a212b; }
  tbody tr:hover td { background:#233142; }
  summary { cursor:pointer; padding:6px 0; font-weight:600; }
  #research { border:1px dashed #829ab4; }
  #research input { min-width:0; max-width:100%; box-sizing:border-box; }
  #research h3 { font-size:14px; margin:20px 0 4px; }
  #research button, #research select { background:#354659; color:#e6e9ee; }
  #research select { font:inherit; border:1px solid #829ab4; border-radius:6px; padding:6px; max-width:100%; }
  #research button:disabled { opacity:.55; cursor:not-allowed; }
  #report-detail label:not([hidden]) { display:grid; gap:4px; max-width:100%; }
  #report-page { margin-right:auto; }
  #report-rows { margin-bottom:12px; }
  #mc-models { grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr)) !important; }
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
  <h1>Bàn giao dịch Forex <span id="conn" class="muted" role="status">Đang kết nối…</span></h1>
  <div id="mode" class="muted"></div>
  <div id="worker" class="muted">Chờ trạng thái từ Desk</div>
  <button id="toggle" disabled>Tạm dừng</button>
  <button id="auto" disabled style="background:#45505f;color:#e6e9ee">Tự động đặt lệnh: —</button>
  <button id="auto-pm" disabled style="background:#45505f;color:#e6e9ee">AI tự quản vị thế: —</button>
  <button id="estop" style="background:#b03a3a;color:#fff">■ EMERGENCY STOP</button>
</header>
<main>
  <section id="full-panel" aria-labelledby="full-title" hidden>
    <div class="row">
      <h2 id="full-title">Full 8/8 · Main và 8 chuyên gia</h2>
      <span>Đang dùng: <strong id="full-current"></strong></span>
    </div>
    <div class="row">
      <button id="full-refresh" type="button" disabled>Tải model từ ViLao</button>
      <label for="full-choice">Model chung</label>
      <select id="full-choice" disabled aria-describedby="full-note"></select>
      <button id="full-save" type="button" disabled aria-describedby="full-note">Áp dụng cho cả nhóm</button>
    </div>
    <p id="full-note" class="muted" role="status"></p>
    <p id="full-result" role="status"></p>
  </section>
  <section id="markets" aria-labelledby="markets-title">
    <div class="row">
      <h2 id="markets-title">Phân tích thị trường</h2>
      <span class="muted" id="market-count"></span>
      <button id="analyze-now" disabled>Phân tích tất cả</button>
    </div>
    <p class="muted" id="analysis-note">Desk kiểm tra đủ H4/H1/M15 trước khi gọi AI cho từng mã.</p>
    <div id="market-list">Đang lấy danh sách mã…</div>
    <div id="analysis-feedback" class="muted" role="status"></div>
    <details open>
      <summary>Main và 8 chuyên gia · lượt gần nhất từng mã</summary>
      <div id="team" class="scroll" tabindex="0" role="region" aria-label="Tiến độ chuyên gia">Chờ dữ liệu.</div>
      <small class="muted">Thời gian từ lúc bắt đầu phân tích đến khi có kết quả, hoặc đến lần cập nhật gần nhất nếu đang chạy. Token theo từng lượt, không phải tổng ngày. Dấu — là chưa có số liệu. Xong = đã báo cáo, không đồng nghĩa với phê duyệt.</small>
    </details>
  </section>
  <section aria-labelledby="usage-title">
    <h2 id="usage-title">Ngân sách AI · ngày UTC</h2>
    <div id="usage" class="stats muted">Chờ dữ liệu.</div>
  </section>
  <section id="hold-diagnostics" aria-labelledby="hold-diagnostics-title">
    <h2 id="hold-diagnostics-title">HOLD Diagnostics · truy vết chu kỳ</h2>
    <div id="hold-diagnostics-summary" class="stats muted">Chưa có diagnostic record.</div>
    <div id="hold-diagnostics-reasons" class="muted"></div>
    <details><summary>Chu kỳ gần nhất</summary><div id="hold-diagnostics-cycles" class="scroll"></div></details>
  </section>
  <section class="row" aria-label="Mô phỏng giao dịch">
    <a href="/simulator" target="_blank" rel="noopener noreferrer" style="color:#bfddfc;font-weight:600">Mở mô phỏng BTCUSDc ↗</a>
    <span class="muted">Tab riêng · Giá giả lập · Không gửi lệnh thật hay gọi AI</span>
  </section>
  <section id="positions">
    <h2>Vị thế đang mở (của desk)</h2>
    <p class="muted">Đang chờ xác nhận chế độ hoạt động.</p>
    <div id="positions-list" class="muted">Chưa có dữ liệu vị thế.</div>
    <div id="manual-advice" hidden></div>
  </section>
  <section>
    <div id="capital-panel" hidden>
      <h2>Quản lý vốn · chỉ cảnh báo</h2>
      <div id="capital-status" style="white-space:pre-line;line-height:1.55;overflow-wrap:anywhere;font-variant-numeric:tabular-nums">Chưa đủ dữ liệu</div>
      <p class="muted">Lãi/lỗ đã ghi nhận so với số dư đầu kỳ UTC, tuần từ thứ Hai. Chuỗi lệnh đã đóng trong 30 ngày. Đỉnh equity tính từ lúc mở Desk, có thể chịu ảnh hưởng nạp/rút. R theo khoảng cách từ giá khớp đến SL ban đầu, chưa trừ chi phí.</p>
      <p class="muted">Mốc tham khảo: lỗ ngày 3% · tuần 6% · giảm từ đỉnh 10% · thua 2 lệnh: nghỉ 2 giờ, 3 lệnh: nghỉ hết ngày. Không tự khóa, đóng lệnh hay dời SL theo các mốc này.</p>
    </div>
    <h2>R/R ròng ước tính · chỉ tham khảo</h2>
    <p class="muted">Mỗi mã lấy tín hiệu mới nhất trong 10 tín hiệu gần đây, tối đa 60 phút. Chỉ xếp hạng R/R dương. Ước tính tuyến tính theo TP gần nhất và SL, tính cả spread, trượt giá và phí hai chiều, chưa tính swap. Thứ hạng không quyết định lệnh.</p>
    <div id="comparison" class="muted"></div>
    <div id="frames" class="scroll" tabindex="0" role="region" aria-label="Nến đã đóng và phá vỡ theo tín hiệu"></div>
  </section>
  <section>
    <h2>Tín hiệu gần nhất</h2>
    <div id="signals" class="muted">Chưa có tín hiệu.</div>
  </section>
  <section id="desk-updates" aria-labelledby="updates-title" hidden>
    <h2 id="updates-title">Cập nhật · Desk 8795</h2>
    <div id="release-panel" hidden>
      <h3>Smart Update V3 · Phân tích, chuyên gia và giao diện</h3>
      <p id="release-version"></p>
      <div class="row">
        <button type="button" id="release-check" disabled>Kiểm tra gói</button>
        <button type="button" id="release-install" disabled>Cài và mở lại</button>
        <button type="button" id="release-preserve" disabled>Cài và giữ vị thế</button>
        <button type="button" id="release-restore" disabled>Khôi phục gói</button>
        <button type="button" id="release-cancel" disabled>Hủy chờ</button>
      </div>
      <p id="release-status" role="status"></p>
      <p id="release-lock" class="muted"></p>
      <p class="muted">Chỉ dùng gói đã kiểm thử trên máy. Khi mở lại, Desk tạm dừng, cả hai chế độ tự động tắt và mô hình trở về mặc định.</p>
      <h3>Giao diện và bộ lọc · Không mở lại Desk</h3>
    </div>
    <p id="update-version"></p>
    <div class="row">
      <button type="button" id="update-check" disabled>Kiểm tra</button>
      <button type="button" id="update-apply" disabled>Cập nhật ngay</button>
      <button type="button" id="update-queue" disabled>Khi rảnh</button>
      <button type="button" id="update-cancel" disabled>Hủy chờ</button>
      <button type="button" id="update-restore" disabled>Khôi phục</button>
    </div>
    <p id="update-status" role="status"></p>
    <p id="update-lock" class="muted"></p>
    <p class="muted">Chỉ đọc bản cục bộ: giao diện và bộ lọc Scanner. Không thay mã giao dịch. Khôi phục chỉ áp dụng trong phiên này.</p>
  </section>
  <section id="shadow" aria-labelledby="shadow-title" hidden>
    <h2 id="shadow-title">Market Scanner V3 · Chỉ theo dõi</h2>
    <p id="shadow-status" role="status"></p>
    <p id="shadow-description" class="muted">Quét mỗi giờ nếu 5 mã đều HOLD. Tối đa 3 ứng viên mới, không đặt lệnh. Các mốc là biến động sau phí giả định (bp), không phải PnL.</p>
    <div id="shadow-rows" class="scroll" tabindex="0" role="region" aria-label="Các lượt theo dõi gần nhất"></div>
    <details id="shadow-intelligence" hidden>
      <summary>V3.1.1 · Vì sao từng mã bị loại?</summary>
      <p id="shadow-summary"></p>
      <p class="muted" id="shadow-freshness"></p>
      <div id="shadow-diagnostics" class="scroll" tabindex="0" role="region" aria-label="Chi tiết lượt quét hiện tại"></div>
    </details>
    <details id="shadow-replay-panel" hidden>
      <summary>Đánh giá lại các cơ hội bị loại · 1 / 4 / 8 giờ</summary>
      <p class="muted">Chỉ mã bổ sung có mẫu V3 và hướng xác định. Đã tính spread và phí giả định. Không mô phỏng SL/TP hay khớp lệnh. Đơn vị bp (100 bp = 1%).</p>
      <label>Trượt giá giả định cả lượt (bp) <select id="replay-slip"><option value="0">0 · không cộng thêm</option><option value="1">1</option><option value="3">3</option><option value="5">5</option></select></label>
      <p id="replay-stats" aria-live="polite"></p>
      <div id="shadow-replay" class="scroll" tabindex="0" role="region" aria-label="Biến động giả định của các mẫu bị loại"></div>
    </details>
  </section>
  <section id="scanner" aria-labelledby="scanner-title">
    <h2 id="scanner-title">Market Scanner · Ngoại tuyến</h2>
    <p class="muted">Chỉ xem tệp trên máy. Không quét MT5 trực tiếp, không gửi yêu cầu AI hay đặt lệnh.</p>
    <div class="row"><label for="scanner-file">Mở JSON Scanner</label>
      <input id="scanner-file" style="min-width:0;max-width:100%" type="file" accept=".json,application/json">
      <button id="scanner-reset" type="button">Đóng</button></div>
    <p class="muted" id="scanner-note" role="status">Chọn danh sách theo dõi hoặc báo cáo V1/V3 đã hoàn tất.</p>
    <div id="scanner-options" hidden><div class="row">
      <label>Chi phí <select id="scanner-cost"><option value="primary_25">Spread + 25% trung vị</option><option value="spread_only">Chỉ spread</option><option value="stress_100">Spread + 100% trung vị</option></select></label>
      <label>Nhóm <select id="scanner-group"><option value="extra_when_five_hold">Bổ sung khi 5 mã HOLD</option><option value="five">5 mã cũ</option><option value="wide">Toàn bộ danh mục</option></select></label>
    </div></div>
    <div class="scroll" tabindex="0" role="region" aria-label="Kết quả Scanner ngoại tuyến" id="scanner-view"></div>
  </section>
  <section id="research" aria-labelledby="research-title">
    <h2 id="research-title">MÔ PHỎNG · Backtest và kiểm chứng ngoài mẫu</h2>
    <p class="muted">Không phải kết quả khớp lệnh thật. Tệp chỉ đọc trong trình duyệt, không thay đổi Desk.</p>
    <div class="row"><label for="report-file">Mở report.json</label>
      <input id="report-file" type="file" accept=".json,application/json">
      <button id="report-reset" type="button">Đóng báo cáo</button></div>
    <p id="report-note" class="muted" role="status">Chưa chọn báo cáo.</p>
    <div id="report-view"></div>
    <div id="report-detail" hidden>
      <h3>Tra cứu từng tín hiệu</h3>
      <p class="muted">Kết quả tính riêng cho từng tín hiệu. Tín hiệu trùng thời gian không được tính vào danh mục gốc.</p>
      <div class="row">
        <label>Mã<select id="report-symbol"></select></label>
        <label>Kết quả<select id="report-result"></select></label>
        <label>Danh mục gốc<select id="report-selection">
          <option value="">Tất cả</option><option value="selected">Được chọn</option><option value="overlap">Trùng thời gian</option>
        </select></label>
        <label id="report-score-label" hidden>Điểm tín hiệu<select id="report-score"></select></label>
        <label id="report-model-label" hidden>Model lịch sử<select id="report-model"></select></label>
        <button id="report-unfilter" type="button">Xóa bộ lọc</button>
      </div>
      <div id="report-rows" class="scroll" tabindex="0" role="region" aria-label="Chi tiết tín hiệu mô phỏng"></div>
      <div class="row">
        <span id="report-page" class="muted" role="status"></span>
        <button id="report-prev" type="button">Trang trước</button>
        <button id="report-next" type="button">Trang sau</button>
      </div>
    </div>
  </section>
  <section>
    <h2>Nhật ký</h2>
    <pre id="log"></pre>
  </section>
  <section id="mc-panel" hidden>
    <h2>Model &amp; API cho 8 agents</h2>
    <div class="row"><label for="mc-full">Full 8/8 + Main</label>
      <input id="mc-full" placeholder="provider/model" maxlength="120">
      <button type="button" id="mc-fill">Điền cho tất cả</button>
    </div>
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
let connected = false;
let activePoll = null;
let lastUpdate = null;
let lastSignalRows = null;

async function api(path, body, signal) {
  const res = await fetch(path, body ? { method: "POST", signal, body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(state.session ? {"X-Desk-Session":state.session} : {}) } } : { signal, cache: "no-store" });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

let releaseInfo=null, submittingRelease=false;
const releaseMessages={idle:'Kiểm tra gói đã được chuẩn bị ngoại tuyến.',ready:'Gói mới đã sẵn sàng.',
  current:'Không có gói mới.',queued:'Đã xác nhận. Chờ dữ liệu vị thế mới, phân tích và Scanner kết thúc (tối đa 15 phút).',
  expired:'Đã hết thời gian chờ.',cancelled:'Đã hủy yêu cầu.',invalid:'Không xác minh được gói. Kiểm tra lại bản dựng cục bộ.',
  restarting:'Đang mở lại Desk. Trang sẽ tự kết nối lại.'};
const releaseActions=['check','install','preserve','restore','cancel'];
function renderRelease(info) {
  if(info && releaseInfo && info.revision<releaseInfo.revision) return;
  releaseInfo=info;
  $('release-panel').hidden=!info;
  for(const a of releaseActions) $('release-'+a).disabled=true;
  if(!info) return;
  $('release-version').textContent='Đang dùng: '+info.current+(info.available?' · Gói mới: '+info.available:'')+
    (info.previous?' · Gói trước: '+info.previous:'');
  $('release-status').textContent=info.queued==='preserve'?'Đã yêu cầu cài và giữ vị thế.':
    (info.queued==='restore'?'Khôi phục. ':'')+(releaseMessages[info.message]||'');
  const busy=['analysis','scanner'].includes(info.lock), locked=!!info.lock && !busy;
  $('release-lock').textContent=info.queued==='preserve'?'Chờ đối chiếu vị thế mới (tối đa 30 giây).':
    info.canPreserve?'Vị thế khớp nhật ký. Sau khi mở lại, Desk sẽ tạm dừng và cả hai chế độ tự động sẽ tắt.':
    locked?'Cài thường cần hết vị thế và LIMIT. Để giữ vị thế MARKET của Desk, tạm dừng, tắt cả hai chế độ tự động, chờ hết tác vụ rồi kiểm tra gói lại.':
    busy?'Đang phân tích hoặc quét. Có thể xác nhận trước để chờ.':'';
  if(!connected || submittingRelease || info.message==='restarting') return;
  $('release-check').disabled=!!info.queued;
  $('release-install').disabled=!!info.queued || locked || !info.available;
  $('release-preserve').disabled=!!info.queued || info.canPreserve!==true || !info.available;
  $('release-restore').disabled=!!info.queued || locked || !info.previous;
  $('release-cancel').disabled=!info.queued;
}
for(const action of releaseActions) $('release-'+action).onclick=async()=>{
  if(!connected || !state.session || !releaseInfo || submittingRelease || $('release-'+action).disabled) return;
  const {revision,available,previous}=releaseInfo;
  if(action==='preserve' && (!available || !releaseInfo.canPreserve || !confirm('Cài gói '+available+' và giữ vị thế MARKET? Hãy kiểm tra MT5 không có lệnh chờ ngoài Desk. Desk không đóng lệnh hoặc sửa SL/TP. AI ngừng quản lý đến khi bạn bật lại. Nếu đối chiếu thất bại, Desk có thể dừng và cần mở lại thủ công.'))) return;
  const target=action==='install'?available:action==='restore'?previous:null;
  if(target && !confirm((action==='install'?'Cài gói ':'Khôi phục gói ')+target+' và mở lại Desk khi an toàn? Chờ tối đa 15 phút. Desk sẽ tạm dừng, Auto tắt, mô hình về mặc định.')) return;
  submittingRelease=true; renderRelease(releaseInfo);
  const request=new AbortController(), timer=setTimeout(()=>request.abort(),8000);
  try {
    const info=await api('/api/release',{action,revision},request.signal);
    if(connected && releaseInfo) renderRelease(info);
  } catch { void poll(); }
  finally {clearTimeout(timer);submittingRelease=false;renderRelease(releaseInfo);}
};
let updateInfo=null, updating=false;
const updateMessages={idle:'Bấm Kiểm tra để tìm bản cập nhật trên máy.',current:'Đang dùng bản mới nhất trên máy.',
  ready:'Đã tìm thấy bản mới.',queued:'Đang chờ lượt phân tích hoặc quét kết thúc (tối đa 15 phút).',
  cancelled:'Đã hủy chờ.',expired:'Đã hết thời gian chờ. Hãy kiểm tra lại.',changed:'Tệp đã thay đổi. Hãy kiểm tra lại.',
  reload:'Giao diện đã đổi. Nhấn F5 để tải lại trang.',applied:'Đã cập nhật bộ lọc Scanner.',restored:'Đã khôi phục bản trước.',
  invalid:'Tệp không hợp lệ hoặc ngoài phạm vi cập nhật trực tiếp. Giữ nguyên bản đang chạy.'};
function renderUpdates(info) {
  if (info && updateInfo && info.revision < updateInfo.revision) return;
  updateInfo=info;
  $('desk-updates').hidden=!info;
  for(const action of ['check','apply','queue','cancel','restore']) $('update-'+action).disabled=true;
  if (!info) return;
  const pending=info.queued, busy=['analysis','scanner'].includes(info.lock);
  $('update-version').textContent='Đang dùng: '+info.current+(info.available?' · Bản mới: '+info.available:'')+
    (info.previous?' · Bản trước: '+info.previous:'');
  const describe=r=>'điểm ≥ '+r.minScore+', R/R ≥ '+r.minRewardRisk+', tối đa '+r.maxCandidates+' mã, lịch sử '+r.historyLimit+' lượt';
  $('update-status').textContent=(updateMessages[info.message] || '')+(info.pageChanged?' Giao diện mới.':'')+
    (info.rules?' · Scanner: '+describe(info.rules):'')+(info.nextRules?' → '+describe(info.nextRules):'');
  $('update-lock').textContent=busy?'Đang phân tích hoặc quét. Có thể chọn Khi rảnh.':info.lock?
    'Chưa thể áp dụng: cần kết nối đã xác minh, cả hai chế độ tự động tắt, không có vị thế, lệnh chờ hoặc khóa an toàn.':'';
  if (!connected || updating) return;
  $('update-check').disabled=pending;
  $('update-apply').disabled=pending || !info.available || !!info.lock;
  $('update-queue').disabled=pending || !info.available || !busy;
  $('update-cancel').disabled=!pending;
  $('update-restore').disabled=pending || !info.previous || !!info.lock;
}
for(const action of ['check','apply','queue','cancel','restore']) $('update-'+action).onclick=async()=>{
  if (!connected || !state.session || !updateInfo || updating || $('update-'+action).disabled) return;
  const revision=updateInfo.revision;
  updating=true; renderUpdates(updateInfo);
  const request=new AbortController(), timer=setTimeout(()=>request.abort(),8000);
  try {
    const info=await api('/api/updates',{action,revision},request.signal);
    if (connected && updateInfo) renderUpdates(info);
  } catch {
    $('update-status').textContent='Chưa xác nhận được cập nhật. Đang kiểm tra trạng thái.';
    void poll();
  } finally { clearTimeout(timer); updating=false; renderUpdates(updateInfo); }
};
const scanReasons = {
  OUTSIDE_ROSTER:'Ngoài danh mục Top 1', PRIMARY:'Mã chính · không xét Top 3', WATCHLIST:'Được theo dõi', DISPLAY_FILTER:'Bộ lọc hiển thị',
  NO_H4_TREND:'H4 chưa có hướng', H1_STRUCTURE:'Cấu trúc H1 chưa khớp', FRAME_CONFLICT:'H1/M15 xung đột hoặc biến động mạnh',
  M15_MOMENTUM:'Động lượng M15 chưa xác nhận', WAIT_SETUP:'Chưa có mẫu V3', LOW_NET_RR:'R/R sau phí dưới 1,5',
  LOW_SCORE:'Điểm dưới 70', OUTSIDE_TOP_5:'Ngoài Top 5', TOP_3_FULL:'Đủ 3 mã', CORRELATED:'Tương quan cao',
  UNKNOWN_CORRELATION:'Chưa đo được tương quan', SPREAD_LIMIT:'Spread vượt giới hạn', STALE_TICK:'Tick thiếu hoặc cũ',
  PRICE_MOVED:'Giá lệch quá 1 ATR', STALE_BARS:'Nến quá hạn', SHORT_HISTORY:'Thiếu lịch sử', NO_BARS:'Thiếu nến',
  NO_MOVEMENT:'ATR bằng 0', NO_TICKS:'Nến thiếu tick', UNAVAILABLE:'Mã không khả dụng', CONTRACT_CHANGED:'Thông số hợp đồng thay đổi',
  GAP_M15:'Thiếu nến M15', GAP_H1:'Thiếu nến H1', GAP_H4:'Thiếu nến H4', MISSING_COST:'Thiếu phí', MIN_VOLUME:'Khối lượng tối thiểu quá lớn'
};
function renderIntelligence(s) {
  const diagnostics=Array.isArray(s?.diagnostics) ? s.diagnostics : [];
  const reason=d=>s?.relaxed && d.reason==='LOW_NET_RR' ? 'R/R sau phí dưới 1,2' :
    s?.relaxed && d.reason==='LOW_SCORE' ? 'Điểm dưới 60' :
    s?.relaxed && d.reason==='NO_H4_TREND' ? 'H4 biến động hoặc H1 chưa có cấu trúc' : scanReasons[d.reason] || d.reason;
  const counts=new Map();
  const rows=diagnostics.map(d=>{
    const label=reason(d);
    counts.set(label,(counts.get(label)||0)+1);
    const frames=['H4','H1','M15'].map((tf,i)=>{
      const age=d.ages?.[tf], trend=frameLabels[d[tf.toLowerCase()]]||'—';
      if (!Number.isSafeInteger(age) || age<0) return trend;
      return trend+' · '+Math.floor(age/60)+' phút'+(age>=[14400,3600,900][i]?' · quá hạn':'');
    });
    return [d.symbol,label,d.retry===true?'Có':d.retry===false?'Không':'—',...frames,d.setup||'—',
      Number.isFinite(d.spread)?d.spread.toFixed(1):'—',Number.isFinite(d.rr)?d.rr.toFixed(4):'—',d.score??'—'];
  });
  $('shadow-intelligence').hidden=!rows.length;
  $('shadow-summary').textContent=rows.length ? new Date(s.at).toLocaleString('vi-VN')+' · '+
    [...counts].sort((a,b)=>b[1]-a[1]).map(([k,n])=>k+': '+n).join(' · ') : '';
  const show=(id,head,data)=>{
    const el=$(id), html=data.length ? table(head,data) : '';
    if (el.innerHTML!==html) el.innerHTML=html;
  };
  const retried=diagnostics.filter(d=>d.retry===true);
  $('shadow-freshness').textContent=diagnostics.some(d=>typeof d.retry==='boolean') ?
    'Tuổi nến tính từ lúc đóng đến lúc quét. Đọc lại: '+retried.length+' mã · Hợp lệ sau đọc lại: '+retried.filter(d=>d.valid).length+'.' : '';
  show('shadow-diagnostics',['Mã','Kết quả','Đọc lại','H4','H1','M15','Mẫu','Spread (điểm)','R/R ước tính','Điểm'],rows);
  const replay=[], samples={1:[],4:[],8:[]};
  const slip=Number($('replay-slip').value)||0;
  $('replay-slip').onchange=()=>renderIntelligence(s);
  for (const run of s?.replay||[]) for (const r of run.rows) {
    replay.push([r.symbol,new Date(run.at).toLocaleString('vi-VN'),reason(r),r.side===1?'Tăng':'Giảm',...[1,4,8].map(h=>{
      const x=r.outcomes[h];
      if (!Number.isFinite(x)) return x===null?'Thiếu giá':'Chờ';
      samples[h].push(x-slip);
      return (x-slip).toFixed(2);
    })]);
  }
  $('replay-stats').textContent=replay.length ? 'Trong các lượt hiển thị: '+[1,4,8].map(h=>{
    const xs=samples[h];
    return h+'h: '+(xs.length ? xs.filter(x=>x>0).length+'/'+xs.length+' dương, TB '+(xs.reduce((a,b)=>a+b,0)/xs.length).toFixed(2)+' bp' : 'chưa đủ giá');
  }).join(' · ') : '';
  $('shadow-replay-panel').hidden=!replay.length;
  show('shadow-replay',['Mã','Ghi nhận','Lý do loại','Hướng','1h','4h','8h'],replay);
}
function renderShadow(s) {
  renderIntelligence(s);
  const panel=$('shadow'), note=$('shadow-status'), output=$('shadow-rows');
  panel.hidden = !s;
  if (!s) { note.textContent=''; output.textContent=''; return; }
  const focused = s.focused === true;
  const description = $('shadow-description');
  if (description) description.textContent = s.relaxed
    ? '4 mã chính cùng HOLD H1 → Top 1 trong 23 cặp FX phụ. H4 đi ngang/chưa rõ: cần cấu trúc H1 và xác nhận M15. Auto có thể gửi MARKET thật sau 8 chuyên gia, kiểm tra rủi ro và SL cấu trúc.'
    : focused
    ? 'EURUSDc, GBPUSDc, XAUUSDc và BTCUSDc cùng HOLD H1 → tối đa 1 ứng viên trong 25 mã phụ; Auto có thể đặt lệnh nếu đạt kiểm tra rủi ro.'
    : 'Quét mỗi giờ nếu 5 mã đều HOLD. Tối đa 3 ứng viên mới, không đặt lệnh. Các mốc là biến động sau phí giả định (bp), không phải PnL.';
  const messages = {WAIT: focused ? 'Chờ đủ 4 mã chính cùng HOLD ở H1' : 'Chờ đủ 5 mã HOLD cùng giờ', READING:'Đang đọc dữ liệu',
    PAUSED:'Tạm dừng hoặc chưa xác minh kết nối', ERROR:'Chưa thể cập nhật Scanner',
    FAILED:'Lượt quét không hoàn tất', NO_DATA:'Không có dữ liệu đạt yêu cầu',
    HOLD:'Không có ứng viên mới', WATCH:'Đã ghi nhận ứng viên'};
  const waiting = s.status === 'WAIT' && Array.isArray(s.waiting) ? s.waiting : null;
  const readyText = focused ? 'Đủ 4 HOLD · chờ lượt quét' : 'Đủ 5 HOLD · chờ lượt quét';
  note.textContent = (waiting && !waiting.length ? readyText : messages[s.status] || messages.ERROR) +
    (waiting?.length ? ' · ' + waiting.join(' · ') : '') +
    (Number.isInteger(s.valid) && ['WATCH','HOLD','NO_DATA'].includes(s.status) ? ' · '+s.valid+(s.relaxed?'/27':'/29')+' mã qua kiểm tra' : '') +
    (s.status === 'WAIT' && Number.isInteger(s.attemptCount) ? ' · Số lượt quét đã lưu: '+s.attemptCount : '') +
    (s.status === 'WAIT' && s.lastAttempt && Number.isFinite(s.lastAttempt.at) && ['WATCH','HOLD','FAILED','NO_DATA'].includes(s.lastAttempt.status)
      ? ' · Lần gần nhất: '+new Date(s.lastAttempt.at).toLocaleString('vi-VN')+' · '+messages[s.lastAttempt.status] : '');
  const f = s.funnel;
  if (f && ['HOLD','WATCH','NO_DATA'].includes(s.status)) {
    note.textContent += focused
      ? ' · Ngoài 4 mã chính: hợp lệ ' + f.extras + (s.relaxed?'/23':'/25') + ' → đạt mẫu V3 và R/R ' + f.setup +
        ' → đạt điểm ' + f.score + ' → danh sách rút gọn ' + f.shortlist + ' → hiển thị ' + f.shown
      : ' · Ngoài 5 mã chính: hợp lệ ' + f.extras + '/24 → đạt mẫu V3 và R/R ' + f.setup +
        ' → đạt điểm ' + f.score + ' → danh sách rút gọn ' + f.shortlist + ' → hiển thị ' + f.shown;
  }
  if (focused && typeof s.review === 'string' && s.review) note.textContent += ' · ' + s.review;
  const rows=[];
  for (const run of Array.isArray(s.history) ? s.history : []) {
    if (!Array.isArray(run?.rows) || !Number.isFinite(run.at)) continue;
    for (const r of run.rows) {
      if (!r || ![1,-1].includes(r.side) || !Number.isFinite(r.rr)) continue;
      const results=[1,4,8].map(h=>{
        const bp=r.outcomes?.[h];
        return Number.isFinite(bp) ? bp.toFixed(2) : bp===null ? 'Thiếu giá' : 'Chờ';
      });
      rows.push([r.symbol,new Date(run.at).toLocaleString('vi-VN'),r.side===1?'Tăng':'Giảm',r.score,r.rr.toFixed(2),...results]);
    }
  }
  const html=rows.length ? table(['Mã','Lúc ghi nhận','Hướng','Điểm','R/R','1h','4h','8h'],rows) : '';
  if (output.innerHTML!==html) output.innerHTML=html;
}
function renderCapital(c) {
  const node = $('capital-status');
  $('capital-panel').hidden = !state.session;
  if (!c) { node.textContent = 'Chưa đủ dữ liệu'; return; }
  const unknown = 'Chưa đủ dữ liệu';
  const pct = n => Number.isFinite(n) ? n.toFixed(2) + '%' : unknown;
  const losses = Number.isSafeInteger(c.losses) && c.losses >= 0 ? c.losses : null;
  const rows = [
    'Ngày UTC: ' + pct(c.dayPct) + '   ·   Tuần UTC: ' + pct(c.weekPct),
    'Giảm từ đỉnh phiên: ' + pct(c.drawdownPct) + '   ·   Rủi ro đến SL: ' + pct(c.riskPct),
    'Chuỗi thua: ' + (losses ?? unknown) + (Number.isFinite(c.asOf) ? '   ·   Cập nhật vốn: ' + new Date(c.asOf).toLocaleTimeString('vi-VN') : ''),
  ];
  const alerts = [];
  if (c.dayPct <= -3) alerts.push('lỗ ngày ≥ 3%');
  if (c.weekPct <= -6) alerts.push('lỗ tuần ≥ 6%');
  if (c.drawdownPct >= 10) alerts.push('giảm từ đỉnh ≥ 10%');
  if (c.riskPct >= (state.portfolio?4:1)) alerts.push(state.portfolio?'rủi ro đến SL ≥ 4%':'rủi ro đến SL ≥ 1%');
  if (losses >= 2) {
    const last = c.lastLossMs;
    const until = losses >= 3 ? (Math.floor(last/86400000)+1)*86400000 : last+7200000;
    alerts.push(losses + ' lệnh thua liên tiếp' + (Number.isFinite(last) && until > Date.now() ? ' · cân nhắc nghỉ đến ' + new Date(until).toLocaleString('vi-VN') : ''));
  }
  if (alerts.length) rows.unshift('⚠ Cảnh báo: ' + alerts.join(' · '));
  const m = c.milestone;
  if (m && [m.r,m.one,m.two].every(Number.isFinite)) {
    rows.push(m.symbol + ' · ' + m.r.toFixed(2) + 'R · +1R: ' + Number(m.one.toPrecision(10)) + ' · +2R: ' + Number(m.two.toPrecision(10)));
  } else rows.push('Mốc +1R / +2R: chưa có vị thế khớp kế hoạch Desk.');
  node.textContent = rows.join('\\n');
}
function renderManual(s) {
  const node=$('manual-advice');
  node.replaceChildren(); node.hidden=true;
  if (!s?.liveSession || s.scannerDemo || !s.positions?.some(p=>p.magic===0)) return;
  const p=s.positions[0], a=s.manualAdvice, pct=s.capital?.riskPct;
  node.hidden=false;
  const riskLabel=n=>Number.isFinite(n) && n>=0
    ? n.toFixed(2)+'% equity'+(n>1?' · Vượt ngưỡng 1%':'') : 'Chưa xác minh';
  const info=document.createElement('p');
  info.textContent='Lệnh tay · Desk không tự sửa lệnh hoặc lot. Tổng rủi ro đến SL: '+riskLabel(pct);
  node.appendChild(info);
  if (s.positions.length>1) {
    const known=s.positions.every(r=>r.risk_known===true && Number.isFinite(r.risk_to_stop_account_currency) && r.risk_to_stop_account_currency>=0);
    const total=known?s.positions.reduce((sum,r)=>sum+r.risk_to_stop_account_currency,0):null;
    for (const r of s.positions) {
      const share=Number.isFinite(pct) && Number.isFinite(total) && total>0
        ? pct*(r.risk_to_stop_account_currency/total) : total===0 && pct===0 ? 0 : null;
      const line=document.createElement('div');
      line.textContent=r.symbol+' #'+r.ticket+' · '+r.volume+' lot · Rủi ro đến SL: '+riskLabel(share);
      node.appendChild(line);
    }
    node.appendChild(document.createTextNode('Đang có nhiều vị thế. Chỉ hỗ trợ tư vấn SL khi còn đúng một vị thế thủ công đủ điều kiện.'));
    return;
  }
  if (!a || a.ticket!==p.ticket || s.paused || s.emergencyStop) return;
  const button=document.createElement('button');
  button.textContent=a.selected?'Ngừng AI theo dõi':'Giao AI theo dõi · chỉ tư vấn SL';
  button.onclick=async()=>{
    if (!a.selected && !confirm('Cho AI đánh giá '+p.symbol+' #'+p.ticket+' theo M15 trong phiên này? Gửi hướng và các mức giá cho mô hình. Chỉ tư vấn siết SL, không tự sửa lệnh.')) return;
    button.disabled=true;
    try { await api('/api/manual-advice',{ticket:a.ticket,revision:a.revision,on:!a.selected}); }
    catch { info.textContent='Không cập nhật được lựa chọn. Kiểm tra lại vị thế.'; }
    poll();
  };
  node.appendChild(button);
  if (a.selected) node.appendChild(document.createTextNode(' · '+a.message+' · Không tự thực hiện.'));
}
function disconnected() {
  renderHoldDiagnostics(null);
  renderManual(null);
  renderCapital(null);
  renderShadow(null);
  renderUpdates(null);
  renderRelease(null);
  connected = false;
  renderFullModel(null);
  $('mc-panel').hidden = true;
  state.markets = [];
  state.signals = [];
  lastSignalRows = null;
  state.positions = [];
  $("conn").textContent = "⚠ Mất kết nối với Desk" + (lastUpdate ? " · Cập nhật cuối: " + lastUpdate : "");
  $("mode").textContent = "Đang thử kết nối lại. Mất kết nối không dừng giao dịch.";
  $("worker").textContent = "Chưa xác nhận được trạng thái worker.";
  renderTeam([]);
  renderUsage(null);
  $("toggle").textContent = "Tạm dừng / Tiếp tục";
  $("auto").textContent = "Tự động đặt lệnh: —";
  $("auto-pm").textContent = "AI tự quản vị thế: —";
  for (const id of ["toggle", "auto", "auto-pm"]) $(id).disabled = true;
  $("estop").textContent = "■ Gửi yêu cầu dừng khẩn cấp";
  $("positions").querySelector("p").textContent = "Không thể xác minh lệnh và vị thế hiện tại.";
  for (const id of ["positions-list", "comparison", "frames", "signals", "log"]) $(id).textContent = "Chưa có dữ liệu mới.";
  renderMarkets();
}

async function poll() {
  // An explicit refresh after a user action supersedes any pre-action snapshot.
  activePoll?.abort();
  const request = new AbortController();
  activePoll = request;
  const timeout = setTimeout(() => request.abort(), 8000);
  try {
    const s = await api("/api/state", undefined, request.signal);
    if (request !== activePoll) return;
    if (request.signal.aborted) throw new Error("Timeout");
    if (s.uiOnlyRoutes) { connected = false; renderUiOnly(s.uiOnlyRoutes); return; }
    if (!Array.isArray(s.markets) || !Array.isArray(s.positions) || !Array.isArray(s.signals) ||
        ![s.paused, s.tradingEnabled, s.autoTrade, s.autoPositionManagement, s.emergencyStop].every(v => typeof v === 'boolean')) {
      throw new Error("Incomplete desk state");
    }
    state.paused = s.paused; state.analyzing = s.analyzing; state.pending = s.pending; state.outcomes = s.outcomes;
    state.signals = s.signals ?? state.signals; state.bridgeOk = s.mt5Ok;
    if (state.session && state.session !== s.liveSession) { location.reload(); return; }
    state.session = s.liveSession;
    state.scannerDemo = !!state.session && s.scannerDemo === true;
    $('shadow-title').textContent = state.scannerDemo ? 'Scanner V3 · Top 1 → Main + 8 · DEMO'
      : (state.session && s.shadow?.focused === true ? 'Market Scanner · Top 1 → 8 chuyên gia · LIVE' : 'Market Scanner V3 · Chỉ theo dõi');
    renderCapital(state.session ? s.capital : null);
    renderShadow(state.session ? s.shadow : null);
    state.auto = s.autoTrade === true; state.tradingEnabled = s.tradingEnabled === true;
    state.liveLimits = s.liveLimits === true; state.portfolio = s.portfolio === true;
    state.managementAvailable = !!state.session && s.managementAvailable === true;
    state.managementStatus = s.managementStatus ?? "";
    if (state.session) {
      $('mc-save').closest('section').hidden = true;
      $('auto-pm').hidden = !state.managementAvailable;
      $('positions').querySelector('h2').textContent = state.scannerDemo ? 'Vị thế DEMO · Không tự quản' : 'Vị thế toàn tài khoản · LIVE';
      const liveP = $('positions').querySelector('p');
      liveP.textContent = [s.liveStatus, s.limitStatus].filter(Boolean).join(' · ');
      const mgmtStatus = document.createElement("span");
      mgmtStatus.className = "muted";
      mgmtStatus.textContent = state.managementStatus;
      liveP.append(document.createTextNode(" · "), mgmtStatus);
    } else {
      $('positions').querySelector('p').textContent = 'Chỉ theo dõi. Mọi thay đổi vị thế đều bị khóa.';
    }
    state.autoPm = s.autoPositionManagement === true; state.estop = s.emergencyStop === true;
    state.positions = s.positions ?? [];
    renderManual(s);
    const w = s.worker;
    state.budgetBlocked = w?.usage?.limits?.maxRunsPerDay === 0;
    const logLines = (w?.events ?? []).join('\\n');
    if ($('log').textContent !== logLines) $('log').textContent = logLines;
    const age = Date.now() - Date.parse(w?.lastPollAt);
    const heartbeat = !Number.isFinite(age) ? 'Đang chờ' : age > (w.pollSeconds * 2 + 10) * 1000 ? 'Trễ nhịp' : 'Đang chạy';
    const spend = w?.usage?.cost;
    $('worker').textContent = (state.scannerDemo ? 'DEMO · Chỉ Top 1 · tối đa 1% / 1 vị thế · ' : state.session ? (state.portfolio ? 'LIVE · 1 vị thế/mã · 1%/lệnh · tổng 4% · ' : 'LIVE · Tiền thật · tối đa 1% / 1 vị thế · ') : 'Chỉ phân tích · Worker: ') + heartbeat + (w?.lastPollAt ? ' · ' + new Date(w.lastPollAt).toLocaleTimeString('vi-VN') : '')
      + ' · API hôm nay (ước tính): ' + (Number.isFinite(spend) ? spend.toFixed(4) + ' ' + w.usage.limits.currency : 'chưa có giá');
    state.markets = s.markets;
    renderTeam(s.markets);
    renderUsage(w?.usage);
    renderHoldDiagnostics(s.diagnostics);
    connected = true;
    renderUpdates(state.session ? s.updates : null);
    renderRelease(state.session ? s.release : null);
    $('mc-panel').hidden = !!state.session;
    if (!state.session && !modelFormReady) initModelForm();
    renderFullModel(state.session ? s.fullModel : null);
    render();
    lastUpdate = new Date().toLocaleTimeString('vi-VN');
  } catch {
    if (request === activePoll) disconnected();
  } finally {
    clearTimeout(timeout);
    if (request === activePoll) activePoll = null;
  }
}

function esc(x) {
  return String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function table(headers, rows) {
  const head = headers.map(h => '<th scope="col">'+esc(h)+'</th>').join('');
  const body = rows.map(([first,...rest]) => '<tr><th scope="row">'+esc(first)+'</th>' +
    rest.map(x => '<td>'+esc(x)+'</td>').join('')+'</tr>').join('');
  return '<table><thead><tr>'+head+'</tr></thead><tbody>'+body+'</tbody></table>';
}
const roles = [
  ['fx-trend-analyst','Xu hướng'],['fx-technical-analyst','Kỹ thuật'],['fx-macro-analyst','Vĩ mô'],
  ['fx-sentiment-analyst','Tâm lý'],['fx-bull-researcher','Phe mua'],['fx-bear-researcher','Phe bán'],
  ['fx-trader-agent','Trader'],['fx-risk-challenger','Rủi ro']
];
const tokenCount = n => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString('vi-VN') : '—';
let lastTeam;
function summaryStatus(r) {
  return r.conditional && r.displayStatus === 'BLOCKED' ? 'Chờ điều kiện · chặn thực thi' : r.displayStatus || r.final;
}
function renderTeam(rows) {
  const now = Date.now();
  const data = rows.map(m => {
    const main = m.failed ? 'Lỗi' : m.result ? summaryStatus(m.result)
      : m.running ? (m.completed === m.total ? 'Tổng hợp' : 'Đang xử lý') : 'Chưa chạy';
    const end = m.result ? Date.parse(m.result.at) : m.running && !m.failed ? now : NaN;
    const ms = end - Date.parse(m.startedAt);
    const duration = ms >= 0 ? (ms / 1000).toFixed(1)+' s' : '—';
    const tokens = tokenCount(m.usage?.inputTokens)+' / '+tokenCount(m.usage?.outputTokens);
    return [m.symbol,main,duration,tokens,...roles.map(([id]) => !Array.isArray(m.completedAgents) ? '—'
      : m.completedAgents.includes(id) ? '✓ Xong' : m.running ? 'Chờ' : m.failed || m.result ? 'Thiếu' : '—')];
  });
  const key = JSON.stringify(data);
  if (lastTeam === key) return;
  $('team').innerHTML = rows.length ? table(['Mã','Main','Thời gian','Token vào / ra',...roles.map(r => r[1])],data) : 'Chưa có dữ liệu.';
  lastTeam = key;
}
let lastUsage;
function renderUsage(u) {
  const key = JSON.stringify(u ?? null);
  if (lastUsage === key) return;
  lastUsage = key;
  const out = $('usage');
  if (!u?.limits) { out.textContent = 'Chưa có dữ liệu ngân sách.'; return; }
  const n = x => Number.isFinite(x) ? x.toLocaleString('vi-VN',{maximumFractionDigits:6}) : '—';
  const cap = x => x === null ? 'Không giới hạn' : x === undefined ? 'Chưa đặt hạn mức' : 'Hạn mức: '+n(x);
  const tile = (label,value,note) => '<div>'+esc(label)+'<b>'+esc(value)+'</b>'+esc(note)+'</div>';
  const l = u.limits;
  out.innerHTML = tile('Lượt AI · '+(u.day || 'UTC'),n(u.runs),cap(l.maxRunsPerDay))
    + tile('Token vào / ra',n(u.inputTokens)+' / '+n(u.outputTokens),'Theo bộ đếm của Desk')
    + tile('Tổng token',n(u.inputTokens+u.outputTokens),cap(l.maxTokensPerDay))
    + tile('Chi phí ước tính '+(l.currency || ''),Number.isFinite(u.cost) ? n(u.cost) : 'Chưa có giá',cap(l.maxCostPerDay));
}
let diagnosticKey;
function renderHoldDiagnostics(d) {
  const summary = $('hold-diagnostics-summary');
  const reasons = $('hold-diagnostics-reasons');
  const cycles = $('hold-diagnostics-cycles');
  if (!d || !Number.isSafeInteger(d.total_cycles)) {
    diagnosticKey = null;
    summary.textContent = 'Chưa nhận được nhật ký chẩn đoán.';
    reasons.textContent = '';
    cycles.textContent = '';
    return;
  }
  const decisions = d.decisions || {};
  const tile = (label, value) => '<div>'+esc(label)+'<b>'+esc(value ?? 0)+'</b></div>';
  const n = decisions.BUY + decisions.SELL + decisions.HOLD;
  const share = x => n ? x+' · '+(100*x/n).toFixed(1)+'%' : '—';
  summary.innerHTML = tile('Chu kỳ gần nhất (tối đa '+d.window_limit+')', d.total_cycles)
    + ['BUY','SELL','HOLD'].map(k => tile(k, share(decisions[k]))).join('')
    + tile('Lỗi · không tính vào tỷ lệ', d.errors) + tile('Đề xuất có hướng → HOLD (lượt)',d.rejected_cycles);
  const warnings = [d.read_error && 'Không đọc được lịch sử',d.write_errors && ('Lỗi ghi: '+d.write_errors),
    d.skipped && ('Bỏ qua bản cũ, trùng hoặc không hợp lệ: '+d.skipped)].filter(Boolean);
  const formatCounts = (label, values) => {
    const entries = Object.entries(values || {}).sort((a,b) => b[1]-a[1]).slice(0,8);
    return entries.length ? label + ': ' + entries.map(([k,v]) => k+' ('+v+')').join(' · ') : label + ': chưa có';
  };
  reasons.textContent = [ ...warnings,
    formatCounts('Nguyên nhân HOLD chính', d.top_hold_reasons),
    formatCounts('HOLD theo mã', d.hold_by_symbol),
    formatCounts('Chuyên gia ghi rõ HOLD trong lượt HOLD', d.hold_by_agent),
    formatCounts('HOLD theo tầng', d.hold_by_layer),
  ].join(' | ');
  const rows = (d.recent || []).slice(0,50);
  const key = JSON.stringify(rows.map(r => r.metadata?.record_sha256));
  if (key === diagnosticKey) return;
  diagnosticKey = key;
  cycles.innerHTML = rows.map(r => {
    const title = [r.symbol,new Date(r.recorded_at).toLocaleString('vi-VN'),r.final_decision ?? 'Lỗi · không có tín hiệu',
      r.failure_code || r.primary_hold_reason,r.first_blocking_layer,r.duplicate && 'Trùng'].filter(Boolean).join(' · ');
    const team = r.agents.map(a=>[roles.find(([id])=>id===a.agent)?.[1] || a.agent,a.status,a.decision || '—',
      Number.isFinite(a.confidence)?Number((a.confidence*100).toFixed(2))+'%':'—',a.duration_ms ?? '—']);
    const rejected = r.rejected.map(p=>p.source+': '+p.decision).join(' · ');
    return '<details><summary>'+esc(title)+'</summary><p>'+esc(r.cycle_id)+'</p>'+
      (rejected ? '<p>Đề xuất không được giữ lại: '+esc(rejected)+'</p>' : '')+
      (team.length ? table(['Chuyên gia','Trạng thái','Ý kiến','Tin cậy','Thời gian (ms)'],team) : 'Chưa có báo cáo chuyên gia.')+
      '<p>'+esc('Trader: '+(r.trader || '—')+' → Main: '+(r.main.decision || '—')+' · Lý do: '+(r.main.reason || r.main.market_reason || r.main.limit_reason || r.primary_hold_reason || '—')+
        ' · Rủi ro: '+(r.risk.decision || '—')+' · Thực thi: '+(r.execution.decision || 'chưa có xác nhận'))+'</p>'+
      table(['Bộ lọc','Đầu vào','Đầu ra','Kết quả'],r.filters.map(f=>[f.layer,f.input_decision || '—',f.output_decision || '—',f.passed?'Đạt':f.reason_codes.join(', ')]))+
      '<details><summary>Dữ liệu ghi nhận · — là thiếu thông tin</summary><pre>'+esc(JSON.stringify(r,null,2))+'</pre></details></details>';
  }).join('') || 'Chưa có chu kỳ.';
}

// Local replay only. Never feed these rows into Desk state or execution.
const outcomes = new Map([['win','Thắng'],['loss','Thua'],['flat','Hòa'],['missed','Bỏ lỡ'],['unknown','Chưa rõ']]);
const reasons = new Map([
  ['target','Chạm TP'],['stop','Chạm SL'],['ambiguousStop','Cùng nến TP và SL, tính SL'],
  ['timeout','Hết thời gian giữ'],['unfilled','Hết hạn chưa khớp'],['openOutsidePlan','Giá mở ngoài kế hoạch'],
  ['pending','Đang chờ dữ liệu'],['missingBars','Thiếu nến']
]);
const scoreBands = new Map([['high','75–100'],['mid','50–74'],['low','0–49'],['missing','Thiếu dữ liệu']]);
const scoreBand = s => !s ? 'missing' : s.total >= 75 ? 'high' : s.total >= 50 ? 'mid' : 'low';
const detailFilters = ['report-symbol','report-result','report-selection','report-score','report-model'].map($);
const pageSize = 20;
let observations = [], matches = [], page = 0;
function showPage(index) {
  page = Math.max(0, Math.min(index, Math.ceil(matches.length/pageSize)-1));
  const start = page * pageSize;
  const utc = value => value ? new Date(value).toISOString().slice(0,19).replace('T',' ') : '—';
  const showModel = !$('report-model-label').hidden;
  const rows = matches.slice(start,start+pageSize).map(r => [r.symbol,utc(r.at),r.decision+' '+r.order_type,
    ...(showModel ? [r.model ?? 'Không rõ'] : []),
    ...(r.score === undefined ? [] : [r.score ? r.score.total+'/100' : 'Thiếu dữ liệu',
      r.score ? [r.score.reward,r.score.trend,r.score.confirmation].join(' + ') : '—']),
    r.selection === 'selected' ? 'Được chọn' : 'Trùng thời gian',outcomes.get(r.classification),reasons.get(r.reason),
    r.plannedNetR.toFixed(2),r.r === null ? '—' : r.r.toFixed(2),utc(r.resolvedAt)]);
  $('report-rows').innerHTML = rows.length ? table(['Mã','Tín hiệu (UTC)','Lệnh',...(showModel ? ['Model'] : []),
    ...(matches[0]?.score === undefined ? [] : ['Điểm','R/R + xu hướng + phá vỡ']),'Danh mục gốc','Kết quả','Lý do',
    'R dự kiến','R mô phỏng','Kết thúc (UTC)'], rows) : '';
  $('report-page').textContent = rows.length ? (start+1)+'–'+(start+rows.length)+' / '+matches.length+' tín hiệu' : 'Không có tín hiệu phù hợp.';
  $('report-prev').disabled = page === 0;
  $('report-next').disabled = start+pageSize >= matches.length;
}
function filterDetails() {
  const [symbol,result,selection,band,model] = detailFilters.map(el => el.value);
  matches = observations.filter(r => (!symbol || r.symbol === symbol) && (!result || r.classification === result) &&
    (!selection || r.selection === selection) && (!band || scoreBand(r.score) === band) &&
    (!model || (r.model ?? ':unlabeled') === model));
  showPage(0);
}
function resetFilters() {
  for (const el of detailFilters) el.value = '';
  filterDetails();
}
for (const el of detailFilters) el.onchange = filterDetails;
$('report-prev').onclick = () => showPage(page-1);
$('report-next').onclick = () => showPage(page+1);
$('report-unfilter').onclick = resetFilters;
// Check the local report against its own evidence, not just component ranges.
function verifyScore(r, check) {
  const {regimes:q,breaks:b,score:s,plannedNetR:rr} = r;
  const states = ['TRENDING_UP','TRENDING_DOWN','RANGING','VOLATILE','UNCLEAR'];
  const patterns = ['UP','DOWN','NONE','FAILED_UP','FAILED_DOWN','WHIPSAW','UNAVAILABLE'];
  check(states.includes(q.H4) && states.includes(q.H1) && (states.includes(q.M15) || q.M15==='UNAVAILABLE'));
  const pair = [b.H1,b.M15];
  check(pair.every(x=>patterns.includes(x)));
  const direction = r.decision === 'BUY' ? 'UP' : 'DOWN';
  const trap = pair.some(x=>x==='WHIPSAW' || x==='FAILED_'+direction);
  check(r.breakout === (trap ? 'rejected' : pair.includes('UNAVAILABLE') ? 'unknown' : 'clear'));
  if (q.M15==='UNAVAILABLE' || pair.includes('UNAVAILABLE')) return check(s===null);
  const trend = ['H4','H1','M15'].reduce((n,k)=>n+(q[k]==='TRENDING_'+direction ? (k==='M15'?10:15) : 0),0);
  const reward = rr >= 2-1e-10 ? 40 : rr >= 1.5-1e-10 ? 30 : rr >= 1-1e-10 ? 20 : 0;
  const confirmation = trap ? 0 : pair.reduce((n,x)=>n+(x===direction ? 10 : x==='NONE' ? 5 : 0),0);
  check(s?.version===1 && s.reward===reward && s.trend===trend && s.confirmation===confirmation && s.total===reward+trend+confirmation);
}
function setDetails(rows, symbols, check, modelCounts) {
  if (rows === undefined) return; // Older aggregate reports have no observations.
  check(Array.isArray(rows));
  if (!rows.length) return;
  const hasScores = rows[0].score !== undefined;
  const groups = new Map(Array.from(scoreBands.keys(), k => [k,{count:0, closed:0, wins:0, sum:0, missed:0, unknown:0}]));
  const validTime = t => typeof t === 'string' && Number.isFinite(Date.parse(t)) && new Date(t).toISOString() === t;
  for (const r of rows) {
    check(symbols.has(r.symbol) && validTime(r.at) && ['BUY','SELL'].includes(r.decision) &&
      ['MARKET','LIMIT'].includes(r.order_type) && ['selected','overlap'].includes(r.selection) &&
      Number.isFinite(r.plannedNetR) && reasons.has(r.reason));
    const unknown = ['pending','missingBars'].includes(r.reason);
    const missed = ['openOutsidePlan','unfilled'].includes(r.reason);
    check(unknown ? r.resolvedAt === null : validTime(r.resolvedAt) && r.resolvedAt >= r.at);
    check(unknown || missed ? r.r === null : Number.isFinite(r.r));
    check(r.classification === (unknown ? 'unknown' : missed ? 'missed' : r.r > 0 ? 'win' : r.r < 0 ? 'loss' : 'flat'));
    if (r.model !== undefined) {
      check(modelCounts.get(r.model) > 0);
      modelCounts.set(r.model,modelCounts.get(r.model)-1);
    }
    const s = r.score;
    check(hasScores === (s !== undefined));
    if (!hasScores) continue;
    verifyScore(r,check);
    const g = groups.get(scoreBand(s));
    g.count++;
    if (unknown) g.unknown++;
    else if (missed) g.missed++;
    else {
      g.closed++;
      if (r.r > 0) g.wins++;
      g.sum += r.r;
      check(Number.isFinite(g.sum));
    }
  }
  const options = entries => '<option value="">Tất cả</option>'+Array.from(entries, ([k,v]) =>
    '<option value="'+esc(k)+'">'+esc(v)+'</option>').join('');
  $('report-symbol').innerHTML = options(symbols.entries());
  $('report-result').innerHTML = options(outcomes);
  $('report-score-label').hidden = !hasScores;
  $('report-score').innerHTML = hasScores ? options(scoreBands) : '';
  check([...modelCounts.values()].every(n=>n===0));
  $('report-model-label').hidden = !modelCounts.size;
  $('report-model').innerHTML = modelCounts.size ? options([...Array.from(modelCounts.keys(),id=>[id,id]),[':unlabeled','Không rõ']]) : '';
  observations = rows;
  resetFilters();
  $('report-detail').hidden = false;
  if (hasScores) return Array.from(groups, ([key,g]) => [scoreBands.get(key),g.count,g.closed,
    g.closed ? (100*g.wins/g.closed).toFixed(1)+'%' : '—',g.closed ? (g.sum/g.closed).toFixed(2) : '—',g.missed,g.unknown]);
}
// Reconcile derived performance against the detail rows before displaying any model.
function verifyComparison({models,common}, rows, check) {
  const groups = new Map(models.map(m=>[m.model,{closed:[],missed:0,unknown:0,shared:0}]));
  const slots = new Map();
  for (const r of rows) {
    if (r.model === undefined) continue;
    const group = groups.get(r.model);
    if (r.r === null) group[r.classification]++;
    else group.closed.push(r);
    if (groups.size < 2) continue;
    const key = r.symbol+':'+r.at;
    if (!slots.has(key)) slots.set(key,new Map());
    const peers = slots.get(key);
    peers.set(r.model,peers.has(r.model) ? null : r.r);
  }
  let shared = 0;
  for (const peers of slots.values()) {
    if (peers.size !== groups.size || [...peers.values()].includes(null)) continue;
    shared++;
    for (const [id,r] of peers) groups.get(id).shared += r;
  }
  check(shared === common);
  for (const m of models) {
    const g = groups.get(m.model);
    let wins=0, losses=0, sum=0, gain=0, loss=0, peak=0, drawdown=0;
    for (const {r} of g.closed.sort((a,b)=>a.resolvedAt.localeCompare(b.resolvedAt))) {
      if (r>0) { wins++; gain+=r; }
      if (r<0) { losses++; loss-=r; }
      sum+=r; peak=Math.max(peak,sum); drawdown=Math.max(drawdown,peak-sum);
    }
    const n=g.closed.length;
    check(m.missed===g.missed && m.unknown===g.unknown && m.count===n && m.wins===wins && m.losses===losses &&
      m.flat===n-wins-losses && m.netR===sum && m.meanR===(n ? sum/n : null) && m.winRate===(n ? wins/n : null) &&
      m.profitFactor===(loss ? gain/loss : null) && m.maxDrawdownR===drawdown && m.commonMeanR===(shared ? g.shared/shared : null));
  }
}
function verifyStudy(m,check) {
  const study=m.scoreStudy;
  const enough=(x,n)=>x.count>=n && !x.reasons.missingBars && !x.reasons.pending;
  const better=(x,y)=>y.netR>0 && y.netR>x.netR && y.meanR>x.meanR && y.maxDrawdownR<=x.maxDrawdownR;
  const candidates=study.candidates;
  check(Array.isArray(candidates) && candidates.length===2 && candidates[0].minScore===50 && candidates[1].minScore===75);
  const train=m.train.baseline, test=m.test.baseline;
  for (const x of [train,test,...candidates,...(study.selected===null ? [] : [study.selected])]) {
    check(Number.isSafeInteger(x.count) && x.count>=0 && Number.isFinite(x.netR) && x.meanR===(x.count ? x.netR/x.count : null) &&
      Number.isFinite(x.maxDrawdownR) && x.maxDrawdownR>=0 && x.reasons && Object.values(x.reasons).every(n=>Number.isSafeInteger(n) && n>=0));
  }
  const eligible=candidates.filter(x=>enough(x,30));
  const ready=enough(train,30) && eligible.length>0;
  const best=ready ? eligible.filter(x=>better(train,x)).sort((a,b)=>b.netR-a.netR || a.minScore-b.minScore)[0] : null;
  check(study.frozenMinScore===(best?.minScore ?? null) && !!best===(study.selected!==null));
  const expected=!ready ? 'INSUFFICIENT_TRAIN' : !best ? 'NO_TRAIN_IMPROVEMENT'
    : !enough(test,15) || !enough(study.selected,15) ? 'INSUFFICIENT_TEST'
    : better(test,study.selected) ? 'REVIEW_ONLY' : 'NOT_CONFIRMED';
  check(study.status===expected);
}
function renderReport(report) {
  const validCount = x => Number.isSafeInteger(x) && x >= 0;
  const check = ok => { if (!ok) throw Error('Invalid report'); };
  const entries = obj => {
    check(obj && typeof obj === 'object' && !Array.isArray(obj));
    const rows = Object.entries(obj);
    check(rows.length <= 100 && rows.every(([s])=>/^[A-Za-z0-9._#-]{3,32}$/.test(s)));
    return rows;
  };
  const fmt = n => Number.isFinite(n) ? n.toFixed(2) : '—';
  function stats(name,m) {
    check(validCount(m.count) && Number.isFinite(m.netR) && Number.isFinite(m.maxDrawdownR) && m.maxDrawdownR >= 0 &&
      (m.profitFactor === null || (Number.isFinite(m.profitFactor) && m.profitFactor >= 0)) &&
      (m.count ? Number.isFinite(m.winRate) && m.winRate >= 0 && m.winRate <= 1 : m.winRate === null));
    return [name,m.count,m.count ? (m.winRate*100).toFixed(1)+'%' : '—',m.count ? fmt(m.netR) : '—',
      m.count ? fmt(m.profitFactor) : '—',m.count ? fmt(m.maxDrawdownR) : '—'];
  }
  function block(title,columns,rows) {
    return '<h3>'+esc(title)+'</h3>'+(rows.length ? '<div class="scroll" tabindex="0">'+table(columns,rows)+'</div>' : '<p>Chưa đủ mẫu.</p>');
  }
  check(report.scope === 'OFFLINE_SIGNAL_REPLAY_NOT_EXECUTIONS' && report.learning?.scope === 'INDEPENDENT_SIGNALS_INCLUDING_OVERLAP');
  const columns = ['Mẫu','Thắng','R ròng','Profit Factor','Sụt giảm (R)'];
  const scenarios = [stats('Gốc',report.baseline),stats('Lọc phá vỡ',report.clearBreakout),stats('Đồng hướng',report.aligned)];
  check(Array.isArray(report.thresholds) && report.thresholds.length === 3);
  report.thresholds.forEach((m,i)=>{
    check(m.minNetR === [1,1.5,2][i]);
    scenarios.push(stats('Lọc + R/R ≥ '+m.minNetR,m));
  });
  const perSymbol = entries(report.learning.bySymbol).map(([s,m])=>{
    check([m.missed,m.unknown,m.overlap].every(validCount));
    return [...stats(s,m),m.missed,m.unknown,m.overlap];
  });
  let html = block('Danh mục · tối đa một vị thế', ['Kịch bản',...columns],scenarios)
    + block('Từng mã · tính độc lập, kể cả trùng thời gian',['Mã',...columns,'Bỏ lỡ','Chưa rõ','Trùng'],perSymbol);
  const st = report.strategy;
  check(st?.scope === 'OFFLINE_REVIEW_ONLY');
  if (st.excludedTies !== undefined) {
    check(validCount(st.excludedTies));
    if (st.excludedTies) html += '<p>Loại '+st.excludedTies+' tín hiệu trùng mã và thời điểm khỏi phần học. Vẫn giữ để so sánh model.</p>';
  }
  if (st.status === 'INSUFFICIENT_DAYS') html += '<p>Chưa đủ ngày để kiểm chứng ngoài mẫu.</p>';
  else {
    const labels = new Map([['REVIEW_ONLY','Chỉ xem xét'],['NOT_CONFIRMED','Không xác nhận'],['INSUFFICIENT_TRAIN','Thiếu mẫu lựa chọn'],
      ['INSUFFICIENT_TEST','Thiếu mẫu kiểm tra'],['NO_TRAIN_IMPROVEMENT','Không cải thiện']]);
    check(typeof st.splitUtc === 'string' && Number.isFinite(Date.parse(st.splitUtc)));
    const scoreRows = [];
    const rows = entries(st.bySymbol).map(([s,m])=>{
      const study = m.scoreStudy;
      if (study !== undefined) {
        verifyStudy(m,check);
        const selected = study.selected === null ? null : stats(s,study.selected);
        check((study.frozenMinScore !== null) === !!selected);
        scoreRows.push([s,study.frozenMinScore ?? '—',m.test.baseline.count,
          m.test.baseline.count ? fmt(m.test.baseline.netR) : '—', selected?.[1] ?? '—',selected?.[3] ?? '—',labels.get(study.status)]);
      }
      check(labels.has(m.status) && [null,1,1.5,2].includes(m.frozenMinNetR));
      const base = stats(s,m.test.baseline), selected = m.test.selected ? stats(s,m.test.selected) : null;
      check((m.frozenMinNetR !== null) === !!selected);
      return [s,m.frozenMinNetR ?? '—',base[1],base[3],selected?.[1] ?? '—',selected?.[3] ?? '—',labels.get(m.status)];
    });
    html += block('Ngoài mẫu từ '+new Date(st.splitUtc).toISOString(),['Mã','R/R đã chọn','Mẫu gốc','R gốc','Mẫu lọc','R sau lọc','Kết luận'],rows);
    if (scoreRows.length) html += block('Học từ lịch sử · kiểm tra ngưỡng điểm trên kỳ sau',
      ['Mã','Điểm tối thiểu','Mẫu gốc','R gốc','Mẫu lọc','R sau lọc','Kết luận'],scoreRows)
      + '<p>Chọn giữa 50 và 75 điểm trên kỳ đầu, giữ nguyên khi kiểm tra. Cần ít nhất 30 kết quả kỳ đầu và 15 kỳ sau cho mỗi phương án. Không tự áp dụng.</p>';
  }
  const comparison = report.learning.comparison, modelCounts = new Map();
  if (comparison !== undefined) {
    const {scope,models,common,unlabeled,unmatchedLabels} = comparison;
    check(scope === 'OFFLINE_LABELED_SIGNALS_V1' && Array.isArray(models) && models.length <= 100 &&
      [common,unlabeled,unmatchedLabels].every(validCount) && (models.length >= 2 || common === 0));
    let total = unlabeled;
    const rows = models.map(m => {
      check(typeof m.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@:/+-]{0,199}$/.test(m.model)
        && !modelCounts.has(m.model) && [m.signals,m.missed,m.unknown].every(validCount) && m.signals > 0);
      const base = stats(m.model,m);
      check(m.signals === m.count+m.missed+m.unknown && common <= m.count &&
        (common ? Number.isFinite(m.commonMeanR) : m.commonMeanR === null) && (m.count ? Number.isFinite(m.meanR) : m.meanR === null));
      modelCounts.set(m.model,m.signals);
      total += m.signals;
      function average(x) {
        check(validCount(x.count) && x.count <= m.signals && (x.count ? Number.isFinite(x.mean) && x.mean >= 0 : x.mean === null));
        return x.count ? fmt(x.mean)+' ('+x.count+')' : '—';
      }
      check(m.inputTokens.count === m.outputTokens.count);
      return [m.model,m.count,base[2],fmt(m.meanR),fmt(m.commonMeanR),m.missed,m.unknown,
        average(m.elapsedMs),average(m.inputTokens),average(m.outputTokens)];
    });
    check(Array.isArray(report.learning.observations) && total === report.learning.observations.length);
    html += block('So sánh model · tín hiệu độc lập, kể cả trùng thời gian',
      ['Model','Đã đóng','Thắng','R TB','R TB mẫu chung','Bỏ lỡ','Chưa rõ','ms TB (n)','Token vào TB (n)','Token ra TB (n)'], rows)
      + '<p>'+unlabeled+' tín hiệu không rõ model · '+unmatchedLabels+' nhãn không khớp · '+common+' mẫu chung (cùng mã, cùng thời điểm, mỗi model có đúng một kết quả đã đóng). '
      + 'Số trong ngoặc là số lượt có số liệu. Không xếp hạng từ các tập tín hiệu khác nhau.</p>';
  }
  const bands = setDetails(report.learning.observations, new Set(perSymbol.map(row => row[0])), check, modelCounts);
  if (comparison) verifyComparison(comparison,report.learning.observations,check);
  if (bands) {
    html += block('Điểm tín hiệu v1 · từng tín hiệu độc lập, kể cả trùng thời gian',
      ['Điểm / 100','Tín hiệu','Đã đóng','Tỷ lệ thắng','R trung bình','Bỏ lỡ','Chưa rõ'],bands)
      + '<p>Điểm lúc phát tín hiệu = R/R sau chi phí (40) + xu hướng (40) + phá vỡ (20). Không phải xác suất thắng. Tỷ lệ thắng và R trung bình chỉ tính trên mẫu đã đóng.</p>';
  }
  $('report-view').innerHTML = html;
  $('report-note').textContent = 'Mô phỏng từ tệp cục bộ · Dấu — là không có số liệu. Không tự áp dụng ngưỡng.';
}
let reportVersion = 0;
function clearReport(message) {
  reportVersion++;
  observations = [];
  matches = [];
  page = 0;
  $('report-detail').hidden = true;
  $('report-symbol').replaceChildren();
  $('report-rows').textContent = '';
  $('report-page').textContent = '';
  $('report-view').textContent = '';
  $('report-note').textContent = message;
  $('report-file').value = '';
}
$('report-reset').onclick = () => clearReport('Chưa chọn báo cáo.');
$('report-file').onchange = async () => {
  const file = $('report-file').files?.[0];
  if (!file) return;
  clearReport('Đang đọc báo cáo…');
  const version = reportVersion;
  try {
    if (file.size > 16*1024*1024) return clearReport('Tệp vượt giới hạn 16 MiB.');
    const text = await file.text();
    if (version === reportVersion) renderReport(JSON.parse(text));
  } catch {
    if (version === reportVersion) clearReport('Báo cáo không hợp lệ. Chọn report.json từ Backtest 6.3.');
  }
};

// Offline research only. Never use these rows as Desk markets, signals or actions.
let scannerVersion = 0;
function clearScanner(message) {
  scannerVersion++;
  $('scanner-file').value = '';
  $('scanner-options').hidden = true;
  $('scanner-cost').onchange = $('scanner-group').onchange = null;
  $('scanner-view').textContent = '';
  $('scanner-note').textContent = message;
}
function showScanner(doc) {
  const check = ok => { if (!ok) throw Error('Invalid scanner file'); };
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const view = $('scanner-view'), note = $('scanner-note');
  if (doc.scope === 'OFFLINE_WATCHLIST_ONLY') {
    check(['SIMULATED','REPLAY'].includes(doc.source) && typeof doc.cutoff_utc === 'string' &&
      Number.isFinite(Date.parse(doc.cutoff_utc)) && Array.isArray(doc.rows) && doc.rows.length <= 32 &&
      Array.isArray(doc.shortlist) && doc.shortlist.length <= 3 && new Set(doc.shortlist).size === doc.shortlist.length &&
      doc.status === (doc.shortlist.length ? 'WATCHLIST' : 'HOLD'));
    const rows = doc.shortlist.map(symbol => {
      const r = doc.rows.find(x => x.symbol === symbol);
      check(typeof symbol === 'string' && /^[A-Z]{6}[A-Za-z0-9._#-]{0,8}$/.test(symbol) &&
        r?.reason === 'WATCHLIST' && count(r.score) && r.score <= 100 && Number.isFinite(r.net_rr) &&
        typeof r.setup === 'string' && r.setup.length <= 40);
      return [symbol, r.score, r.net_rr.toFixed(2), r.setup];
    });
    note.textContent = (doc.source === 'SIMULATED' ? 'Dữ liệu giả' : 'Phát lại') + ' · ' +
      new Date(doc.cutoff_utc).toISOString() + ' · ' + (rows.length ? 'Chỉ theo dõi, không phải lệnh' : 'HOLD · Không có ứng viên');
    view.innerHTML = rows.length ? table(['Mã','Điểm /100','R/R ước tính','Mẫu M15'],rows) : '';
    return;
  }
  const p = doc.protocol;
  check(doc.status === 'REPLAYED_NOT_PNL' && p?.scope === 'OFFLINE_HISTORICAL_HOLDOUT_NOT_PNL' &&
    p.lock_sha256 === '298411b4e21f8b00eda2769d4f849f5f8118cf734075447d1492f448e28b98b8' &&
    p.score_start_utc === '2026-05-01T00:00:00Z' && p.end_exclusive_utc === '2026-11-01T00:00:00Z' &&
    Array.isArray(p.symbols) && new Set(p.symbols).size === 29 && p.symbols.length === 29 &&
    Number.isFinite(doc.calibration?.ETHUSDc?.max_spread));
  const tables = new Map();
  for (const cost of ['primary_25','spread_only','stress_100']) {
    for (const group of ['extra_when_five_hold','five','wide']) {
      const rows = [];
      for (const model of ['V1','V3']) {
        const m = doc.scenarios[cost].models[model];
        for (const hour of ['1h','4h','8h']) {
          const s = m.horizons[hour][group];
          check([s.selected,s.scored,s.unknown,s.overlap,s.purged,s.net_positive].every(count) &&
            s.scored + s.unknown + s.overlap + s.purged === s.selected && s.net_positive <= s.scored &&
            (s.scored ? Number.isFinite(s.mean_net_bp) : s.mean_net_bp === null) &&
            s.status === (s.scored < 15 ? 'INSUFFICIENT' : 'DESCRIPTIVE_ONLY'));
          rows.push([model+' · '+hour,s.scored,s.unknown,s.net_positive,
            s.scored ? s.mean_net_bp.toFixed(2) : '—',s.scored < 15 ? 'Thiếu mẫu' : 'Chỉ mô tả']);
        }
      }
      tables.set(cost + ':' + group,table(['Quy tắc','Đã chấm','Thiếu nến','Dương sau phí','TB sau phí (bp)','Kết luận'],rows));
    }
  }
  const cost = $('scanner-cost'), group = $('scanner-group');
  cost.value = 'primary_25'; group.value = 'extra_when_five_hold';
  const render = () => { view.innerHTML = tables.get(cost.value + ':' + group.value) || ''; };
  cost.onchange = group.onchange = render;
  $('scanner-options').hidden = false;
  note.textContent = '29 mã · Tháng 5–10/2026 UTC · Biến động theo hướng dự kiến, không phải PnL.' +
    (doc.calibration.ETHUSDc.max_spread === 0 ? ' Cảnh báo: ngưỡng spread ETHUSDc bằng 0, ảnh hưởng nhóm 5 mã HOLD.' : '');
  render();
}
$('scanner-reset').onclick = () => clearScanner('Đã đóng tệp Scanner.');
$('scanner-file').onchange = async () => {
  const file = $('scanner-file').files?.[0];
  if (!file) return;
  clearScanner('Đang đọc dữ liệu ngoại tuyến…');
  const version = scannerVersion;
  try {
    if (!/\\.json$/i.test(file.name) || file.size > 16*1024*1024) throw Error('Invalid file');
    const text = await file.text();
    if (version === scannerVersion) showScanner(JSON.parse(text));
  } catch {
    if (version === scannerVersion) clearScanner('Tệp Scanner không hợp lệ hoặc chưa hoàn tất (chỉ JSON, tối đa 16 MiB).');
  }
};

// Display only. Never sort or modify the original signal or order arrays.
function latestDirectional(signals, now) {
  const seen = new Set();
  return signals.filter(s => {
    if (seen.has(s.symbol)) return false;
    seen.add(s.symbol);
    const age = now - Date.parse(s.at);
    return age >= 0 && age < 3600000 && ['BUY','SELL'].includes(s.final);
  });
}
function compareSignals(signals) {
  const ranked = [];
  for (const s of signals) {
    if (s.riskEngine?.approved !== true) continue;
    const ratio = s.quality?.netR;
    if (Number.isFinite(ratio) && ratio > 0) ranked.push({symbol:s.symbol, final:s.final + (s.ai?.order_type === 'LIMIT' ? ' LIMIT (đề xuất)' : ''), at:s.at, ratio});
  }
  return ranked.sort((a,b) => b.ratio - a.ratio || a.symbol.localeCompare(b.symbol));
}

const frameLabels = { TRENDING_UP:'tăng', TRENDING_DOWN:'giảm', RANGING:'đi ngang', VOLATILE:'biến động mạnh',
  UNCLEAR:'chưa rõ', UNAVAILABLE:'thiếu dữ liệu', UP:'vượt đỉnh', DOWN:'thủng đáy', FAILED_UP:'phá đỉnh giả',
  FAILED_DOWN:'phá đáy giả', WHIPSAW:'quét hai biên', NONE:'trong biên' };
function renderFrames(signals) {
  const rows = [];
  for (const s of signals) {
    const q = s.quality;
    if (!q) continue;
    rows.push([s.symbol, s.final, new Date(s.at).toLocaleTimeString('vi-VN'),
      ...['H4','H1','M15'].map(tf => frameLabels[q.regimes[tf]] || '—'),
      ...['H1','M15'].map(tf => frameLabels[q.breaks[tf]] || '—'),
      Number.isFinite(q.netR) ? q.netR.toFixed(2) : '—']);
  }
  $('frames').innerHTML = rows.length ? table(['Mã','Hướng','Giờ','H4','H1','M15','Phá vỡ H1','Phá vỡ M15','R/R'],rows) : '';
}
function explainSignal(s) {
  const ai=s.ai, checks=s.prechecks || [];
  if (!s.finalCheck && !s.execution && !s.receipt) return '';
  const risk = {NOT_CHECKED:'Chưa chạy', APPROVED:'Đạt', REJECTED:'Từ chối', UNVERIFIED:'Không xác minh được', UNAVAILABLE:'Không lấy được kết quả'};
  const execution = {
    NOT_READY:'Chưa đủ điều kiện · chưa gửi', DISABLED:'Tự động đặt lệnh tắt · chưa gửi',
    BUSY:'Desk bận · chưa gửi', EXPOSURE:'Có vị thế hoặc lệnh chờ · chưa gửi',
    STALE:'Giá hoặc điều kiện không còn hợp lệ · chưa gửi', WATCH_ONLY:'Chỉ theo dõi',
    LIMIT_ADVISORY:'Chỉ đề xuất LIMIT · chưa gửi', PREFLIGHT_FAILED:'Kiểm tra trước lệnh lỗi · chưa gửi',
    RISK_REJECTED:'Không qua kiểm tra rủi ro trước lệnh · chưa gửi',
    LIVE_REFUSED:'Yêu cầu bị từ chối, chưa xác định tại Desk hay broker',
    LIVE_CONFIRMED:'Đã xác nhận gửi lệnh', LIVE_UNCERTAIN:'Chưa rõ kết quả · kiểm tra MT5',
    PENDING:'Lệnh đang chờ theo xác nhận gần nhất', FILLED:'Đã khớp', CANCELED:'Đã hủy', EXPIRED:'Đã hết hạn',
    UNCERTAIN:'Cần xác minh lại tại MT5', PAPER_PENDING:'Mô phỏng: đã đặt chờ', PAPER_OPEN:'Mô phỏng: đã khớp'
  };
  const outcome = s.execution==='LIVE_UNCERTAIN' ? s.execution : s.receipt || s.execution;
  const describe = c => [risk[c.status] || 'Không rõ', ...(c.reasons || [])].join(' · ');
  const line = (k,v) => '<div><b>'+esc(k)+':</b> '+esc(v)+'</div>';
  const status = ai?.status==='CONDITIONAL' ? 'Chờ điều kiện (CONDITIONAL)' : ai?.status || ai?.decision || 'Chưa xác định';
  let html=line('AI',status+' · Desk: '+s.final);
  if (ai?.conditions?.length) html+=line('Điều kiện AI nêu',ai.conditions.join(' • '));
  if (checks.length) {
    const summary=items=>items.length+' lượt · '+items.filter(c=>c.status==='REJECTED').length+' bị từ chối · '+items.filter(c=>c.status==='UNVERIFIED').length+' chưa xác minh';
    const matched=checks.filter(c=>c.matches===true), trials=checks.filter(c=>c.matches!==true);
    html+='<details><summary>Kiểm tra sơ bộ khớp: '+summary(matched)+
      (trials.length?' | Thử nghiệm / chưa đối chiếu: '+summary(trials):'')+'</summary>';
    for (const c of checks) {
      const label=(c.matches===true?'Trùng đề xuất và lượt Challenger':'Thử nghiệm / chưa đối chiếu')+' · lượt '+(c.run ?? '—')+' · '+(c.proposal || '—');
      const kind=['MARKET','LIMIT'].includes(c.orderType)?c.orderType:'Chưa rõ loại';
      html+=line(label,kind+' · '+c.side+' '+c.entry+' · SL '+c.stop+' · '+describe(c));
    }
    html+='</details>';
  } else html+=line('Kiểm tra sơ bộ','Không có kết quả ghi nhận');
  if (s.finalCheck) html+=line('Risk Engine · tính khối lượng cuối',describe(s.finalCheck));
  if (s.entryCheck) html+=line('Kiểm tra lại trước khi gửi',describe(s.entryCheck));
  html+=line('Thực thi',outcome ? (execution[outcome] || 'Chưa xác minh')+' ('+outcome+')' : 'Chưa có xác nhận');
  return html;
}
function fmtSignal(s) {
  const kv = (k, v) => '<span class="kv">' + k + ' <b>' + esc(v ?? "—") + '</b></span>';
  const tp = s.ai?.take_profit?.length ? s.ai.take_profit.join(", ") :
    ['BUY','SELL'].includes(s.ai?.decision) && Array.isArray(s.ai.take_profit) ? 'Không đặt TP cố định' : null;
  const q = s.quality;
  const rr = Number.isFinite(q?.netR) ? q.netR : null;
  const label = s.ai?.status === 'CONDITIONAL' && s.displayStatus === 'BLOCKED' ? 'Chờ điều kiện · chặn thực thi' : s.displayStatus || s.final;
  let html = '<div class="signal"><div class="row">'
    + '<span class="badge ' + esc(s.displayStatus || s.final) + '">' + esc(label) + '</span>'
    + '<b>' + esc(s.symbol) + (s.watchOnly ? ' · Chỉ phân tích' : '') + '</b>'
    + (s.ai?.order_type === 'LIMIT' ? kv('Đề xuất', s.ai.decision + ' LIMIT · xem trạng thái thực thi tại mục vị thế') : '')
    + kv("Entry", s.ai && s.ai.entry) + kv("SL", s.ai && s.ai.stop_loss) + kv("TP", tp)
    + kv("Volume (Risk Engine)", s.volume) + kv("R/R ròng ước tính", rr?.toFixed(2)) + kv("ID", s.proposal_id)
    + kv("Chu kỳ", s.cycle_id)
    + kv("Luc", new Date(s.at).toLocaleTimeString("vi-VN"))
    + '<span class="actions">';
  html += '</span></div>';
  if (q) {
    const labels = frameLabels;
    html += '<div class="muted">' + ['H4','H1','M15'].map(tf => esc(tf + ': ' + (labels[q.regimes[tf]] || '—')
      + (tf === 'H4' ? '' : ', ' + (labels[q.breaks[tf]] || '—')))).join(' · ')
      + (q.trendAligned ? ' · Cả ba khung cùng hướng đề xuất' : '') + '</div>';
    if (q.flags.length) html += '<div class="muted">Lưu ý: ' + esc(q.flags.join(' • ')) + '</div>';
  }
  if (s.agentsConsulted?.length || s.missingAgents?.length) {
    html += '<details><summary>Chuyên gia hoàn thành: ' + esc(s.agentsConsulted?.length || 0) + '/8</summary>'
      + '<div>' + esc((s.agentsConsulted || []).join(' · ')) + '</div>'
      + (s.missingAgents?.length ? '<div>Thiếu: ' + esc(s.missingAgents.join(' · ')) + '</div>' : '') + '</details>';
  }
  html += explainSignal(s);
  if (s.reasons && s.reasons.length) html += '<div class="muted">' + esc(s.reasons.join(" • ")) + '</div>';
  if (s.displayStatus === 'WATCHLIST') for (const w of s.watchlist || []) {
    html += '<div class="muted">' + esc(w.kind + ' · ' + w.side + ' · M15 ' + w.as_of_utc + ' · Theo dõi ' + w.trigger + ' · Vô hiệu ' + w.invalidation + ' · SL tham khảo ' + w.stop) + '</div>';
  }
  return html + '</div>';
}

function renderUiOnly(routes) {
  renderFullModel(null);
  lastSignalRows = null;
  $('frames').textContent = '';
  renderTeam([]);
  renderUsage(null);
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
  t.disabled = false;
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
          + k("SL", p.stop_loss ?? "—") + k("TP", p.take_profit === null ? "Không đặt TP cố định" : p.take_profit ?? "—")
          + k("L/L thả nổi", p.floating_profit)
          + k("Đánh giá gần nhất", p.lastEvaluatedAt ? new Date(p.lastEvaluatedAt).toLocaleTimeString("vi-VN") : "chưa")
          + '</span></div>'
          + (pr ? '<div class="muted">Đề xuất: <b>' + esc(pr.action) + '</b> — ' + esc(pr.reasons || "")
            + ' (tin cậy: ' + esc(pr.confidence) + ')' + '</div>' : '')
          + '</div>';
      }).join("")
    : "Không có vị thế nào.";
  // Recheck the 60-minute window even when no new signal arrived.
  const latest = latestDirectional(state.signals, Date.now());
  renderFrames(latest);
  const ranked = compareSignals(latest);
  $("comparison").textContent = ranked.length
    ? ranked.map((r,i) => (i+1) + ". " + r.symbol + " · " + r.final + " · " + r.ratio.toFixed(2) + "R · " + new Date(r.at).toLocaleTimeString("vi-VN")).join("   |   ")
    : "Chưa có tín hiệu đủ dữ liệu để so sánh.";
  // Published cycles are immutable; keep open specialist details across polls.
  const key = state.signals.every(s => s.cycle_id) ? JSON.stringify(state.signals.map(s => [s.cycle_id,s.execution,s.receipt])) : null;
  if (!key || key !== lastSignalRows) {
    $("signals").innerHTML = state.signals.length ? state.signals.map(fmtSignal).join("") : "Chưa có tín hiệu.";
    lastSignalRows = key;
  }
}

$("toggle").onclick = async () => {
  try { await api("/api/toggle", { paused: !state.paused }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

let requesting = false;
const holdLabels = {
  EXPOSURE:'Chưa xác nhận không có vị thế ở cả đầu và cuối lượt',
  DATA:'Dữ liệu chưa hợp lệ', INTERRUPTED:'Lượt phân tích bị gián đoạn', TEAM:'Chưa đủ đúng 8 báo cáo riêng biệt',
  FORMAT:'Không đọc được quyết định cuối', ORDER_TYPE:'Loại lệnh thiếu hoặc không được phép',
  TRADER:'Đề xuất không khớp Trader', CHALLENGER:'Chưa có phê duyệt khớp từ Risk Challenger',
  PREFLIGHT:'Chưa xác minh được kiểm tra rủi ro sơ bộ', PRECHECK_REJECTED:'Kiểm tra sơ bộ từ chối đúng đề xuất này',
  LEVELS:'SL/TP không phù hợp với hướng đề xuất', M15:'Nến M15 đóng chưa xác nhận điểm vào',
  FEE:'Chưa xác nhận phí', SIZING:'Risk Engine từ chối khối lượng cuối', SIZING_UNAVAILABLE:'Không xác minh được khối lượng cuối',
  CONDITIONAL:'Còn điều kiện vào lệnh', WATCHLIST:'Chỉ theo dõi, chưa có điểm vào được duyệt', AI_HOLD:'AI chọn HOLD, không đề xuất vào lệnh'
};
const patternLabels = {ALIGNED:'Ba khung cùng hướng', PULLBACK_CANDIDATE:'M15 ngược H4 và H1, có thể là nhịp hồi',
  REVERSAL_CANDIDATE:'H1 và M15 ngược H4, chưa xác nhận đảo chiều', H1_CONFLICT:'H1 ngược H4 và M15',
  MISSING:'Thiếu dữ liệu đồng bộ', MIXED:'Chưa đủ ba xu hướng để phân loại'};
function renderObservation(status, m) {
  if (!m.result || m.running || m.failed) return;
  const line = text => { status.appendChild(document.createElement('small')).textContent = text; };
  if (m.result.final === 'HOLD' && holdLabels[m.holdStage] && !m.result.dataReason)
    line('Lượt vừa rồi: ' + holdLabels[m.holdStage]);
  const e = m.holdEvidence;
  const reasons = {TREND_CONFLICT:'Xung đột xu hướng',WAIT_SETUP:'Chờ mẫu giá',WAIT_CONFIRMATION:'Chờ xác nhận',
    LOW_NET_RR:'R/R thấp',HIGH_COST:'Chi phí cao',UNCERTAIN:'Chưa đủ chắc chắn',EXPOSURE_UNKNOWN:'Chưa rõ vị thế',
    RISK_UNVERIFIED:'Chưa xác minh rủi ro',DATA_GAP:'Khoảng trống dữ liệu',
    BREAK_ABOVE:'Chờ nến đóng trên kháng cự',BREAK_BELOW:'Chờ nến đóng dưới hỗ trợ',
    RETEST_REQUIRED:'Cần kiểm tra lại vùng giá',NO_STRUCTURE:'Chưa có cấu trúc giá rõ ràng',
    NO_LEVEL:'Chưa có vùng đặt LIMIT độc lập',OUTSIDE_BOUNDS:'Giá vào ngoài khoảng cho phép',
    NO_STOP:'Chưa xác định được SL theo cấu trúc'};
  const waits = {M15_CLOSE_ABOVE:'M15 đóng trên ngưỡng',M15_CLOSE_BELOW:'M15 đóng dưới ngưỡng',RETEST:'kiểm tra lại vùng giá',
    SETUP:'mẫu giá',TREND_ALIGNMENT:'xu hướng đồng thuận',CONFIRMATION:'xác nhận',RISK_VERIFICATION:'xác minh rủi ro',OTHER:'điều kiện khác'};
  const exposure = {FLAT:'không có vị thế',OCCUPIED:'đã có vị thế',UNKNOWN:'chưa xác minh'};
  const time = stamp => Number.isFinite(Date.parse(stamp)) ? new Date(stamp).toLocaleTimeString('vi-VN',{hour:'2-digit',minute:'2-digit'}) : '—';
  if (e && m.result.final === 'HOLD') {
    line('V3.5 · Chẩn đoán HOLD' + (exposure[e.exposure] ? ' · Đầu lượt: '+exposure[e.exposure]+' (không phải phê duyệt)' : ''));
    if (e.main==='HOLD' && ('marketReason' in e || 'limitReason' in e)) {
      const market=reasons[e.marketReason], limit=reasons[e.limitReason];
      line('MARKET: '+(market||'Thiếu lý do')+' · LIMIT: '+(limit||'Thiếu lý do'));
      if (!market || !limit) line('So sánh chưa đủ · vẫn giữ HOLD');
    }
    if (waits[e.wait]) line('Đang chờ: '+waits[e.wait]+' · chỉ theo dõi');
    const votes=roles.slice(0,6).filter(([id])=>e.opinions?.[id]).map(([id,label])=>label+': '+e.opinions[id]);
    line('Main: '+(e.main||'—')+(e.main==='HOLD'?' · '+(reasons[e.reason]||reasons[e.marketReason]||reasons[e.limitReason]||'Không có lý do có cấu trúc'):'')+
      ' · Trader: '+(e.trader||'không rõ')+' · Challenger: '+(e.main==='HOLD' ? 'không có đề xuất để duyệt từ Main' : e.challenger?'duyệt đúng mã đề xuất':'chưa có phê duyệt khớp'));
    line('Quan điểm ghi rõ ('+votes.length+'/6): '+(votes.join(' · ')||'không có nhãn; không suy đoán từ vai trò'));
    if (e.trials) line('Thử nghiệm / chưa đối chiếu: '+e.trials+' · từ chối: '+e.trialRejected+
      ' · không phải kết quả của đề xuất cuối');
    line('Kiểm tra sơ bộ khớp: '+e.matching+' · từ chối: '+e.rejected+' · Khối lượng cuối: '+
      (e.finalCheck==='NOT_CHECKED'?'chưa kiểm tra':e.finalCheck));
  }
  const o=m.opportunity;
  if (o?.plan) {
    const labels={WAIT_CLOSE:'Chờ đóng nến',WAIT_RETEST:'Chờ kiểm tra lại vùng',CONFIRMED:'Đã xác nhận điều kiện',
      INVALIDATED:'Đã vô hiệu',EXPIRED:'Hết hạn',GAP:'Thiếu nến liên tiếp',REVIEWED:'Đã yêu cầu đánh giá lại',WITHDRAWN:'Đã rút kế hoạch'};
    const p=o.plan;
    line('Theo dõi M15 · '+(labels[o.phase]||'—')+' · không phải lệnh');
    line(p.side+' · vùng '+p.low+'–'+p.high+' · đóng '+(p.side==='BUY'?'trên '+p.high:'dưới '+p.low)+
      (p.retest?' rồi kiểm tra lại':'')+' · vô hiệu khi chạm '+p.invalidation+' · hết hạn '+time(new Date(o.expires).toISOString()));
    if (o.previous) line('Vùng trước: '+o.previous.low+'–'+o.previous.high);
    if (o.change) line('Thay đổi: '+o.change);
    if (Number.isFinite(o.lastClose)) line('Mốc M15 đã xử lý: '+time(new Date(o.lastClose).toISOString()));
    if (o.issue === 'NO_DATA') line(['WAIT_CLOSE','WAIT_RETEST'].includes(o.phase)
      ? 'Chưa xác nhận được nến M15 · NO_DATA' : 'Lỗi trước khi ngừng theo dõi: NO_DATA');
    else if (o.issue) line('Theo dõi: '+o.issue);
  }
  if (m.m15Checks?.length) {
    const causes = {FUTURE:'Thời gian mẫu đi trước đồng hồ Desk', STALE:'Dữ liệu cũ', MISSING:'Thiếu hoặc lệch mốc nến',
      FORMAT:'Dữ liệu sai định dạng', QUALITY:'Không đạt kiểm tra chất lượng', WRONG_SERIES:'Sai mã hoặc khung thời gian',
      TIMEOUT:'Quá thời gian đọc nến', READ_ERROR:'Không đọc được nến', GAP:'Bỏ lỡ một hoặc nhiều nến'};
    line('Lịch sử kiểm tra M15 · tối đa 3 lần gần nhất gặp lỗi');
    for (const check of m.m15Checks.slice(0,3)) {
      line(time(new Date(check.at).toISOString())+' · nến '+time(new Date(check.slot).toISOString())+' · '+
        (causes[check.reason]||'Chưa rõ nguyên nhân')+(Number.isFinite(check.leadMs)?' '+check.leadMs+' ms':'')+
        (check.recovered?' · đã nhận lại nến':''));
    }
  }
  if (m.holdHistory?.length > 1) {
    line('HOLD gần nhất trong phiên (kể cả lượt trùng):');
    for (const h of m.holdHistory.slice(0,3)) {
      line(time(h.at)+' · H1 '+time(h.h1)+(h.duplicate?' · trùng':'')+' · '+
        (h.stage==='AI_HOLD' && reasons[h.reason] || holdLabels[h.stage] || '—') + (waits[h.wait]?' · chờ '+waits[h.wait]:''));
    }
  }
  const s = m.frameShadow;
  if (m.dataIssue || !s?.frames || !s.counts || !patternLabels[s.pattern]) return;
  // gap_details distinguishes scheduled weekend/session breaks (not missing data, never
  // blocking) from real missing bars, which surface as DATA_GAP with frame, count, UTC span.
  const gapLines = [];
  for (const tf of ['H4','H1','M15']) {
    if (!(s.gaps?.[tf]>0)) continue;
    const details = Array.isArray(s.gapDetails?.[tf]) ? s.gapDetails[tf] : null;
    if (details && details.length === s.gaps[tf]) {
      for (const d of details) {
        if (d.kind === 'MISSING_BARS')
          gapLines.push('DATA_GAP · '+tf+' thiếu '+d.missing+' nến · '+d.from_utc+'..'+d.to_utc+' (UTC)');
        else
          gapLines.push(tf+': '+(d.kind==='WEEKEND_GAP'?'nghỉ cuối tuần':'nghỉ phiên theo lịch')+' · '+d.from_utc+'..'+d.to_utc+' (UTC) · không chặn phân tích');
      }
    } else {
      gapLines.push(tf+': '+s.gaps[tf]+' ('+
        (s.gapHints?.[tf]==='SESSION_POSSIBLE'?'khớp lịch nghỉ tham chiếu, chưa xác nhận từ broker':
          s.gapHints?.[tf]==='WEEKEND_POSSIBLE'?'có thể nghỉ cuối tuần':s.gapHints?.[tf]==='UNEXPLAINED'?'chưa rõ nguyên nhân':'chưa đủ mốc nến')+')');
    }
  }
  if (gapLines.length) line('Khoảng trống nến · '+gapLines.join(' · '));
  const states = ['H4','H1','M15'].map(tf => tf + ' ' + (frameLabels[s.frames[tf]] || '—'));
  line((s.pattern==='MISSING' ? 'Chỉ quan sát · ' : 'Ba khung · ') + states.join(' · ') + ' — ' + patternLabels[s.pattern]);
  if (s.counterTrend) line('Đề xuất ' + s.counterTrend + ' ngược cả H4 và H1.');
  const c = s.counts;
  line('Từ khi mở Desk: ' + c.total + ' lượt · có thể hồi ' + (c.PULLBACK_CANDIDATE || 0) +
    ' · có thể đảo chiều ' + (c.REVERSAL_CANDIDATE || 0) + ' · đề xuất ngược hai khung lớn ' + (c.counterTrend || 0));
}
function renderMarkets() {
  const rows = state.markets;
  const active = rows.filter((m) => m.running).length;
  const ready = rows.filter((m) => !m.running && !m.dataIssue).length;
  if (!connected) {
    $("market-count").textContent = "";
    $("analyze-now").disabled = true;
    $("analyze-now").textContent = "Phân tích tất cả";
    $("analysis-note").textContent = "Chờ xác nhận lại trạng thái trước khi phân tích.";
    $("market-list").textContent = "Chưa lấy được danh sách mã.";
    $("analysis-feedback").textContent = "";
    return;
  }
  const locked = requesting || state.paused || state.budgetBlocked;
  $("market-count").textContent = active + " đang chạy · " + ready + " có thể kiểm tra";
  $("analyze-now").disabled = locked || !ready;
  $("analyze-now").textContent = "Phân tích tất cả" + (ready ? " (" + ready + " mã)" : "");
  $("analysis-note").textContent = state.budgetBlocked ? "Chỉ theo dõi dữ liệu. AI đang khóa vì chưa có ngân sách cho chu kỳ."
    : state.paused ? "Desk đang tạm dừng. Bấm Tiếp tục để phân tích."
    : state.auto && state.tradingEnabled && !state.estop
      ? state.scannerDemo ? 'Auto DEMO chỉ áp dụng cho Top 1 mới. Năm mã chính chỉ phân tích.' : "⚠ Tự động đặt lệnh đang bật. Mỗi mã có thể tạo lệnh thật."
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
    const label = m.failed ? (m.failureReason || "Phân tích lỗi")
      : m.result ? (m.result.displayStatus === "DATA_HOLD" ? "Dữ liệu bị chặn" : "Đã xong")
      : m.running ? (m.completed === m.total ? "Đang tổng hợp" : "Đang phân tích") : m.dataIssue || "Sẵn sàng";
    status.textContent = staleHold ? "Báo giá hiện tại hợp lệ · Lượt trước: " + count
      : label + (m.running || m.result || m.failed ? " · " + count : "");
    if (m.dataIssue && m.dataIssue !== label) status.appendChild(document.createElement("small")).textContent = m.dataIssue;
    const recovery = {
      queued: 'Chờ phục hồi · 0/1 · cần dữ liệu mới và đủ ngân sách',
      running: 'Đang phục hồi · 1/1', exhausted: 'Đã hết lượt phục hồi · 1/1',
      expired: 'Đã hết thời gian chờ phục hồi', cancelled: 'Đã hủy phục hồi'
    }[m.recovery];
    if (recovery) status.appendChild(document.createElement('small')).textContent = recovery;
    const lastReason = m.result?.dataReason;
    if (lastReason && m.dataIssue !== "DATA_HOLD: " + lastReason)
      status.appendChild(document.createElement("small")).textContent = "Lần phân tích trước: " + lastReason;
    if (m.feeIssue) status.appendChild(document.createElement("small")).textContent = m.feeIssue;
    const h1 = [];
    const clock = t => new Date(t).toLocaleTimeString('vi-VN', {hour12:false});
    const close = Date.parse(m.analyzedH1Close);
    if (Number.isFinite(close) && Number.isFinite(Date.parse(m.startedAt))) {
      h1.push('H1 ' + clock(close - 3600000) + '–' + clock(close) + ' · Bắt đầu ' + clock(m.startedAt));
    }
    const next = Date.parse(m.nextH1Close);
    if (!m.dataIssue && Number.isFinite(next)) {
      h1.push(next > Date.now() ? 'H1 dự kiến đóng ' + clock(next) : 'Chờ MT5 xác nhận nến H1 mới');
    }
    if (h1.length) status.appendChild(document.createElement('small')).textContent = h1.join(' · ');
    result.textContent = "—";
    if (m.dataIssue || m.failed) {
      result.textContent = m.failed ? 'AI_ERROR' : m.dataIssue && !m.dataIssue.startsWith('BLOCKED:') ? 'DATA_HOLD' : 'BLOCKED';
    } else if (m.result) {
      const badge = document.createElement("span");
      badge.className = "badge " + (m.result.displayStatus || m.result.final);
      badge.textContent = (staleHold ? "Lượt trước: " : "") + summaryStatus(m.result);
      result.replaceChildren(badge);
      result.appendChild(document.createElement("small")).textContent = new Date(m.result.at).toLocaleTimeString("vi-VN")
        + (m.result.duplicate ? " · Trùng, không gửi lại" : "");
    }
    renderObservation(status, m);
    button.disabled = locked || m.running || !!m.dataIssue;
    button.setAttribute("aria-label", "Phân tích " + m.symbol);
    button.onclick = () => requestAnalysis({ symbol: m.symbol });
  });
}

async function requestAnalysis(target) {
  if (!connected || requesting || state.paused || state.budgetBlocked) return;
  if (!state.scannerDemo && state.tradingEnabled && state.auto && !state.estop &&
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
  const msg = next && state.scannerDemo ? 'BẬT Auto DEMO cho Top 1 mới? Chỉ MARKET sau 5 HOLD, Main + 8 và Risk Engine. Tối đa 1% / 1 vị thế. Không tự quản vị thế.' : next
    ? "BẬT giao dịch TIỀN THẬT? Tín hiệu mới đủ 8/8, có SL và qua kiểm tra rủi ro sẽ được gửi không hỏi lại. TP tùy chọn: nếu không đặt TP, broker không tự chốt ở mức lợi nhuận cố định. " + (state.portfolio ? "Tối đa 1 vị thế/mã, 1% mỗi lệnh, tổng 4%." : "Tối đa 1 vị thế hoặc 1 lệnh chờ, rủi ro ước tính ≤ 1%.") + (state.liveLimits ? " Bao gồm cả MARKET và LIMIT thật. LIMIT có thể khớp trong 60 phút dù Desk đã dừng hoặc Auto đã tắt." : "")
    : "Tắt Auto? Không gửi lệnh mới, không hủy lệnh đã gửi hoặc đóng vị thế.";
  if (!confirm(msg)) return;
  try { await api("/api/auto-trade", { auto: next }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

$("estop").onclick = async () => {
  // Never unlock based on a snapshot from before a disconnect.
  const next = !connected || !state.estop;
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
    ? "BẬT AI tự quản vị thế trên tài khoản THẬT? Desk sẽ TỰ THỰC HIỆN trên vị thế đang mở: điều chỉnh TP nếu đã có, siết SL, chốt 50% một lần khi đạt ≥ 1R nếu hợp lệ, và đóng toàn bộ kể cả khi đang lỗ. Chỉ áp dụng khi vị thế có kế hoạch quản lý. Hoạt động độc lập với Tự động đặt lệnh. Không thể hoàn tác." + (state.liveLimits ? " AI cũng có thể hủy sớm lệnh LIMIT chưa khớp của Desk." : "")
    : "Tắt AI tự quản vị thế? Thao tác tự động tiếp theo sẽ dừng; thao tác đã thực hiện không thể hoàn tác.";
  if (!confirm(msg)) return;
  try { await api("/api/position-mgmt", { on: next }); } catch (e) { alert("Lỗi: " + e.message); }
  poll();
};

poll();
setInterval(() => { if (!activePoll) void poll(); }, 3000);

// The browser never supplies a provider URL or key to the 8795 profile.
let fullState = null, switchingModel = false, refreshingModels = false;
const choice = $('full-choice'), saveFull = $('full-save'), refreshFull = $('full-refresh');
const catalogNotes = {
  unloaded:'Bấm Tải model từ ViLao để xem danh sách.', loading:'Đang tải danh sách ViLao…',
  expired:'Danh sách đã hết hạn. Hãy tải lại.', failed:'Không tải được danh sách ViLao. Kiểm tra kết nối và quyền của key.'
};
const modelLocks = {
  pause:'Desk chưa tạm dừng', analysis:'đang phân tích', auto:'đang bật tự động đặt lệnh',
  management:'đang bật AI tự quản vị thế', emergency:'đang dừng khẩn cấp', positions:'còn vị thế mở',
  uncertain:'chưa rõ kết quả lệnh', stopping:'Desk đang dừng', writing:'đang xử lý lệnh',
  review:'đang đánh giá LIMIT', managing:'đang đánh giá vị thế', orderLock:'còn khóa xác minh lệnh',
  limit:'còn LIMIT hoặc nhật ký LIMIT cần xác minh', stale:'chưa xác minh được vị thế trong 25 giây qua'
};
let fullIds = new Set();
function updateFullButton() {
  const info = fullState;
  if (!connected || !info) {
    choice.disabled = saveFull.disabled = refreshFull.disabled = true;
    return;
  }
  const loading = refreshingModels || info.catalog === 'loading';
  refreshFull.disabled = loading || switchingModel || !info.catalog || info.catalog === 'fixed';
  const catalogNote = loading ? catalogNotes.loading : catalogNotes[info.catalog];
  choice.disabled = !!catalogNote || !fullIds.size;
  const reasons = [];
  if (switchingModel) reasons.push('đang xác nhận thay đổi');
  if (catalogNote) reasons.push(catalogNote);
  else if (fullIds.size <= Number(fullIds.has(info.current))) reasons.push('không có model thay thế');
  if (!state.paused) reasons.push(modelLocks.pause);
  if (state.analyzing !== false) reasons.push(state.analyzing ? modelLocks.analysis : 'chưa rõ trạng thái phân tích');
  if (state.auto) reasons.push(modelLocks.auto);
  if (state.autoPm) reasons.push(modelLocks.management);
  if (state.estop) reasons.push(modelLocks.emergency);
  if (state.positions.length) reasons.push(modelLocks.positions);
  const serverReason = modelLocks[info.lockReason];
  if (serverReason && !reasons.includes(serverReason)) reasons.push(serverReason);
  if (info.ready !== true && !reasons.length) reasons.push('Desk chưa xác nhận an toàn (lệnh, LIMIT hoặc dữ liệu vị thế)');
  if (!reasons.length && (!fullIds.has(choice.value) || choice.value === info.current)) reasons.push('chọn model khác để áp dụng');
  saveFull.disabled = reasons.length > 0;
  const note = (choice.disabled ? '' : fullIds.size+' model · ') + (saveFull.disabled
    ? 'Khóa áp dụng: '+reasons.join(' · ') : 'Chỉ đổi trong phiên này. Kiểm tra hỗ trợ công cụ và chi phí trước khi đổi.');
  if ($('full-note').textContent !== note) $('full-note').textContent = note;
}
function renderFullModel(info) {
  if (info && fullState && info.revision < fullState.revision) { updateFullButton(); return; }
  $('full-panel').hidden = !info;
  if (!info || !fullState || info.revision !== fullState.revision) {
    fullIds = new Set(info?.choices);
    choice.innerHTML = info ? '<option value="">Chọn model…</option>'+info.choices.map(id => '<option>'+esc(id)+'</option>').join('') : '';
    choice.value = info && fullIds.has(info.current) ? info.current : '';
    $('full-current').textContent = info?.current ?? '';
    $('full-result').textContent = $('full-note').textContent = '';
  }
  fullState = info;
  updateFullButton();
}
async function fullRequest(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    return await api(path, body, controller.signal);
  } catch (error) {
    // A timed-out POST may have succeeded. Supersede any pre-action poll;
    // never replay the POST or unlock against a cached snapshot.
    await poll();
    throw error;
  } finally { clearTimeout(timer); }
}
refreshFull.onclick = async () => {
  if (refreshFull.disabled || !fullState || !connected) return;
  refreshingModels = true;
  updateFullButton();
  $('full-result').textContent = 'Đang tải…';
  try {
    const info = await fullRequest('/api/full-model/refresh',{revision:fullState.revision});
    if (connected && fullState) renderFullModel(info);
    $('full-result').textContent = '';
  } catch { $('full-result').textContent = 'Chưa nhận được danh sách. Vui lòng tải lại.'; }
  finally { refreshingModels = false; updateFullButton(); }
};
choice.onchange = updateFullButton;
saveFull.onclick = async () => {
  updateFullButton();
  if (saveFull.disabled) return;
  const model = choice.value, revision = fullState.revision;
  if (!confirm('Đổi Main và cả 8 chuyên gia sang '+model+' cho phiên này? Chi phí có thể thay đổi.')) return;
  switchingModel = true;
  updateFullButton();
  try {
    const info = await fullRequest('/api/full-model',{model,revision});
    if (connected && fullState && info.current === model && info.revision === revision+1 && info.revision >= fullState.revision) {
      renderFullModel(info);
      $('full-result').textContent = 'Đã đổi cho Main + 8. Desk không tự bật Auto.';
    }
  } catch { $('full-result').textContent = 'Chưa xác nhận thay đổi. Kiểm tra model đang dùng trước khi thử lại.'; }
  finally { switchingModel = false; updateFullButton(); }
};

// Standard Desk supports both bulk fill and individual overrides.
const AGENTS = ["main","fx-trend-analyst","fx-technical-analyst","fx-macro-analyst","fx-sentiment-analyst","fx-bull-researcher","fx-bear-researcher","fx-trader-agent","fx-risk-challenger"];
const wrap = $("mc-models");
let modelFormReady = false;
function initModelForm() {
  modelFormReady = true;
  wrap.innerHTML = AGENTS.map((a) =>
    '<label class="muted" style="display:flex;flex-direction:column;gap:4px;font-size:13px">' + esc(a)
    + '<input data-agent="' + esc(a) + '" placeholder="model id (vd occ/, mx/)"></label>'
  ).join("");
  fetch("/api/model-config").then((r) => r.json()).then((c) => {
    $("mc-keystate").textContent = c.hasApiKey ? "(key đã đặt)" : "(chưa có key riêng)";
  }).catch(() => {});
}

$('mc-fill').onclick = () => {
  if (!connected || state.session) return;
  const model = $('mc-full').value.trim();
  if (!model) { $('mc-result').textContent = 'Nhập ID model chung trước.'; return; }
  for (const input of wrap.querySelectorAll('input[data-agent]')) input.value = model;
  $('mc-result').textContent = 'Đã điền Main và 8 chuyên gia. Bấm Lưu cấu hình model để áp dụng.';
};
$("mc-save").onclick = async () => {
  if (!connected || state.session) return;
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

export const deskPage = PAGE;

export type WebDeps = {
  uiOnlyRoutes?: { role: string; model: string; status: "BLOCKED" }[];
  runner: ForexDeskRunner;
  diagnostics?: { snapshot(): unknown };
  worker?: () => { lastPollAt: string | null; pollSeconds: number; usage: unknown; events: string[] };
  queue: Pick<OrderQueue, "snapshot" | "dismiss" | "clear">;
  live?: { session: string; scannerDemo?: true; status(): string; blocked(): boolean; managementStatus?(): string; limitStatus?(): string; liveLimits?: boolean; portfolio?: boolean;
    manual?: { view(): {ticket:number;revision:number;selected:boolean;message:string} | null;
      action(ticket:number, revision:number, on:boolean):boolean; stop():void };
    capital?(): Record<string, unknown> | null;
    shadow?(): Record<string, unknown> | null;
    updates?: { page(): string; status(): Record<string, unknown>; action(kind: string, revision: number): boolean };
    starting?(): boolean;
    release?: { status(): Record<string, unknown>; action(kind: string, revision: number): boolean; queued(): boolean; cancel(): void };
    fullModel?: {
      status(): { current: string; choices: string[]; revision: number; ready: boolean; catalog?: string; lockReason?: string };
      refresh?(revision: number): Promise<boolean>;
      select(model: string, revision: number): boolean;
    };
  };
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
         !["/api/auto-trade", "/api/emergency-stop", "/api/toggle", "/api/analyze-now", "/api/position-mgmt", "/api/manual-advice", "/api/full-model", "/api/full-model/refresh", "/api/updates", "/api/release"].includes(url.pathname)))) {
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
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(deps.live?.updates?.page() ?? PAGE);
    return;
  }
  if (req.method === 'POST' && deps.live?.release) {
    const release = deps.live.release;
    if (url.pathname === '/api/emergency-stop') release.cancel();
    else if (deps.live.starting?.() || (release.queued() && url.pathname !== '/api/release')) {
      res.writeHead(409).end('Desk update pending'); return;
    }
    if (url.pathname === '/api/release') {
      const body = await readBody(req).catch(() => null) as {action?: unknown; revision?: unknown} | null;
      if (!body || Object.keys(body).length !== 2 || typeof body.action !== 'string' ||
          !['check','install','preserve','restore','cancel'].includes(body.action) ||
          typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) {
        res.writeHead(400).end(); return;
      }
      const ok = release.action(body.action, body.revision);
      res.writeHead(ok ? 200 : 409, {'content-type':'application/json; charset=utf-8'}).end(JSON.stringify(release.status()));
      return;
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/updates' && deps.live?.updates) {
    const body = await readBody(req).catch(() => null) as {action?: unknown; revision?: unknown} | null;
    if (!body || Object.keys(body).length !== 2 || typeof body.action !== 'string' ||
        !['check','apply','queue','cancel','restore'].includes(body.action) ||
        typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) {
      res.writeHead(400).end(); return;
    }
    const updates = deps.live.updates;
    const ok = updates.action(body.action, body.revision);
    res.writeHead(ok ? 200 : 409, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(updates.status()));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    const snapshot = deps.queue.snapshot();
    const markets = deps.runner.analysisStatus();
    const state = {
      uiOnlyRoutes: deps.uiOnlyRoutes,
      liveSession: deps.live?.session, liveStatus: deps.live?.status(), limitStatus: deps.live?.limitStatus?.(),
      liveLimits: deps.live?.liveLimits === true, portfolio: deps.live?.portfolio === true,
      scannerDemo: deps.live?.scannerDemo === true,
      fullModel: deps.live?.fullModel?.status(),
      manualAdvice: deps.live?.manual?.view() ?? null,
      managementAvailable: !!deps.live?.managementStatus,
      managementStatus: deps.live?.managementStatus?.(),
      capital: deps.live?.capital?.() ?? null,
      shadow: deps.live?.shadow?.() ?? null,
      updates: deps.live?.updates?.status(),
      release: deps.live?.release?.status(),
      worker: deps.worker?.(),
      diagnostics: deps.diagnostics?.snapshot() ?? null,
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
  if (req.method === 'POST' && url.pathname === '/api/manual-advice') {
    const adviser = deps.live?.manual;
    if (!adviser || deps.live?.scannerDemo) { res.writeHead(403).end(); return; }
    const body = await readBody(req).catch(() => null) as {ticket:number;revision:number;on:boolean} | null;
    if (!body || Object.keys(body).length !== 3 || !Number.isSafeInteger(body.ticket) || body.ticket <= 0 ||
        !Number.isSafeInteger(body.revision) || body.revision < 0 || typeof body.on !== 'boolean') {
      res.writeHead(400).end(); return;
    }
    if ((body.on && (deps.runner.paused || deps.controller.snapshot().emergencyStop || deps.live?.blocked())) ||
        !adviser.action(body.ticket,body.revision,body.on)) {
      res.writeHead(409).end('Vị thế hoặc quyền đã thay đổi.'); return;
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({on:body.on})); return;
  }
  if (req.method === "POST" && url.pathname === "/api/toggle") {
    const body = (await readBody(req)) as { paused?: boolean };
    if (typeof body?.paused !== 'boolean') { res.writeHead(400).end(); return; }
    if (deps.live && body.paused) {
      deps.live.manual?.stop();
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
    if (body.stop) deps.live?.manual?.stop();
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
  if (req.method === "POST" && url.pathname === "/api/full-model/refresh") {
    const pool = deps.live?.fullModel;
    if (!pool?.refresh) { res.writeHead(403).end(); return; }
    const body = await readBody(req) as { revision?: number };
    if (typeof body?.revision !== 'number' || !Number.isSafeInteger(body.revision) || Object.keys(body).length !== 1) {
      res.writeHead(400).end(); return;
    }
    if (!await pool.refresh(body.revision)) { res.writeHead(409).end(); return; }
    res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify(pool.status()));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/full-model") {
    const pool = deps.live?.fullModel;
    if (!pool) { res.writeHead(403).end(); return; }
    const body = await readBody(req) as { model?: string; revision?: number };
    if (!body || typeof body.model !== 'string' || typeof body.revision !== 'number' ||
        !Number.isSafeInteger(body.revision) || Object.keys(body).length !== 2) {
      res.writeHead(400).end(); return;
    }
    const flags = deps.controller.snapshot();
    if (!deps.runner.paused || deps.runner.analyzing || flags.autoEntry || flags.autoPositionManagement ||
        flags.emergencyStop || !pool.select(body.model, body.revision)) {
      res.writeHead(409).end('Không thể đổi model. Kiểm tra trạng thái Desk và tải lại.'); return;
    }
    log('web: changed model for Main + 8');
    res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify(pool.status()));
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
