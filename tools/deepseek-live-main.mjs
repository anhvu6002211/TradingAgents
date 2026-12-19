import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { AiBudgetGuard, budgetLimitsFromEnv } from '../.forex-desk/deepseek-live-build/forex/ai-budget.js';
import { AutoTradingController } from '../.forex-desk/deepseek-live-build/forex/auto-controller.js';
import { Mt5McpClient } from '../.forex-desk/deepseek-live-build/forex/mt5-mcp-client.js';
import { startWebServer } from '../.forex-desk/deepseek-live-build/forex/web.js';
import { openAICompatibleClient } from '../.forex-desk/deepseek-live-build/models/openai-compatible.js';
import { fullDesk, livePort, deskAnalyzer } from './deepseek-live.mjs';
import { management, positionJournal } from './deepseek-management.mjs';

const env = process.env;
const dir = resolve('.forex-desk/profiles/deepseek-live');
const lock = join(dir,'unconfirmed.json');
const baseURL = 'https://api.vilao.ai/v1';
const model = 'chib/deepseek-v4.1-flash';
const symbols = ['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'];
if (process.argv.slice(2).join(' ') !== '--live' || env.FOREX_WEB_PORT !== '8795' || env.MT5_TRADING_ENABLED !== '0' ||
    env.MT5_READONLY_ACCOUNT !== 'real' || !/^\d+$/.test(env.MT5_LOGIN) || !/^Exness-MT5Real\d+$/.test(env.MT5_SERVER) ||
    !env.MT5_TERMINAL_PATH || !env.MT5_PYTHON || env.MT5_PASSWORD || env.MT5_COSTS_CURRENCY !== 'VNC' ||
    env.MT5_ALLOWED_SYMBOLS !== symbols.join(',') || env.MT5_PER_TRADE_RISK_PCT !== '0.01' || env.MT5_MAX_TOTAL_RISK_PCT !== '0.01' ||
    env.TRADINGAGENTS_BASE_URL !== baseURL || env.TRADINGAGENTS_MODEL !== model || !env.TRADINGAGENTS_MODEL_API_KEY?.trim() ||
    env.FOREX_AI_MAX_COST_PER_DAY || resolve(env.FOREX_DESK_DIR || '.') !== dir) throw new Error('Use the explicit 8795 -Live launcher');
const client = openAICompatibleClient({baseURL,model,apiKey:env.TRADINGAGENTS_MODEL_API_KEY,fetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href !== baseURL+'/chat/completions') throw new Error('Unexpected provider URL');
  return fetch(input,{...init,redirect:'error'});
}});
// No key in the read bridge or one-shot worker environment.
delete env.TRADINGAGENTS_MODEL_API_KEY;
mkdirSync(dir,{recursive:true});
const events = [];
const stamp = () => new Date().toISOString();
function log(text) {
  const line = `${stamp()} ${text}`;
  events.unshift(line); events.length = Math.min(events.length,30);
  console.log(line);
  appendFileSync(join(dir,'live.log'),line+'\n');
}
const budget = new AiBudgetGuard(budgetLimitsFromEnv(),join(dir,'ai-budget.json'));
const mt5 = new Mt5McpClient({readOnlyAccount:'real'});
let lastPollAt = null, positions = [], checked = 0, algo = false, stopping = false;
let uncertain = existsSync(lock), last = 'Chưa gửi lệnh.', broker = '';
const controller = new AutoTradingController(join(dir,'auto-state.json'),e=>log(`${e.kind} ${JSON.stringify(e.detail)}`));
if (uncertain) controller.setEmergencyStop(true);
const blocked = () => stopping || uncertain || !algo || Date.now()-checked > 25_000 || existsSync(lock);
const journal = positionJournal(join(dir,'position-plan.json'));
const transport = livePort(lock, line => { broker = line; log(line); }, undefined, journal);
let writing = false;
async function send(order, authorized, plan) {
  if (writing || blocked() || !authorized()) return 'REFUSED';
  writing = true;
  try { return await transport(order,()=>!blocked() && authorized(),plan); }
  finally { writing = false; }
}
const desk = fullDesk({client, controller, symbols, mt5, budget,
  submit(order,authorized,plan) {
    broker = '';
    log(`PREFLIGHT ${JSON.stringify(order)}`);
    return send(order,()=>positions.length===0 && authorized(),plan);
  },
  audit({cycle,symbol,status}) {
    if (status === 'LIVE_UNCERTAIN') uncertain = true;
    if (status.startsWith('LIVE_') || ['EXPOSURE','STALE','RISK_REJECTED','PREFLIGHT_FAILED','BUSY'].includes(status)) {
      last = `${symbol}: ${status}${status.startsWith('LIVE_') && broker ? ' · '+broker : ''}`;
    }
    log(`${symbol} ${cycle} ${status}`);
  },
  emit(event) {
    if (event.type === 'poll') return;
    if (event.type === 'signal') {
      const s = event.signal;
      log(`${s.symbol} ${s.cycle_id} ${s.displayStatus} ${s.agentsConsulted.length}/8`);
    } else log(`${event.type} ${event.symbol ?? ''}`);
  },
});
const {runner} = desk;
const manager = management({controller,mt5,budget,journal,send,log,analyze:deskAnalyzer(client,symbols),
  blocked:()=>blocked() || runner.paused, onUncertain:()=>{ uncertain=true; }});
function disarm() {
  manager.stop();
  controller.setAutoPositionManagement(false);
  controller.setAutoEntry(false);
}
const web = startWebServer({port:8795,runner,controller,
  live:{session:randomUUID(),blocked,managementStatus:manager.status,status:()=>uncertain ? 'KHÓA: kết quả lệnh chưa rõ. Kiểm tra MT5 và nhật ký trước khi khởi động lại.' :
    `${Date.now()-checked > 25_000 ? 'Không xác minh được tài khoản / vị thế' : algo ? 'MT5 Algo: BẬT' : 'MT5 Algo: TẮT'} · ${last}`},
  worker:()=>({lastPollAt,pollSeconds:10,usage:budget.snapshot(),events}),
  positions:()=>positions, signals:()=>runner.recentSignals(),
  queue:{snapshot:()=>({pending:[],outcomes:[],openOrders:positions.length,tradingEnabled:true,autoTrade:controller.canAutoEntry()}),
    clear(){},dismiss:()=>false},
  agentNames:[],hasApiKey:()=>false,setModelConfig:()=>({ok:false}),
},log);
function stop() {
  if (stopping) return;
  stopping = true;
  disarm(); desk.stop(); web.close();
}
process.once('SIGINT',stop); process.once('SIGTERM',stop);
try {
  await once(web.server,'listening');
  log(`Full DeepSeek LIVE · Auto OFF · ${model} · Main + 8 · 127.0.0.1:8795`);
  while (!stopping) {
    try {
      const h = await mt5.callTool('mt5_health_check',{});
      if (h?.connected !== true || h.bridge_mode !== 'read-only' || h.account?.account_type !== 'real' ||
          h.account.server !== env.MT5_SERVER || h.account.currency !== 'VNC') throw new Error('Account mismatch');
      const p = await mt5.callTool('mt5_get_open_positions',{});
      if (p?.account_currency !== 'VNC' || !Array.isArray(p.positions) || p.positions.length !== p.count) throw new Error('Exposure unknown');
      positions = p.positions;
      algo = h.terminal?.algo_trading_enabled_in_terminal === true;
      if (!algo) disarm();
      checked = Date.now();
      if (!stopping) {
        manager.poll(positions);
        await runner.pollOnce();
      }
      lastPollAt = stamp();
    } catch {
      checked = 0; algo = false; disarm();
      log('MT5 check failed · Auto OFF');
    }
    if (!stopping) await wait(10_000);
  }
} finally {
  stop(); await Promise.allSettled([runner.idle(),manager.idle()]); mt5.close();
}
