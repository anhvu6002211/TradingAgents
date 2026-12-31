import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createDeskEventFormatter, liveAnalysis, tradingSymbols } from './deepseek-profile.mjs';
import { AiBudgetGuard, budgetLimitsFromEnv, dailyCountLimit } from '../.forex-desk/deepseek-live-build/forex/ai-budget.js';
import { AutoTradingController } from '../.forex-desk/deepseek-live-build/forex/auto-controller.js';
import { Mt5McpClient } from '../.forex-desk/deepseek-live-build/forex/mt5-mcp-client.js';
import { deskPage, startWebServer } from '../.forex-desk/deepseek-live-build/forex/web.js';
import { deskUpdates } from './desk-updates.mjs';
import { boot } from './desk-bootstrap.mjs';
import { finishHandoff, releaseQueue, releaseIdle, updateGate as checkUpdateGate } from './desk-release.mjs';
import { openAICompatibleClient } from '../.forex-desk/deepseek-live-build/models/openai-compatible.js';
import { fullDesk, livePort, deskAnalyzer } from './deepseek-live.mjs';
import { fullModelGate, fullModelPool, modelPositionGuard, selectAstraDefault, vilaoModelIds } from './desk-full-model.mjs';
import { management, manualReview, positionJournal, matchesPositionPlan } from './deepseek-management.mjs';
import { createHash } from 'node:crypto';
import { limitPort } from './deepseek-limit-port.mjs';
import { limitReviewer } from './deepseek-limits.mjs';
import { capitalDisplay } from './desk-capital.mjs';
import { shadowScanner, roster, primaryPair } from './desk-scanner.mjs';
import { topOne } from './desk-top1.mjs';
import { coinCatalog } from './desk-coins.mjs';
import { positionState } from './desk-hold.mjs';
const capital = capitalDisplay();


const env = process.env;
const dir = resolve('.forex-desk/profiles/deepseek-live');
const lock = join(dir,'unconfirmed.json');
const baseURL = 'https://api.vilao.ai/v1';
const model = 'chib/deepseek-v4.1-flash';
const astraDefault = env.DESK_ASTRA_DEFAULT === '1';
if (env.DESK_ASTRA_DEFAULT !== undefined && (!astraDefault || env.DESK_FULL_MODELS || boot.preserved !== undefined)) {
  throw Error('Astra default requires an unfiltered catalog and no position handoff.');
}
const profile = liveAnalysis(dailyCountLimit(env.FOREX_MAX_RUNS_PER_SYMBOL_PER_DAY));
// An existing launcher retains its old 1% total environment across in-app restarts.
// Only a locally selected, tested release can activate the new four-symbol profile.
const portfolioPin = join(dir,'portfolio-release.txt');
const pinnedPortfolio = existsSync(portfolioPin) && readFileSync(portfolioPin,'utf8').trim() === boot.current;
if (pinnedPortfolio && env.MT5_MAX_TOTAL_RISK_PCT === '0.01' && !env.MT5_DESK_PORTFOLIO) {
  env.MT5_DESK_PORTFOLIO = 'four-v1';
  env.MT5_MAX_TOTAL_RISK_PCT = '0.04';
}
const scannerPortfolio = env.MT5_DESK_PORTFOLIO === 'four-top1-v1';
const portfolio = scannerPortfolio || env.MT5_DESK_PORTFOLIO === 'four-v1';
if (portfolio && ((env.DESK_SCANNER_TOP1 === '1') !== scannerPortfolio || env.DESK_LIVE_LIMITS === '1' ||
    profile.symbols.join(',') !== 'EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc')) throw Error('Unsupported portfolio profile');
const focused = env.DESK_SCANNER_TOP1 === '1';
const symbols = focused ? roster.split(',') : tradingSymbols; // management and LIMIT review, not scheduled analysis
if (focused && (!scannerPortfolio || env.DESK_SCANNER_SHADOW !== '1' || !deskPage.includes('id="shadow-description"') ||
    profile.symbols.join(',') !== primaryPair.join(',') || symbols.some(symbol=>{
      const fee=env['MT5_ESTIMATED_COSTS_PER_LOT_'+symbol.toUpperCase()];
      return !/^\d+(?:\.\d+)?$/.test(fee??'') || !Number.isFinite(Number(fee));
    }))) throw Error('Scanner Top 1 requires the tested UI, exact primary pair and verified cost settings.');
if (process.argv.slice(2).join(' ') !== '--live' || env.FOREX_WEB_PORT !== '8795' || env.MT5_TRADING_ENABLED !== '0' ||
    env.MT5_READONLY_ACCOUNT !== 'real' || !/^\d+$/.test(env.MT5_LOGIN) || !/^Exness-MT5Real\d+$/.test(env.MT5_SERVER) ||
    !env.MT5_TERMINAL_PATH || !env.MT5_PYTHON || env.MT5_PASSWORD || env.MT5_COSTS_CURRENCY !== 'VNC' ||
    env.MT5_ALLOWED_SYMBOLS !== symbols.join(',') || env.MT5_PER_TRADE_RISK_PCT !== '0.01' || env.MT5_MAX_TOTAL_RISK_PCT !== (portfolio ? '0.04' : '0.01') ||
    env.TRADINGAGENTS_BASE_URL !== baseURL || env.TRADINGAGENTS_MODEL !== model || !env.TRADINGAGENTS_MODEL_API_KEY?.trim() ||
    env.FOREX_AI_MAX_COST_PER_DAY || resolve(env.FOREX_DESK_DIR || '.') !== dir) throw new Error('Use the explicit 8795 -Live launcher');
const limitFile = join(dir,'pending-limit.json');
const liveLimits = env.DESK_LIVE_LIMITS === '1';
const contract = await import('../.forex-desk/deepseek-live-build/forex/entry-contract.js');
const limitOrders = typeof contract.limitInstructions === 'string';
if ((await import('../.forex-desk/deepseek-live-build/forex/auto-entry.js')).watchOnlyProtocol !== 1) {
  throw Error('Rebuild Desk before starting the live analysis profile.');
}
if (liveLimits && (!limitOrders || contract.limitMinutes !== 60 ||
    (await import('../.forex-desk/deepseek-live-build/forex/auto-entry.js')).limitProtocol !== 1)) {
  throw Error('LIMIT build missing or outdated. Desk not started.');
}
if (!liveLimits && existsSync(limitFile)) throw Error('Pending LIMIT journal present. Verify broker state before changing profile.');
const providerKey = env.TRADINGAGENTS_MODEL_API_KEY.trim();
const modelPositions = modelPositionGuard();
const modelGate = () => fullModelGate({
  ...controller.snapshot(), paused:runner.paused, analyzing:runner.analyzing || !!top?.idle(),
  uncertain, stopping, writing, reviewTask, managing:manager.idle, locked:()=>existsSync(lock),
  pending:()=>limits?.pending(), limitFile:()=>existsSync(limitFile), positions, checked:modelPositions.checked(checked),
});
const fullModel = fullModelPool(model, env.DESK_FULL_MODELS, id => openAICompatibleClient({
  baseURL,model:id,apiKey:providerKey,fetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href !== baseURL+'/chat/completions') throw new Error('Unexpected provider URL');
  return fetch(input,{...init,redirect:'error'});
}}), modelGate, () => vilaoModelIds(providerKey),
  event => log(event === 'catalog-refreshed'
    ? 'Model catalog: đã tự tải lại trước khi hết hạn.'
    : 'Model catalog: tự tải lại thất bại; danh sách model cần tải lại thủ công. Auto không bị tắt vì việc này.'));
// No key in the read bridge or one-shot worker environment.
delete env.TRADINGAGENTS_MODEL_API_KEY;
mkdirSync(dir,{recursive:true});
// Older isolated builds can still launch without the optional telemetry module.
let diagnostics;
if (deskPage.includes('id="hold-diagnostics"')) {
  try {
    const {HoldDiagnosticsStore} = await import('../.forex-desk/deepseek-live-build/forex/hold-diagnostics.js');
    diagnostics = new HoldDiagnosticsStore(join(dir,'hold-diagnostics.jsonl'));
  } catch { console.warn('Không thể mở nhật ký chẩn đoán HOLD.'); }
}
// Write-only cycle snapshots for offline replay: .forex-desk/cycle-snapshots.jsonl
// (rotates to cycle-snapshots.jsonl.1, ~64 MiB each). Disable with
// DESK_SNAPSHOT_RECORDER=0. Recording never gates or alters a cycle.
let snapshots;
if (env.DESK_SNAPSHOT_RECORDER !== '0') {
  try {
    const {SnapshotRecorder} = await import('../.forex-desk/deepseek-live-build/forex/snapshot-recorder.js');
    snapshots = new SnapshotRecorder(resolve('.forex-desk','cycle-snapshots.jsonl'),
      {onError:message=>console.warn(message)});
  } catch { console.warn('Không thể mở Snapshot Recorder; Desk vẫn chạy bình thường.'); }
}
const events = [];
const formatDeskEvent = createDeskEventFormatter();
const stamp = () => new Date().toISOString();
function log(text) {
  const line = `${stamp()} ${text}`;
  events.unshift(line); events.length = Math.min(events.length,30);
  console.log(line);
  appendFileSync(join(dir,'live.log'),line+'\n');
}
// Opt in separately from trading permissions. Use the same validators as this Desk build.
let learning;
if (env.DESK_SIGNAL_JOURNAL === '1') {
  const { signalJournal } = await import('./forex-signal-journal.mjs');
  const { estimatedNetR } = await import('../.forex-desk/deepseek-live-build/forex/signal-quality.js');
  learning = signalJournal({dir, validators:{readDecision:contract.readDecision, estimatedNetR}, warn:log});
}
const budget = new AiBudgetGuard(budgetLimitsFromEnv(),join(dir,'ai-budget.json'));
const mt5 = new Mt5McpClient({readOnlyAccount:'real'});
let lastPollAt = null, positions = [], checked = 0, algo = false, stopping = false;
let uncertain = existsSync(lock), last = 'Chưa gửi lệnh.', broker = '';
const controller = new AutoTradingController(join(dir,'auto-state.json'),e=>log(`${e.kind} ${JSON.stringify(e.detail)}`));
if (uncertain) controller.setEmergencyStop(true);
const blocked = () => stopping || uncertain || !algo || Date.now()-checked > 25_000 || existsSync(lock);
const portfolioSymbols = portfolio ? (scannerPortfolio ? symbols.filter(s=>!['ETHUSDc','XAGUSDc'].includes(s)) : profile.symbols) : undefined;
const journal = positionJournal(join(dir,'position-plan.json'),portfolioSymbols);
if (scannerPortfolio && (await import('../.forex-desk/deepseek-live-build/forex/auto-entry.js')).scannerPortfolioProtocol !== 1)
  throw Error('Scanner portfolio requires a matching auto-entry build');
if (portfolio && (await import('../.forex-desk/deepseek-live-build/forex/auto-entry.js')).portfolioProtocol !== 1)
  throw Error('Portfolio requires a matching auto-entry build');
const transport = livePort(lock, line => { broker = line; log(line); }, undefined, journal);
const limits = liveLimits ? limitPort({file:limitFile,lock,journal,report:log}) : null;
let writing = false;
function freezeLimits() {
  uncertain=true;
  controller.setEmergencyStop(true);
  log('LIMIT: không xác nhận được trạng thái. Kiểm tra MT5 trước khi tiếp tục.');
}
let writeQueue = Promise.resolve();
function send(order, authorized, plan, port=transport) {
  if (!portfolio) return write(order,authorized,plan,port);
  // Preserve the single broker writer even across independent management jobs.
  const task=writeQueue.then(()=>write(order,authorized,plan,port));
  writeQueue=task.then(()=>undefined,()=>undefined);
  return task;
}
async function write(order, authorized, plan, port=transport) {
  if (!(portfolioSymbols ?? symbols).includes(order.symbol) || writing || blocked() || existsSync(limitFile) || !authorized()) return 'REFUSED';
  // New entries are restricted to the pair or the exact in-flight Top 1 order.
  if (!Object.hasOwn(order,'action') && !profile.symbols.includes(order.symbol) && !top?.owns(order)) return 'REFUSED';
  writing = true;
  try { return await port(order,()=>!blocked() && !existsSync(limitFile) && authorized(),plan); }
  finally { modelPositions.invalidate(); writing = false; }
}
function limitStatus() {
  if (!limits) return limitOrders ? 'LIMIT: chỉ đề xuất · không đặt/hủy lệnh trên MT5' : 'LIMIT: chưa hỗ trợ';
  const p=limits.pending();
  return p ? `${p.symbol} ${p.side.toUpperCase()} LIMIT ${p.price} · hạn ${new Date(p.expires).toLocaleTimeString('vi-VN')} · Tắt Auto không hủy lệnh trên MT5`
    : 'LIMIT thật 60 phút · Đặt: Auto Trading · Hủy sớm: quản lý vị thế';
}
const client = fullModel.client; // Each analysis captures one concrete client before its first await.
// Reuse validated polls only. Never expose a position record to the model.
let positionReadAt = 0;
const common = {client, controller, portfolio, portfolioSymbols, ...profile, mt5, budget, limitOrders, diagnostics, snapshots,
  modelLabel:()=>fullModel.status().current,
  exposureReader: symbol => positionState({positions, roster:portfolioSymbols, symbol:portfolio ? symbol : undefined, checked:modelPositions.checked(positionReadAt),
    locked:!!(!checked || stopping || writing || uncertain || controller.snapshot().emergencyStop ||
      existsSync(lock) || limits?.pending() || existsSync(limitFile))}),
  submitLimit:limits ? (order,authorized,plan)=>send(order,()=>positions.length===0 && authorized(),plan,limits.place) : undefined,
  submit(order,authorized,plan) {
    broker = '';
    log(`PREFLIGHT ${JSON.stringify(order)}`);
    // The entry queue owns a fresh exposure read; the broker worker repeats it under the write lock.
    return send(order,()=>authorized() && (portfolio ? !positions.some(p=>p.symbol===order.symbol) : positions.length===0),plan);
  },
  audit({cycle,symbol,status}) {
    if (status === 'LIVE_UNCERTAIN') uncertain = true;
    if (status.startsWith('LIVE_') || ['EXPOSURE','STALE','RISK_REJECTED','PREFLIGHT_FAILED','BUSY'].includes(status)) {
      last = `${symbol}: ${status}${status.startsWith('LIVE_') && broker ? ' · '+broker : ''}`;
    }
    log(`${symbol} ${cycle} ${status}`);
  },
  emit(event) {
    const line = formatDeskEvent(event);
    if (line !== null) log(line);
    learning?.record(event);
  },
};
const desk = fullDesk(common);
const {runner} = desk;
let starting=true, restart=null, interrupted=false;
if (boot.restarted || astraDefault) runner.paused=true;
const manager = management({portfolioSymbols,controller,mt5,budget,journal,send,log,analyze:deskAnalyzer(client,symbols),
  blocked:()=>blocked() || runner.paused, onUncertain:()=>{ uncertain=true; }});
// One explicit selection per session. No entry, management port or journal is passed.
const manual = deskPage.includes('id="manual-advice"') ? manualReview({
  symbols, mt5, budget, analyze:deskAnalyzer(client,symbols),
  blocked:()=>{
    const read=modelPositions.checked(positionReadAt), age=Date.now()-read;
    return starting || blocked() || runner.paused || controller.snapshot().emergencyStop ||
      writing || !!limits?.pending() || existsSync(limitFile) || !read || age<0 || age>25000;
  },
}) : undefined;
let reviewTask;
const reviewBlocked = () => blocked() || runner.paused || positions.length !== 0;
const reviewer = limits && limitReviewer({mode:'LIVE',controller,mt5,budget,blocked:reviewBlocked,
  runtime:async()=>({...await import('../.forex-desk/deepseek-live-build/forex/market-context.js'),
    ...await import('../.forex-desk/deepseek-live-build/forex/catalog.js')}),
  analyze:deskAnalyzer(client,symbols),
  desk:{pending:limits.pending,async pollOnce(){},async cancelLimit(cycle,version,valid) {
    const allowed=()=>valid() && controller.version===version && controller.canAutoManage() && !reviewBlocked();
    if (writing || !allowed()) return false;
    writing=true;
    try { return await limits.cancel(cycle,allowed); }
    catch { freezeLimits(); return false; }
    finally { modelPositions.invalidate(); writing=false; }
  }},
});
async function syncLimit() {
  if (!limits?.pending() || writing || uncertain || existsSync(lock)) return;
  writing=true;
  try { await limits.inspect(); }
  catch { freezeLimits(); }
  finally { modelPositions.invalidate(); writing=false; }
  if (limits.pending() && !reviewTask && !reviewBlocked() && controller.canAutoManage()) {
    reviewTask=reviewer.poll().catch(()=>log('LIMIT: giữ lệnh, không đủ dữ liệu.')).finally(()=>{reviewTask=undefined;});
  }
}
// Transient safety failures suspend automation but keep the operator's in-session
// choice, so it resumes by itself once MT5 checks pass again (see resumeAutomation
// in the poll loop). A final stop clears the choice for good.
function disarm(reason = 'safety-check', final = false) {
  manual?.stop();
  manager.stop();
  if (final) {
    controller.setAutoPositionManagement(false);
    controller.setAutoEntry(false);
  } else if (controller.suspendAutomation(reason)) {
    log(`Auto tạm tắt (${reason}); sẽ tự khôi phục theo lựa chọn đã bật khi kiểm tra MT5 đạt lại.`);
  }
}
// Apply only presentation and shadow filter settings. Check hard locks before queueable work.
function releaseState(final=false) {
  return {flags:controller.snapshot(),checked:modelPositions.checked(checked),positions,
    locked:!!(interrupted || (stopping && !final) || uncertain || writing || reviewTask || manager.idle() || manual?.idle() || limits?.pending() ||
      existsSync(lock) || existsSync(limitFile)),analyzing:runner.analyzing || !!top?.idle(),scanning:shadow?.isBusy()??false};
}
const updateGate=()=>checkUpdateGate(releaseState());
const updates = deskUpdates({page:deskPage, gate:()=>release.queued()?'locked':updateGate()});
const releaseBusy=()=>updates.status().queued || runner.analysisStatus().some(m=>m.recovery==='queued') || fullModel.status().catalog==='loading';
// Bind a one-use handoff to confirmed Desk plans, not mark prices or floating P/L.
// This is restricted to MARKET portfolios. No broker writes or raw plans in the ticket.
function preservedPlan(final=false) {
  if (!portfolio || liveLimits || !runner.paused || !algo || !checked || !controller.explicitlyDisarmed() ||
      !positions.length || positions.length>4 || releaseBusy() ||
      releaseIdle({...releaseState(final),checked:modelPositions.checked(positionReadAt)})!==true) return null;
  const seen=new Set(), tickets=new Set(), identifiers=new Set(), plans=[];
  for(const row of positions){
    if(!portfolioSymbols.includes(row.symbol) || seen.has(row.symbol) || tickets.has(row.ticket) || identifiers.has(row.identifier) ||
        row.risk_known!==true || !Number.isFinite(row.risk_to_stop_account_currency) || row.risk_to_stop_account_currency<0) return null;
    const plan=journal.read(row.symbol);
    if(!matchesPositionPlan(plan,row)) return null;
    seen.add(row.symbol);tickets.add(row.ticket);identifiers.add(row.identifier);plans.push(plan);
  }
  plans.sort((a,b)=>a.ticket-b.ticket);
  return createHash('sha256').update(JSON.stringify([env.MT5_SERVER,env.MT5_LOGIN,env.MT5_DESK_PORTFOLIO,portfolioSymbols,plans])).digest('hex');
}
const release = releaseQueue({store:boot.store,current:boot.current,
  // A preserved position cannot satisfy Astra's flat-account startup gate.
  preserve:()=>starting || astraDefault ? null : preservedPlan(),
  gate:()=>starting || releaseBusy() ? 'locked' : updateGate()});
// send() owns the write mutex through the final authorization callback. Test
// contention on admission, not inside that callback (it would reject its own write).
const available=()=>{
  const read=modelPositions.checked(positionReadAt), age=Date.now()-read;
  return !starting && !stopping && !uncertain && !runner.paused && !controller.snapshot().emergencyStop &&
    !runner.analyzing && !reviewTask && !limits?.pending() && !existsSync(limitFile) && !existsSync(lock) &&
    positions.length===0 && checked>0 && read>0 && age>=0 && age<=25000;
};
const markets=()=>runner.analysisStatus();
const extrasLog=[];
const top=focused ? topOne({controller,markets,available,eligible:portfolioSymbols,submit:common.submit,submitLimit:common.submitLimit,
  create:opts=>fullDesk({...common,...opts,emit(event){
    if(event.type==='signal'){extrasLog.unshift(event);extrasLog.splice(10);}
    common.emit(event);
  }})}) : null;
const coins=top ? coinCatalog() : null;
const zeroCommission=focused && symbols.every(s=>/^0(?:\.0+)?$/.test(env['MT5_ESTIMATED_COSTS_PER_LOT_'+s.toUpperCase()]));
const shadow=top ? shadowScanner({file:join(dir,scannerPortfolio?'scanner-portfolio-top1.json':'scanner-v3-top1-four.json'),markets,focused:true,relaxed:scannerPortfolio,zeroCommission,
  allowed:()=>available() && !writing,revision:()=>controller.version,onTop:top.onTop,
  settings:updates.rules,
}) : null;
const web = startWebServer({port:8795,runner,controller,diagnostics,
  live:{session:randomUUID(),updates,release,starting:()=>starting,fullModel,blocked,limitStatus,liveLimits,portfolio,manual,shadow:()=>shadow ? {...shadow.view(),focused:true,relaxed:scannerPortfolio,review:[top.status(),coins.status()].filter(Boolean).join(' · ')} : null,capital:()=>capital.view(checked,positions,journal),managementStatus:manager.status,status:()=>uncertain ? 'KHÓA: kết quả lệnh chưa rõ. Kiểm tra MT5 và nhật ký trước khi khởi động lại.' :
    `${Date.now()-checked > 25_000 ? 'Không xác minh được tài khoản / vị thế' : algo ? 'MT5 Algo: BẬT' : 'MT5 Algo: TẮT'} · ${last}`},
  worker:()=>({lastPollAt,pollSeconds:10,usage:budget.snapshot(),events}),
  positions:()=>positions, signals:()=>[...runner.recentSignals(),...extrasLog]
    .sort((a,b)=>Date.parse(b.signal.at)-Date.parse(a.signal.at)).map(event=>{
    const s=event.signal;
    if (!limits || s?.ai?.order_type!=='LIMIT') return event;
    const receipt=limits.receiptFor(s.cycle_id);
    if (!receipt) return event;
    return {...event,signal:{...s,receipt:receipt==='PENDING' && uncertain?'UNCERTAIN':receipt}};
  }),
  queue:{snapshot:()=>({pending:[],outcomes:[],openOrders:positions.length,tradingEnabled:true,autoTrade:controller.canAutoEntry()}),
    clear(){},dismiss:()=>false},
  agentNames:[],hasApiKey:()=>false,setModelConfig:()=>({ok:false}),
},log);
function stop() {
  if (stopping) return;
  stopping = true;
  coins?.stop(); shadow?.stop(); top?.stop();
  disarm('desk-stop', true); desk.stop(); web.close();
}
function interrupt() { interrupted=true; stop(); }
process.once('SIGINT',interrupt); process.once('SIGTERM',interrupt);
async function readAccountPositions() {
  const h = await mt5.callTool('mt5_health_check',{});
  if (h?.connected !== true || h.bridge_mode !== 'read-only' || h.account?.account_type !== 'real' ||
      h.account.server !== env.MT5_SERVER || h.account.currency !== 'VNC') throw new Error('Account mismatch');
  const requestedRevision=release.status().revision;
  const positionRead = modelPositions.begin();
  const readStarted = Date.now();
  const p = await mt5.callTool('mt5_get_open_positions',{});
  if (p?.account_currency !== 'VNC' || !Array.isArray(p.positions) || p.positions.length !== p.count) throw new Error('Exposure unknown');
  positions = p.positions;
  modelPositions.confirm(positionRead);
  positionReadAt = readStarted;
  algo = h.terminal?.algo_trading_enabled_in_terminal === true;
  checked = Date.now();
  return requestedRevision;
}
try {
  await once(web.server,'listening');
  if (astraDefault) {
    // While starting, POST controls are locked except emergency stop. Never start
    // the poll/analysis loop on the bootstrap model if this preference fails.
    const verify = async () => {
      try { await readAccountPositions(); }
      catch { throw Error('Astra blocked: account or positions unavailable'); }
    };
    await verify();
    await selectAstraDefault(fullModel, () => {
      const reason = modelGate();
      if (reason !== true) return reason;
      const age = Date.now()-modelPositions.checked(positionReadAt);
      return age >= 0 && age <= 25000 ? true : 'stale';
    }, verify);
  }
  log(`Desk LIVE · Auto OFF · ${fullModel.status().current} · Main + 8 · 127.0.0.1:8795`);
  while (!stopping) {
    try {
      const requestedRevision=await readAccountPositions();
      if (!algo) disarm('algo-off');
      else if (controller.resumeAutomation()) log('Auto đã tự khôi phục theo lựa chọn đã bật (kiểm tra MT5 đạt, Algo BẬT).');
      if (!stopping) {
        if (starting) {
          if (boot.preserved!==undefined) {
            const verified=preservedPlan();
            if (!boot.restarted || !verified || verified!==boot.preserved) throw Error('Position handoff mismatch');
            boot.commit(verified);
            last='Đã đối chiếu vị thế. Desk tạm dừng, Auto và AI quản lý đang tắt.';
          } else {
            if (boot.restarted && (updateGate()!==true || !runner.paused)) throw Error('Unsafe restart');
            boot.commit();
          }
          starting=false;
          log(`Desk V2 ${boot.current.slice(0,12)}${boot.restarted?' · Paused · Auto OFF':''}`);
        }
        if (release.queued() && requestedRevision===release.status().revision) {
          restart=release.tick();
          if (restart) { stop(); break; }
        }
        fullModel.maybeRefresh();
        await syncLimit();
        if (stopping) break;
        if (!limits?.pending() && !writing) manager.poll(positions);
        manual?.poll(positions);
        await runner.pollOnce();
        if (!stopping) await top?.refresh();
        if (!stopping) void capital.refresh(mt5);
        if (!stopping) {
          updates.tick();
          void shadow?.poll();
          if (!runner.paused && !controller.snapshot().emergencyStop && !writing && !uncertain && !shadow?.isBusy()) void coins?.poll();
        }
      }
      lastPollAt = stamp();
    } catch {
      release.cancel();
      checked = 0; algo = false; disarm('mt5-check-failed');
      if (starting && boot.restarted) throw Error('V2 verification failed. Previous release retained.');
      log('MT5 check failed · Auto OFF');
    }
    if (!stopping) await wait(10_000);
  }
} finally {
  stop(); await Promise.allSettled([runner.idle(),manager.idle(),manual?.idle(),top?.idle()]); mt5.close();
  await learning?.drain();
}
await finishHandoff(boot,restart,()=>restart.kind==='preserve'
  ? !!restart.preserved && preservedPlan(true)===restart.preserved
  : checkUpdateGate(releaseState(true))===true);
