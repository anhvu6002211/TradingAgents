import { createSimulator } from "./simulator.js";

// Also usable as a standalone file. No Desk scripts, account state or network access.
export const simulatorPage = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mô phỏng BTCUSDc</title>
<style>
:root { color-scheme: dark; --ink:#e6e9ee; --muted:#adbed1; --line:#364659; --accent:#52a2ef; --panel:#1a212b; --bg:#10141a }
* { box-sizing:border-box }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.5 system-ui,sans-serif; font-variant-numeric:tabular-nums }
main { max-width:1020px; margin:auto; padding:24px 16px }
header,.row { display:flex; align-items:center; gap:10px; flex-wrap:wrap }
header { justify-content:space-between; margin-bottom:18px }
h1,h2,p { margin:0 } h1 { font-size:23px } h2 { font-size:16px; margin-bottom:12px }
p, label, small, th, dt { color:var(--muted); font-size:13px }
mark { display:inline-block; background:#ffcf80; color:#241701; border-radius:5px; font-size:12px; padding:3px 8px; vertical-align:middle; letter-spacing:.06em }
section { min-width:0; background:var(--panel); border:1px solid #293747; padding:18px; border-radius:12px }
.grid,dl,.pair { display:grid; gap:14px; grid-template-columns:repeat(2,minmax(0,1fr)) }
dl { grid-template-columns:repeat(5,minmax(0,1fr)); margin:0 0 16px }
dd { margin:2px 0 0; font-size:clamp(16px,2.1vw,22px); font-weight:650; overflow-wrap:anywhere }
input,button,select { color:inherit; font:inherit; min-width:0; min-height:40px; padding:8px 10px; border:1px solid var(--line); border-radius:7px; background:var(--bg) }
input,select { display:block; width:100%; margin-top:4px; color:var(--ink); font-size:16px }
button { cursor:pointer; font-weight:600; background:#2a405a }
button:enabled:hover { filter:brightness(1.2) } button:disabled { opacity:.48; cursor:not-allowed }
button:focus-visible,input:focus-visible,select:focus-visible { outline:2px solid var(--accent); outline-offset:2px }
#place { background:#176647; width:100% } #place.sell { background:#993f47 }
#reset { background:transparent } #close { background:#593842 }
#quote { align-items:end } #quote label { flex:1 1 124px } #quote button { flex:auto }
#notice { min-height:42px; padding:10px 2px; color:#bfddfc } #notice.error { color:#ffb6ad }
.pair { align-items:end; margin-bottom:12px }
#order p,#active p { margin:8px 0 } #summary { font-size:17px; font-weight:600 }
#levels { display:flex; gap:6px 16px; flex-wrap:wrap; margin-top:6px }
progress { display:block; width:100%; height:12px; accent-color:var(--accent); margin:6px 0 12px }
#history { margin-top:14px } .scroll { overflow:auto; max-height:310px }
table { border-collapse:collapse; width:100%; text-align:right; white-space:nowrap }
td, th { padding:8px; border-bottom:1px solid var(--line) } th { position:sticky; top:0; background:var(--panel) }
:is(td,th):nth-child(2) { text-align:left } .gain { color:#91dfb6 } .loss { color:#ffb6ad }
footer { margin-top:14px; line-height:1.75 }
@media(max-width:720px) { .grid { grid-template-columns:minmax(0,1fr) } dl { grid-template-columns:repeat(2,minmax(0,1fr)) } section { padding:14px } main { padding-top:14px } input,select { padding:7px } .pair { gap:8px } }
</style>
</head>
<body>
<main>
<header><div><h1>BTCUSDc <mark>MÔ PHỎNG</mark></h1><p>Giá giả lập · Không kết nối MT5 hay AI · Không gửi lệnh thật</p></div><button id="reset">Đặt lại phiên</button></header>
<section aria-label="Báo giá và kết quả mô phỏng">
  <dl>
    <div><dt>Bid</dt><dd id="bid"></dd></div><div><dt>Ask</dt><dd id="ask"></dd></div>
    <div><dt>Equity (USD)</dt><dd id="equity"></dd></div><div><dt>Lãi/lỗ mở</dt><dd id="floating"></dd></div><div><dt>Đã chốt (USD)</dt><dd id="realized"></dd></div>
  </dl>
  <div class="row" id="quote">
    <label>Bid giả lập (USD)<input id="next" type="number" min="0.01" step="0.01"></label>
    <button id="move">Áp dụng giá</button><button data-delta="-100">−100</button><button data-delta="100">+100</button>
    <button id="jump" hidden></button>
  </div>
</section>
<p id="notice" role="status" aria-live="polite"></p>
<div class="grid">
<section id="order">
  <h2 id="orderTitle">Đặt lệnh mô phỏng</h2>
  <div class="pair">
    <label>Hướng<select id="side"><option>BUY</option><option>SELL</option></select></label>
    <label>Loại lệnh<select id="kind"><option>MARKET</option><option>LIMIT</option></select></label>
    <label>Giá vào<input type="number" id="entry" step="0.01"></label>
    <label>Khối lượng (lot)<input type="number" id="lots" min="0.01" step="0.01" value="0.20"></label>
    <label>Cắt lỗ (SL)<input type="number" id="sl" step="0.01"></label>
    <label>Chốt lời (TP)<input type="number" id="tp" step="0.01"></label>
  </div>
  <p id="risk"></p><button id="place"></button><p id="rule"></p>
</section>
<section aria-label="Quản lý vị thế">
  <h2>Quản lý vị thế mô phỏng</h2>
  <div id="summary"></div><div id="levels"></div>
  <p id="guide"></p>
  <button id="cancel" hidden>Hủy lệnh chờ</button>
  <div id="active" hidden>
    <p id="progressText"></p><progress id="progress" aria-labelledby="progressText" max="1"></progress>
    <div class="pair">
      <label>SL mới<input type="number" step="0.01" id="newSL"></label><button id="tighten">Dời SL</button>
      <label>TP mới<input type="number" step="0.01" id="newTP"></label><button id="extend">Nới TP</button>
    </div>
    <p id="protection"></p><p id="halfReason"></p>
    <div class="row"><button id="half">Chốt 50%</button><button id="close">Đóng vị thế</button></div>
  </div>
</section>
</div>
<section id="history">
  <h2>Nhật ký lãi/lỗ · USD sau phí</h2>
  <p id="empty">Chưa có giao dịch mô phỏng.</p>
  <div class="scroll"><table id="ledger" hidden>
    <thead><tr><th>#</th><th>Thao tác</th><th>Hướng</th><th>Giá</th><th>Lot</th><th>Lãi/lỗ</th><th>Lũy kế</th></tr></thead>
    <tbody id="rows"></tbody>
  </table></div>
</section>
<footer><p>Vốn giả lập 10,000 USD · 1 lot = 1 BTC · Bước 0.01 lot · Spread 20 USD · Phí giả định 10 USD/lot cho cả vòng, phân bổ theo lượng đóng.</p>
<p>Giá đi liên tục qua các mức, không trượt giá. BUY thoát theo Bid, SELL thoát theo Ask. 1R là khoảng cách từ giá vào đến SL ban đầu.</p>
<p>Chỉ giữ một lệnh chờ hoặc một vị thế. Nhật ký nằm trong tab này và mất khi tải lại hoặc đặt lại phiên.</p></footer>
</main>
<script>
'use strict';
const sim = (${createSimulator.toString()})();
const el = id => document.getElementById(id);
const number = id => el(id).valueAsNumber;
const set = (id, value) => { el(id).textContent = value; };
const fmt = n => n.toLocaleString('en-US', { minimumFractionDigits:2, maximumFractionDigits:2 });
const signed = n => (n > 0 ? '+' : '') + fmt(n);
function money(node, n) {
  node.textContent = signed(n);
  node.className = n > 0 ? 'gain' : n < 0 ? 'loss' : '';
}
function notice(text, error = false) {
  set('notice', text);
  el('notice').classList.toggle('error', error);
}
const buy = () => el('side').value === 'BUY';
const limit = () => el('kind').value === 'LIMIT';
function estimate() {
  const s = sim.state();
  if (s.pending || s.position) return set('risk', 'Đã dùng 1/1 suất. Hủy hoặc đóng trước khi đặt tiếp.');
  const risk = sim.estimateRisk(number('entry'), number('sl'), number('lots'));
  set('risk', 'Rủi ro dự kiến: ' + (Number.isFinite(risk) && risk > 0 ? fmt(risk) : '—') + ' / ' + fmt(s.riskLimit) + ' USD (1% Equity)');
}
function defaults() {
  const s = sim.state();
  const d = buy() ? 1 : -1;
  const entry = (buy() ? s.ask : s.bid) - (limit() ? d * 100 : 0);
  el('entry').value = entry.toFixed(2);
  el('entry').readOnly = !limit();
  el('sl').value = (entry - d * 430).toFixed(2);
  el('tp').value = (entry + d * 900).toFixed(2);
  set('place', 'Mô phỏng ' + el('side').value + ' ' + el('kind').value);
  el('place').classList.toggle('sell', !buy());
  set('rule', limit() ? (buy() ? 'BUY LIMIT dưới Ask, khớp khi Ask ≤ giá đặt.' : 'SELL LIMIT trên Bid, khớp khi Bid ≥ giá đặt.') + ' Tối đa 250 USD từ báo giá.' : 'Khớp ngay theo ' + (buy() ? 'Ask.' : 'Bid.'));
  estimate();
}
function historyRows(journal) {
  el('empty').hidden = journal.length > 0;
  el('ledger').hidden = !journal.length;
  const rows = el('rows');
  if (!journal.length) rows.replaceChildren();
  for (let i = rows.children.length; i < journal.length; i++) {
    const e = journal[i];
    const row = rows.insertRow(0);
    for (const value of [i+1, e.action, e.side, fmt(e.price), fmt(e.lots)]) row.insertCell().textContent = value;
    if (e.pnl === null) row.insertCell().textContent = '—';
    else money(row.insertCell(), e.pnl);
    money(row.insertCell(), e.total);
  }
}
function render(before) {
  const s = sim.state();
  const p = s.position;
  const o = p || s.pending;
  const b = o?.side === 'BUY';
  const d = b ? 1 : -1;
  for (const key of ['bid','ask','equity']) set(key, fmt(s[key]));
  for (const key of ['realized','floating']) money(el(key), s[key]);
  el('next').value = s.bid.toFixed(2);
  for (const field of document.querySelectorAll('#order input, #order select, #place')) field.disabled = !!o;
  if (!before || (!o && (before.pending || before.position)) || (!o && !limit() && s.bid !== before.bid)) defaults();
  else estimate();
  set('orderTitle', o ? 'Thông số lệnh ban đầu' : 'Đặt lệnh mô phỏng');
  set('summary', o ? (p ? 'Đang mở · ' : 'Đang chờ · ') + o.side + ' ' + o.kind + ' · ' + fmt(o.lots) + ' lot' : 'Chưa có vị thế');
  set('levels', o ? 'Vào ' + fmt(o.entry) + ' · SL ' + fmt(o.sl) + ' · TP ' + fmt(o.tp) : '');
  set('guide', !o ? 'Thử BUY MARKET, đưa giá tới +1R, rồi dời SL tới mức bù phí để nới TP hoặc chốt 50%.' : p ? '' : 'Chờ ' + (b ? 'Ask ≤ ' : 'Bid ≥ ') + fmt(o.entry) + '. Thay đổi Bid giả lập để thử khớp.');
  el('cancel').hidden = !s.pending;
  el('active').hidden = !p;
  el('jump').hidden = !o;
  if (s.pending) set('jump', 'Đưa giá tới LIMIT');
  if (p) {
    const a = s.protection;
    if (!before?.position) {
      el('newSL').value = a.safeSL.toFixed(2);
      el('newTP').value = (p.tp + d * 300).toFixed(2);
    }
    const target = p.entry + d * p.initialRisk;
    const ratio = a.progress / p.initialRisk;
    set('jump', 'Đưa giá tới +1R');
    el('jump').hidden = ratio >= 1 || d * (p.tp - target) <= 0;
    set('progressText', 'Hiện tại ' + signed(ratio) + 'R · +1R tại ' + (b ? 'Bid ' : 'Ask ') + fmt(target));
    el('progress').value = Math.max(0, Math.min(1, ratio));
    set('protection', (a.protectedSL ? '✓ Đủ bù phí' : 'Cần bảo vệ trước khi nới TP') + ' · SL ' + (b ? '≥ ' : '≤ ') + fmt(a.safeSL));
    set('halfReason', a.halfBlock || 'Đủ điều kiện chốt 50% một lần.');
    el('half').disabled = !!a.halfBlock;
    el('extend').disabled = !a.protectedSL;
  }
  historyRows(s.journal);
  const changes = s.journal.slice(before?.journal.length || 0);
  notice(changes.map(e => e.action + ' ' + e.side + ' tại ' + fmt(e.price) + (e.pnl === null ? '' : ' · ' + signed(e.pnl) + ' USD')).join(' → ') || (o ? 'Đã cập nhật báo giá mô phỏng.' : 'Chọn hướng và loại lệnh để bắt đầu.'));
}
function run(action) {
  const before = sim.state();
  try { action(before); } catch (error) { notice(error.message, true); return; }
  render(before);
}
for (const id of ['kind','side']) el(id).onchange = defaults;
for (const id of ['entry','lots','sl']) el(id).oninput = estimate;
el('place').onclick = () => run(() => sim.place(el('side').value, el('kind').value, number('entry'), number('sl'), number('tp'), number('lots')));
el('move').onclick = () => run(() => sim.move(number('next')));
for (const btn of document.querySelectorAll('[data-delta]')) btn.onclick = () => run(s => sim.move(+(s.bid + Number(btn.dataset.delta)).toFixed(2)));
el('jump').onclick = () => run(s => {
  const o = s.pending || s.position;
  const b = o.side === 'BUY';
  const targetBid = s.pending ? o.entry - (b ? s.spread : 0) : o.entry + (b ? o.initialRisk : -o.initialRisk - s.spread);
  sim.move(+targetBid.toFixed(2));
});
el('cancel').onclick = () => run(() => sim.cancel());
el('tighten').onclick = () => run(() => sim.manage('SL', number('newSL')));
el('extend').onclick = () => run(() => sim.manage('TP', number('newTP')));
el('half').onclick = () => run(() => sim.manage('HALF'));
el('close').onclick = () => run(() => sim.manage('CLOSE'));
el('reset').onclick = () => {
  if (!confirm('Xóa lệnh, vị thế và nhật ký mô phỏng trong tab này?')) return;
  sim.reset();
  el('side').value = 'BUY'; el('kind').value = 'MARKET'; el('lots').value = '0.20';
  render();
};
render();
</script>
</body>
</html>`;
