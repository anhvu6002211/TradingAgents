// Local monitor for read-real-once.ps1 -Monitor. No model, trading, or queue modules.
import { createServer } from 'node:http';
import { Mt5McpClient } from '../.forex-desk/full-astra-offline-build/forex/mt5-mcp-client.js';

const env = process.env;
const symbols = ['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'];
if (env.MT5_TRADING_ENABLED !== '0' || env.MT5_PASSWORD || env.TRADINGAGENTS_MODEL_API_KEY ||
    !env.MT5_TERMINAL_PATH || !env.MT5_PYTHON || !/^\d+$/.test(env.MT5_LOGIN ?? '') ||
    !/^Exness-MT5Real\d+$/.test(env.MT5_SERVER ?? '') || env.MT5_ALLOWED_SYMBOLS !== symbols.join(',') ||
    env.FOREX_AI_MAX_RUNS_PER_DAY !== '0') throw Error('Use read-real-once.ps1 -Monitor with trading and AI disabled');

const mt5 = new Mt5McpClient({readOnlyAccount:'real',requestTimeoutMs:15000});
const controller = new AbortController();
const {signal} = controller;
const real = a => a?.account_type === 'real' && a.server === env.MT5_SERVER && a.currency === 'VNC';
const fresh = t => Date.now() >= Date.parse(t) && Date.now()-Date.parse(t) <= 30000;
let data = {issue:'Đang kết nối MT5'}, timer;
async function poll() {
  let issue = 'Không kết nối được MT5';
  try {
    const h = await mt5.callTool('mt5_health_check',{},signal);
    if (h.connected !== true) throw Error();
    issue = 'Không xác nhận được REAL, VNC hoặc chế độ chỉ đọc';
    if (!real(h.account) || h.bridge_mode !== 'read-only') throw Error();
    issue = 'Không đọc được trạng thái tài khoản REAL';
    const a = await mt5.callTool('mt5_get_account_snapshot',{},signal);
    if (!real(a) || !fresh(a.as_of_utc) || ![a.balance,a.equity,a.margin_free,a.floating_profit].every(Number.isFinite)) throw Error();
    issue = 'Không đọc được dữ liệu thị trường';
    const market = await mt5.callTool('mt5_poll_state',{symbols},signal);
    if (!market?.symbols || !fresh(market.as_of_utc) || !fresh(a.as_of_utc)) throw Error();
    data = {a,market};
  } catch { data = {issue}; }
  finally { if (!signal.aborted) timer = setTimeout(poll,10000); }
}
const time = value => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0,19).replace('T',' ') : '—';
const money = value => value.toLocaleString('vi-VN',{minimumFractionDigits:2,maximumFractionDigits:2});
function page() {
  const {a,market,issue} = data;
  const ok = !issue && fresh(a.as_of_utc) && fresh(market.as_of_utc);
  const status = ok ? `Đã kết nối · REAL / VNC · ${time(market.as_of_utc)} UTC` : issue || 'Dữ liệu đã quá 30 giây';
  const rows = symbols.map(symbol=>{
    const m = ok && market.symbols[symbol];
    const valid = m?.ok === true && [m.bid,m.ask,m.spread_points].every(Number.isFinite) && m.bid>0 && m.ask>=m.bid && m.spread_points>=0;
    const live = valid && m.tick_fresh === true && fresh(m.tick_time_utc);
    const hourly = valid && m.h1_valid === true && m.h1_stale === false && Number.isFinite(Date.parse(m.last_closed_h1_open_utc));
    return `<tr><th scope="row">${symbol}</th><td>${live?m.bid:'—'}</td><td>${live?m.ask:'—'}</td><td>${live?m.spread_points:'—'}</td><td>${valid?time(m.tick_time_utc):'—'}</td><td>${hourly?'Hợp lệ':'Chưa hợp lệ'}</td><td>${!valid?'Thiếu dữ liệu':!live?'Tick cũ':!hourly?'Kiểm tra H1':'Đang cập nhật'}</td></tr>`;
  }).join('');
  return `<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="10"><title>Trading Desk · Giám sát</title>
  <style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font:16px/1.5 system-ui;margin:clamp(16px,5vw,70px) auto;padding:0 16px;max-width:1100px}h1{font-size:28px}h2{font-size:19px;margin-top:32px}section{overflow:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;white-space:nowrap}th,td{text-align:right;border-bottom:1px solid GrayText;padding:13px 10px}th:first-child{text-align:left}dl{display:flex;flex-wrap:wrap;gap:16px 42px}dd{font-size:21px;margin:0;font-weight:600}small{display:block;margin-top:24px}</style>
  <h1>Trading Desk · Giám sát</h1><p>MT5 Exness · Chỉ đọc · AI tắt · Auto Entry tắt · Quản lý vị thế tự động tắt · Giao dịch tắt</p>
  <h2>Tài khoản</h2><p role="status">${status}</p>
  ${ok?`<dl>${[['Số dư',a.balance],['Vốn chủ sở hữu',a.equity],['Lãi/lỗ thả nổi',a.floating_profit],['Ký quỹ tự do',a.margin_free]].map(([k,v])=>`<div><dt>${k} (VNC)</dt><dd>${money(v)}</dd></div>`).join('')}</dl>`:''}
  <h2>Thị trường</h2><section><table><thead><tr><th>Mã</th><th>Bid</th><th>Ask</th><th>Spread (điểm)</th><th>Tick (UTC)</th><th>Nến H1</th><th>Trạng thái</th></tr></thead><tbody>${rows}</tbody></table></section>
  <small>Làm mới mỗi 10 giây · Không hiển thị giá quá 30 giây · Chỉ trên máy này</small></html>`;
}
const server = createServer((req,res)=>{
  const host = req.headers.host;
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Referrer-Policy','no-referrer');
  if (req.method !== 'GET' || !['localhost:8791','127.0.0.1:8791'].includes(host) ||
      (req.headers.origin && req.headers.origin !== `http://${host}`) ||
      ![undefined,'same-origin','none'].includes(req.headers['sec-fetch-site'])) return res.writeHead(403).end();
  if (req.url !== '/') return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page());
});
function stop() { controller.abort(); clearTimeout(timer); server.close(); mt5.close(); }
process.once('SIGINT',stop); process.once('SIGTERM',stop);
server.listen(8791,'127.0.0.1',()=>{
  console.log('Trading Desk | http://localhost:8791/ | REAL read-only | AI and trading OFF | Ctrl+C to stop');
  void poll();
});
