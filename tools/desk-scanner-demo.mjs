// Optional Top 1 adapter for the existing 8795 Desk. No LIVE port, no history playback.
import {execFile, spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {existsSync, writeFileSync, unlinkSync} from 'node:fs';
import {resolve} from 'node:path';
import {allHold, roster} from './desk-scanner.mjs';
import {tradingSymbols} from './deepseek-profile.mjs';
import {createScannerDemoReview} from '../.forex-desk/deepseek-live-build/forex/auto-entry.js';

const extra = symbol => roster.split(',').includes(symbol) && !tradingSymbols.includes(symbol);
const hour = t => Math.floor(t/3600000);
export function demoEnv(env, symbol) {
  if (env.MT5_READONLY_ACCOUNT !== 'demo' || env.MT5_TRADING_ENABLED !== '0' || env.MT5_PASSWORD ||
      !env.MT5_PYTHON || !env.MT5_TERMINAL_PATH || !/^\d+$/.test(env.MT5_LOGIN ?? '') ||
      !env.MT5_SERVER?.trim() || /real/i.test(env.MT5_SERVER) || !/^[A-Z]{3}$/.test(env.MT5_COSTS_CURRENCY ?? '') ||
      env.MT5_ALLOWED_SYMBOLS !== roster || (symbol !== undefined && !extra(symbol))) throw Error('DEMO pins required');
  const child = Object.fromEntries(Object.entries(env).filter(([k]) =>
    /^(SystemRoot|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|MT5_(LOGIN|SERVER|TERMINAL_PATH|READONLY_ACCOUNT|TRADING_ENABLED|COSTS_CURRENCY|SERVER_UTC_OFFSET_HOURS|PER_TRADE_RISK_PCT|MAX_TOTAL_RISK_PCT|(?:ESTIMATED_COSTS_PER_LOT|MAX_SPREAD_POINTS|MAX_ENTRY_DEVIATION_POINTS|SLIPPAGE_POINTS|MAX_TICK_AGE_SECONDS)(?:_[A-Z0-9_]+)?))$/i.test(k)));
  return {...child, MT5_ALLOWED_SYMBOLS:symbol ?? roster, MT5_RECONNECT_ATTEMPTS:'1'};
}
export function readDemo(request, signal) {
  return new Promise((ok,fail) => {
    const child = execFile(process.env.MT5_PYTHON,['-IB',resolve('mt5-bridge/scanner_shadow.py'),'--scanner-demo-readonly'],
      {windowsHide:true,env:demoEnv(process.env),timeout:20000,maxBuffer:32768,signal}, (error,out) => {
        if(error) return fail(error);
        try { ok(JSON.parse(out)); } catch { fail(Error('format')); }
      });
    child.stdin.on('error',fail);
    child.stdin.end(JSON.stringify(request)+'\n');
  });
}

// A different protocol and worker from livePort. Loss of confirmation leaves a durable lock.
export function demoPort(lock, env=process.env, launch=spawn) {
  return async (order, authorized) => {
    if (!extra(order.symbol) || !authorized() || existsSync(lock)) return 'REFUSED';
    const child=launch(env.MT5_PYTHON,['-IBu',resolve('mt5-bridge/scanner_demo_entry.py'),'--scanner-demo-market'],
      {env:{...demoEnv(env,order.symbol),DESK_DEMO_MARKET_WORKER:'1',MT5_TRADING_ENABLED:'1'},stdio:['pipe','pipe','ignore'],windowsHide:true});
    const lines=createInterface({input:child.stdout});
    const replies=lines[Symbol.asyncIterator]();
    const timer=setTimeout(()=>{lines.close();child.kill();},20000);
    child.on('error',()=>lines.close());
    child.stdin.on('error',()=>lines.close());
    let committed=false;
    try {
      child.stdin.write(JSON.stringify(order)+'\n');
      for await (const line of replies) {
        if (line==='DEMO_READY' && !committed) {
          if (!authorized()) return 'REFUSED';
          writeFileSync(lock,JSON.stringify({cycle:order.cycle,symbol:order.symbol}),{flag:'wx',flush:true});
          committed=true;
          child.stdin.end('DEMO_COMMIT '+order.cycle+'\n');
        } else if (line==='DEMO_REFUSED') {
          if (committed) unlinkSync(lock);
          return 'REFUSED';
        } else if (committed && /^DEMO_CONFIRMED [1-9]\d*$/.test(line)) {
          unlinkSync(lock);
          return 'CONFIRMED';
        } else break;
      }
      if (committed) throw Error('Unconfirmed DEMO order');
      return 'REFUSED';
    } finally {
      clearTimeout(timer);
      if (!child.stdin.writableEnded) child.stdin.end();
    }
  };
}

export function topReview({markets, available, controller, mt5, budget, analyze, currency, send, now=Date.now, emit}) {
  let current, usedHour=-1, stopped=false, status='Chờ ứng viên mới';
  const evidence = rows => JSON.stringify(rows.map(m=>[m.symbol,m.startedAt,m.result?.at]));
  const valid = job => {
    const rows=markets(), t=now();
    return !stopped && current===job && !job.cancelled && available() && controller.version===job.version &&
      hour(t)===job.hour && t>=job.at && allHold(rows,t) && evidence(rows)===job.evidence;
  };
  function onTop({symbol,side,at}) {
    const t=now();
    if (stopped || current || !extra(symbol) || ![1,-1].includes(side) || !Number.isSafeInteger(at) ||
        at>t || t-at>30000 || hour(at)!==hour(t) || hour(t)<=usedHour || !available() || !allHold(markets(),t)) return;
    usedHour=hour(t);
    const job={symbol,at,hour:usedHour,version:controller.version,armed:controller.canAutoEntry(),cancelled:false,evidence:evidence(markets())};
    current=job;
    status=symbol+' · Kiểm tra dữ liệu';
    job.done=run(job,side).catch(()=>{status=symbol+' · HOLD · lỗi kiểm tra';})
      .finally(()=>{job.runner?.stop();current=undefined;});
  }
  async function run(job,side) {
    const {symbol}=job;
    const reader={async callTool(name,args,...rest){
      const value=await mt5.callTool(name,args,...rest);
      if(name==='mt5_calculate_position_size' && value?.account_type!=='demo') throw Error('DEMO proof required');
      if(name==='mt5_poll_state' && Date.parse(value?.symbols?.[symbol]?.last_closed_h1_open_utc)!==(job.hour-1)*3600000)
        throw Error('Wrong H1');
      return value;
    }};
    const desk=createScannerDemoReview({symbols:[symbol],mt5:reader,budget,now,limitOrders:true,verifiedAnalysisClock:true,
      gate:{syncToH1:true}, analyze:async (...args)=>{
        if (!valid(job)) throw Error('Review expired');
        status=symbol+' · Main + 8 đang phân tích';
        return analyze(...args);
      },emit(event){
        if (event.type==='signal') {
          const s=event.signal;
          status=`${symbol} · ${s.displayStatus} · ${s.execution.replace(/^LIVE_/,'DEMO_')}`;
          emit?.(event);
        }
      }},controller,currency,()=>{},async (order,authorize)=>{
        const allowed=()=>job.armed && valid(job) && authorize() && order.symbol===symbol &&
          order.side===(side===1?'buy':'sell') && job.runner.analysisStatus()[0]?.analyzedH1Close===new Date(job.hour*3600000).toISOString();
        if (!allowed()) return 'REFUSED';
        return send({...order,expires_ms:Math.min(order.expires_ms,(job.hour+1)*3600000)},allowed);
      });
    job.runner=desk.runner;
    await job.runner.pollOnce(true);
    const row=job.runner.analysisStatus()[0];
    if (!valid(job) || row.dataIssue || row.feeIssue || !job.runner.analyzeNow({symbol}).started) {
      status=symbol+' · HOLD · dữ liệu, phí hoặc quyền chưa hợp lệ'; return;
    }
    await job.runner.idle();
    const result=job.runner.analysisStatus()[0];
    if (result.failed || !result.result || result.result.displayStatus==='DATA_HOLD') status=symbol+' · HOLD · không xác minh được lượt phân tích';
  }
  function cancel(){ if(current){current.cancelled=true;current.runner?.stop();} }
  return {onTop, status:()=>status, idle:()=>current?.done,
    async refresh(){const job=current;if(!job) return;if(!valid(job)) return cancel();
      if(job.runner?.analyzing) await job.runner.pollOnce(true);},
    cancel, stop(){stopped=true;cancel();}};
}
