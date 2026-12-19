// Isolated entry point: never imports desk-main, a simulator, order queue or web worker.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { AiBudgetGuard, budgetLimitsFromEnv } from '../.forex-desk/full-astra-offline-build/forex/ai-budget.js';
import { Mt5McpClient } from '../.forex-desk/full-astra-offline-build/forex/mt5-mcp-client.js';
import { FOREX_AGENT_NAMES } from '../.forex-desk/full-astra-offline-build/forex/catalog.js';
import { singleExchange } from './astra-exchange.mjs';
import { openCycle, requireSafe as check } from './full-astra-ledger.mjs';
import { directory, loadTerms, root } from './full-astra-terms.mjs';
import { runOnce, observeMarket } from './full-astra-cycle.mjs';
import { watchDesk } from './full-astra-watch.mjs';
import { model } from './astra-phase2-budget.mjs';

const history = join(directory,'history.jsonl');
const env = process.env;
const [mode,symbol] = process.argv.slice(2);
const roles = ['main',...FOREX_AGENT_NAMES];
const amount = n => (n/1e6).toFixed(6);
const payAsYouGo = mode === '--once-payg';
const offline = mode === '--offline';
const watch = mode === '--watch' || offline;
const state = new Map();
function display(e) {
  const detail = e.time_utc ? `Bid ${e.bid} Ask ${e.ask} · ${e.spread_points} pts · tick ${e.time_utc} · H1 ${e.h1}` :
    e.entry ? `entry ${e.entry} SL ${e.stop} TP ${e.targets.join(', ')}` : e.detail ?? '';
  const u = e.requestUsage;
  const receipt = u ? ` · lượt này: in ${u.input ?? '?'} / out ${u.output ?? '?'} · phí ${u.billedMicroVnd === null ? 'chưa rõ' : `${amount(u.billedMicroVnd)} VND`}` : '';
  const reservation = e.payAsYouGo ? 'PAYG, không giữ tiền' : `giữ ${amount(e.reservedMicroVnd)} VND`;
  const line = `${e.at} ${e.symbol} | ${e.stage}: ${e.status} ${e.decision ?? ''} ${e.reason ?? ''} ${detail} | HTTP ${e.requests}/19 · token đã ghi nhận ${e.tokens ?? '?'} · ${reservation} · phí đã xác nhận ${amount(e.billedMicroVnd)} VND · lượt chưa rõ phí ${e.pending}${receipt}`;
  console.log(line.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,''));
}
const safeReasons = new Set(['BILLING_UNVERIFIED','INVALID_ESTIMATE','INVALID_TERMS_PATH','PIN_MISMATCH',
  'TERMS_MISSING','PIN_MISSING','PIN_INVALID','APPROVAL_LOCKED','INVALID_TERMS','QUOTE','FEED_TERMS','UNVERIFIED_ENVELOPE','RATE','CAP',
  'PROFILE','EXPIRED','ROLE_ORDER','CONTEXT_OR_TOKEN_LIMIT','USAGE_OR_TOKEN_LIMIT','REQUEST_LIMIT','PAYG_COST_LIMIT_CONFIGURED','HTTP','BILL_UNKNOWN','METADATA_COST','MODEL_LIMITS','MODEL',
  'BILL_MISMATCH','SETTLEMENT','INCOMPLETE','TOOL','ARGUMENTS','ACCOUNT_OR_FEES','ACCOUNT','EXPOSURE','CONTEXT','FRAME',
  'INDICATORS','EXTERNAL_DATA','BARS_CHANGED','TRADER_CONTRACT','RISK_RESULT_INVALID','RISK_CONTRACT','FINAL_CONTRACT',
  'FINAL_POLL','NO_RESULT','DATA-HOLD','BUDGET-EXHAUSTED','DAILY_LIMIT','ENVIRONMENT','ALREADY_USED','TIMEOUT','API_KEY','ONE_CYCLE_CLOSED']);
const controller = new AbortController();
let session, bridge, input, active, paused = false, stage = 'launcher';
function notify(name,status,totals=session?.totals(),extra={}) {
  stage = name;
  const tokens = session ? session.usage.inputTokens + session.usage.outputTokens : 0;
  const e = {at:new Date().toISOString(),symbol,stage,status,payAsYouGo,requests:0,reservedMicroVnd:0,billedMicroVnd:0,pending:0,tokens,...totals,...extra};
  if (e.reason && !safeReasons.has(e.reason)) e.reason = name === 'MT5' ? 'MT5_UNAVAILABLE' : 'CYCLE_ERROR';
  state.set(name,e);
  if (!offline && (session || mode === '--watch') && !['controls','worker'].includes(name)) {
    appendFileSync(history,JSON.stringify(e)+'\n',{mode:0o600});
  }
  display(e);
}
function showHistory() {
  console.log('LỊCH SỬ — không phải tín hiệu hiện tại');
  if (!existsSync(history)) return console.log('Chưa có lịch sử.');
  for (const row of readFileSync(history,'utf8').trim().split('\n').slice(-60)) {
    try { display(JSON.parse(row)); } catch { console.log('Bản ghi không hợp lệ.'); }
  }
}
function plan() {
  check(!existsSync(join(directory,'once.sqlite')),'ALREADY_USED');
  const limits = budgetLimitsFromEnv();
  const maxTokensPerDay = Math.min(limits.maxTokensPerDay,200000);
  if (payAsYouGo) {
    // Do not silently ignore an operator pause or any configured spending ceiling.
    check(limits.maxCostPerDay === undefined,'PAYG_COST_LIMIT_CONFIGURED');
    const budget = new AiBudgetGuard({maxRunsPerDay:Math.min(1,limits.maxRunsPerDay),
      maxTokensPerDay,currency:'VND'},join(directory,'ai-budget.json'));
    check(budget.check().allowed,'DAILY_LIMIT');
    return {payAsYouGo:true,budget,tokenLimit:maxTokensPerDay};
  }
  const {terms,pin,policy:p} = loadTerms(symbol);
  const maxCostPerDay = Math.min(limits.maxCostPerDay ?? Infinity,p.capMicroVnd/1e6);
  const budget = new AiBudgetGuard({maxRunsPerDay:Math.min(1,limits.maxRunsPerDay),maxTokensPerDay,
    maxCostPerDay,currency:'VND',inputPricePerMTok:1200,outputPricePerMTok:4500},join(directory,'ai-budget.json'));
  check(budget.check().allowed && maxCostPerDay >= p.capMicroVnd/1e6,'DAILY_LIMIT');
  return {pin,terms,budget,tokenLimit:maxTokensPerDay};
}
function controls() {
  console.log('Mỗi 30 giây · p: tạm dừng · r: tiếp tục theo dõi · s: trạng thái · h: lịch sử · q: dừng (nhấn Enter)');
  input = createInterface({input:process.stdin,terminal:false});
  input.on('line',line=>{
    switch (line.trim().toLowerCase()) {
      case 'p': paused = true; active?.abort(); notify('controls','PAUSED'); break;
      case 'r': paused = false; notify('controls','RESUMED'); break;
      case 's':
        console.log('Cập nhật cuối theo thời gian ghi nhận — không phải tín hiệu mới.');
        for (const e of state.values()) display(e);
        break;
      case 'h': try { showHistory(); } catch { console.error('Không đọc được lịch sử.'); } break;
      case 'q': controller.abort(); break;
    }
  });
  input.on('close',()=>controller.abort());
}
async function main() {
  const billing = payAsYouGo ? 'PAYG, không có trần tiền' : '≤500 VND';
  console.log(`Full Astra · ${model} | tối đa 1 chu kỳ AI, ${billing} | chỉ đọc | Auto Entry OFF · Auto PM OFF · quyền giao dịch OFF`);
  check(process.argv.length === 4 && ['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'].includes(symbol),'ENVIRONMENT');
  if (mode === '--history') return showHistory();
  check((watch || payAsYouGo || ['--check','--once'].includes(mode)) && env.MT5_TRADING_ENABLED === '0' && !env.MT5_PASSWORD,'ENVIRONMENT');
  const key = env.TRADINGAGENTS_MODEL_API_KEY?.trim();
  delete env.TRADINGAGENTS_MODEL_API_KEY;
  if (mode === '--check') { plan(); return console.log('Kiểm tra cục bộ đạt. Chưa kết nối MT5 hoặc API.'); }
  if (!offline) {
    check(/^\d+$/.test(env.MT5_LOGIN) && /^Exness-MT5Real\d+$/.test(env.MT5_SERVER) && env.MT5_TERMINAL_PATH &&
      env.MT5_ALLOWED_SYMBOLS === symbol && env.MT5_COSTS_CURRENCY === 'VNC' && env.MT5_RECONNECT_ATTEMPTS === '1' &&
      env.MT5_PER_TRADE_RISK_PCT === '0.01' && env.MT5_MAX_TOTAL_RISK_PCT === '0.01' &&
      env.MT5_PYTHON === join(root,'.venv','Scripts','python.exe'),'ENVIRONMENT');
    mkdirSync(directory,{recursive:true});
    check(realpathSync(directory) === directory,'PROFILE');
  }
  const stop = ()=>controller.abort();
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
  let permission;
  try {
    const candidate = plan();
    if (!offline) {
      check(key && !/[\r\n]/.test(key),'API_KEY');
      permission = candidate;
    }
  } catch (e) {
    if (!watch) throw e;
    notify('API','OFF',undefined,{reason:e.message,decision:'HOLD'});
  }
  if (offline) console.log('OFFLINE · MT5 và HTTP bị ngắt · không tạo dữ liệu hoặc tín hiệu.');
  else bridge = new Mt5McpClient({cwd:root,readOnlyAccount:'real'});
  const exchange = (url,options) => {
    const headers = {'User-Agent':'fx-research-desk/1.0'};
    if (new URL(url).origin === 'https://api.vilao.ai') {
      headers.Authorization = `Bearer ${key}`;
      headers['Content-Type'] = 'application/json';
    }
    return singleExchange(url,{...options,headers});
  };
  const context = {mt5:bridge,server:env.MT5_SERVER,symbol};
  async function analyze() {
    active = new AbortController();
    const signal = AbortSignal.any([controller.signal,active.signal,AbortSignal.timeout(600000)]);
    signal.throwIfAborted();
    const {budget,...options} = permission;
    check(budget.check().allowed,'DAILY_LIMIT');
    session = openCycle({directory,...options,symbol,exchange,notify,signal});
    try {
      notify('MT5','START');
      const {status,decision,entry,stop,targets} = await runOnce({...context,budget,session,notify,signal});
      signal.throwIfAborted();
      // Account-derived sizing stays in process, not in the analysis history.
      notify('desk',status,session.totals(),{decision,entry,stop,targets});
      if (!watch && ['BLOCKED','DATA_HOLD'].includes(status)) process.exitCode = 1;
    } catch (err) {
      notify(stage,'BLOCKED',undefined,{reason:err.message,decision:'HOLD'});
      throw err;
    } finally { active = undefined; }
  }
  for (const role of roles) notify(role,permission ? 'WAIT' : 'OFF');
  if (!watch) return analyze();
  notify('worker',offline ? 'OFFLINE' : 'WATCH');
  controls();
  await watchDesk({signal:controller.signal,notify,paused:()=>paused,
    observe:offline ? async ()=>{notify('MT5','OFFLINE');} : signal=>observeMarket({...context,signal}),
    analyze:permission ? analyze : undefined});
  notify('worker','STOPPED');
}
try { await main(); }
catch (err) {
  process.exitCode = 1;
  const reason = err.name === 'TimeoutError' ? 'TIMEOUT' : err.message;
  try { notify('launcher','BLOCKED',session?.totals(),{decision:'HOLD',reason}); }
  catch { console.error('BLOCKED HOLD — lỗi nhật ký, không chạy lại.'); }
} finally { input?.close(); process.stdin.pause(); bridge?.close(); session?.close(); }
