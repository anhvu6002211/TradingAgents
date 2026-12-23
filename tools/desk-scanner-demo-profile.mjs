// Alternate, mutually exclusive 8795 profile. No change to the live bootstrap or its active release.
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {bundleFrom} from './desk-release.mjs';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {liveAnalysis, tradingSymbols} from './deepseek-profile.mjs';
import {roster, shadowScanner} from './desk-scanner.mjs';

// Pin all Desk modules to the separately built demo tree. Keep the existing research engine.
export async function demoModules() {
  const prefix=new URL('../.forex-desk/deepseek-live-build/',import.meta.url).href;
  const build=process.env.DESK_DEMO_BUILD;
  if (!/^verify-[a-zA-Z0-9_-]+$/.test(build??'')) throw Error('Select a verified isolated build');
  const demo=new URL('../.forex-desk/'+build+'/',import.meta.url).href;
  if (readFileSync(new URL('offline-passed',demo),'utf8')!==bundleFrom(resolve('.forex-desk',build,'forex')).id)
    throw Error('Offline checks required');
  registerHooks({resolve(s,c,next){
    if (s.startsWith('.') && c.parentURL) {
      const url=new URL(s,c.parentURL).href;
      if (url.startsWith(prefix)) return next(demo+url.slice(prefix.length),c);
    }
    return next(s,c);
  }});
  const load=name=>import('../.forex-desk/deepseek-live-build/'+name+'.js');
  return { ...await import('./desk-scanner-demo.mjs'), ...await import('./deepseek-live.mjs'),
    ...await load('forex/auto-controller'), ...await load('forex/desk-runner'), ...await load('forex/ai-budget'),
    ...await load('forex/mt5-mcp-client'), ...await load('forex/web'), ...await load('forex/catalog'),
    ...await load('models/openai-compatible') };
}

export function verifiedDemo(health, exposure, env) {
  return health?.connected===true && health.bridge_mode==='read-only' && health.account?.account_type==='demo' &&
    health.account.server===env.MT5_SERVER && health.account.currency===env.MT5_COSTS_CURRENCY &&
    exposure?.account_currency===env.MT5_COSTS_CURRENCY && Array.isArray(exposure.positions) &&
    exposure.count===exposure.positions.length && exposure.unknown_risk_count===0;
}

async function run() {
  const env=process.env;
  if (process.argv.length!==3 || process.argv[2]!=='--scanner-demo' || env.DESK_LIVE_LIMITS==='1' ||
      env.TRADINGAGENTS_BASE_URL!=='https://api.vilao.ai/v1' || !env.TRADINGAGENTS_MODEL ||
      !env.TRADINGAGENTS_MODEL_API_KEY?.trim() || env.FOREX_WEB_PORT!=='8795') throw Error('Explicit 8795 DEMO profile required');
  const api=await demoModules();
  api.demoEnv(env);
  const dir=resolve('.forex-desk/profiles/scanner-demo');
  mkdirSync(dir,{recursive:true});
  const lock=join(dir,'unconfirmed-demo.json');
  const baseURL=env.TRADINGAGENTS_BASE_URL;
  const client=api.openAICompatibleClient({baseURL,model:env.TRADINGAGENTS_MODEL,apiKey:env.TRADINGAGENTS_MODEL_API_KEY.trim(),
    fetch(input,init){
      if(new URL(input instanceof Request ? input.url : input).href!==baseURL+'/chat/completions') throw Error('Provider URL');
      return fetch(input,{...init,redirect:'error'});
    }});
  delete env.TRADINGAGENTS_MODEL_API_KEY;
  const mt5=new api.Mt5McpClient({readOnlyAccount:'demo'});
  const controller=new api.AutoTradingController(join(dir,'auto-state.json'));
  if(existsSync(lock)) controller.setEmergencyStop(true);
  const budget=new api.AiBudgetGuard(api.budgetLimitsFromEnv(),join(dir,'ai-budget.json'));
  const signals=[], events=[];
  let checked=0, positions=[], algo=false, stopping=false;
  function emit(e){
    if(e.type==='signal') {
      signals.unshift(e); signals.splice(30);
      events.unshift(`${e.at} ${e.signal.symbol} ${e.signal.displayStatus}`);events.splice(30);
    }
  }
  const runner=new api.ForexDeskRunner({...liveAnalysis(api.dailyCountLimit(env.FOREX_MAX_RUNS_PER_SYMBOL_PER_DAY)),
    // The demo scanner still requires all five primary markets to HOLD.
    symbols:[...tradingSymbols], mt5, budget, emit, requiredAgents:api.FOREX_AGENT_NAMES, verifiedAnalysisClock:true, limitOrders:true,
    allowDataRecovery:()=>!controller.snapshot().emergencyStop, permissionVersion:()=>controller.version,
    analyze:api.deskAnalyzer(client,tradingSymbols,true)});
  const fresh=()=>!stopping && !runner.paused && !controller.snapshot().emergencyStop && !existsSync(lock) &&
    checked>0 && Date.now()>=checked && Date.now()-checked<=25000;
  const markets=()=>runner.analysisStatus();
  const top=api.topReview({markets,controller,mt5,budget,emit,currency:env.MT5_COSTS_CURRENCY,
    available:()=>fresh() && !positions.length, analyze:api.deskAnalyzer(client,roster.split(','),true),
    send:api.demoPort(lock)});
  const scanner=shadowScanner({file:join(dir,'scanner-v3.json'),allowed:fresh,markets,read:api.readDemo,onTop:top.onTop});
  const web=api.startWebServer({port:8795,runner,controller,
    live:{session:randomUUID(),scannerDemo:true,blocked:()=>!fresh() || !algo || positions.length!==0 || !!top.idle(),
      status:()=>existsSync(lock)?'KHÓA · Kiểm tra lệnh DEMO trên MT5':!checked?'Chưa xác nhận DEMO':top.status(),shadow:scanner.view},
    worker:()=>({lastPollAt:checked?new Date(checked).toISOString():null,pollSeconds:10,usage:budget.snapshot(),events}),
    queue:{snapshot:()=>({pending:[],outcomes:[],openOrders:positions.length,tradingEnabled:true,autoTrade:controller.canAutoEntry()}),
      clear(){top.cancel();},dismiss:()=>false},positions:()=>positions,signals:()=>signals,
    agentNames:[],hasApiKey:()=>false,setModelConfig:()=>({ok:false})},console.log);
  function stop(){stopping=true;scanner.stop();top.stop();runner.stop();controller.setAutoEntry(false);web.close();}
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try {
    await once(web.server,'listening');
    while(!stopping) {
      try {
        const start=Date.now();
        const h=await mt5.callTool('mt5_health_check',{}), p=await mt5.callTool('mt5_get_open_positions',{});
        if(!verifiedDemo(h,p,env) || Date.now()-start>25000) throw Error('Invalid DEMO state');
        checked=start; positions=p.positions; algo=h.terminal?.algo_trading_enabled_in_terminal===true;
        if(!algo || existsSync(lock)) controller.setAutoEntry(false);
        if(!stopping && !controller.snapshot().emergencyStop){
          await runner.pollOnce();
          await top.refresh();
          void scanner.poll();
        }
      } catch {checked=0;algo=false;positions=[];controller.setAutoEntry(false);top.cancel();}
      if(!stopping) await wait(10000);
    }
  } finally {stop();await Promise.allSettled([runner.idle(),top.idle()]);mt5.close();}
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await run();
