// Observation only: no controller, MCP client, model, execution or watchlist mutation.
import {execFile} from 'node:child_process';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {tradingSymbols} from './deepseek-profile.mjs';
import {scannerFloor} from './desk-updates.mjs';
import {observations, observationsView} from './desk-intelligence.mjs';

export const roster = 'AUDCADc,AUDCHFc,AUDJPYc,AUDNZDc,AUDUSDc,BTCUSDc,CADJPYc,CHFJPYc,ETHUSDc,EURAUDc,EURCADc,EURCHFc,EURGBPc,EURJPYc,EURNZDc,EURUSDc,GBPAUDc,GBPCADc,GBPCHFc,GBPJPYc,GBPNZDc,GBPUSDc,NZDJPYc,NZDUSDc,USDCADc,USDCHFc,USDJPYc,XAGUSDc,XAUUSDc';
export const primaryPair = Object.freeze(['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc']);
export const secondary = Object.freeze(roster.split(',').filter(s=>!primaryPair.includes(s)));
const HOUR=3600000, horizons=[1,4,8];
const hour = now => Math.floor(now/HOUR)*HOUR;
const positive = n => Number.isFinite(n) && n>0;

function waitingFor(markets, now, primary=tradingSymbols) {
  const rows=Array.isArray(markets)?markets:[];
  const reasons=[];
  for (const symbol of primary) {
    const matches=rows.filter(row=>row?.symbol===symbol), m=matches[0], r=m?.result;
    const reason=!m?'thiếu dữ liệu':matches.length!==1?'trùng mã':
      m.running!==false?'đang xử lý hoặc chưa rõ trạng thái':m.failed!==false?'phân tích chưa thành công':
      m.watchOnly?'chỉ theo dõi':m.dataIssue!==null?'dữ liệu cũ hoặc chưa hợp lệ':m.feeIssue!==null?'chưa xác nhận phí':
      r?.displayStatus==='DATA_HOLD'?(['H4','H1','M15'].map(tf=>`Nến ${tf} đã quá hạn.`).find(text=>text===r.dataReason) ?? 'lượt phân tích bị chặn do dữ liệu (DATA_HOLD)'):
      m.total===8 && m.completed===0 && !m.startedAt && !m.analyzedH1Close && m.nextH1Close?'chờ phân tích H1 đầu tiên (0/8)':
      m.total!==8 || m.completed!==8?'chưa đủ 8/8 chuyên gia':Date.parse(m.analyzedH1Close)!==hour(now)?'khác giờ H1':
      !r?'chưa có kết quả':r.displayStatus==='BLOCKED'?'Desk đã chặn (BLOCKED), không tính là HOLD':
      r.displayStatus!=='HOLD' || r.final!=='HOLD'?'không phải HOLD hợp lệ':
      // Desk suppresses repeated signals, not the completed analysis. The journal limits scans per H1.
      typeof r.duplicate!=='boolean'?'chưa xác minh trạng thái trùng của kết quả':
      !(Date.parse(r.at)>=hour(now) && Date.parse(r.at)<=now)?'sai giờ kết quả':null;
    if (reason) reasons.push(symbol+': '+reason);
  }
  if (rows.length!==primary.length && !reasons.length) reasons.push(`Danh sách không đúng ${primary.length} mã`);
  return reasons;
}
export function allHold(markets, now) {
  return waitingFor(markets,now).length===0;
}

export function pairHold(markets, now) {
  return !waitingFor(markets,now,primaryPair).length && markets.every(m=>!m.result.conditional && m.recovery!=='queued');
}
export function holdKey(rows) {
  return JSON.stringify(rows.map(m=>[m.symbol,m.startedAt,m.result?.at]));
}
// Only a single selected symbol may cross from the wide reader to a private worker.
export function pinWorker(env,symbol,mode=process.env.DESK_SCANNER_TOP1) {
  if (mode!=='1') return;
  if (env.MT5_ALLOWED_SYMBOLS!==roster || !roster.split(',').includes(symbol)) throw Error('Invalid worker pin');
  // Portfolio workers must read and stress all open symbols, but can act only on the pin.
  if (env.MT5_DESK_PORTFOLIO!=='four-top1-v1') env.MT5_ALLOWED_SYMBOLS=symbol;
  env.DESK_TOP1_WORKER_SYMBOL=symbol;
}
export function readerEnv(env) {
  if (env.MT5_TRADING_ENABLED!=='0' || env.MT5_READONLY_ACCOUNT!=='real' || env.MT5_PASSWORD ||
      !env.MT5_PYTHON || !env.MT5_TERMINAL_PATH || !/^\d+$/.test(env.MT5_LOGIN) ||
      !/^Exness-MT5Real\d+$/.test(env.MT5_SERVER) || env.MT5_ALLOWED_SYMBOLS!==(env.DESK_SCANNER_TOP1==='1'?roster:tradingSymbols.join(','))) throw Error('pins');
  const child={MT5_ALLOWED_SYMBOLS:roster,MT5_RECONNECT_ATTEMPTS:'1',MT5_TRADING_ENABLED:'0',MT5_READONLY_ACCOUNT:'real'};
  for (const key of ['SystemRoot','WINDIR','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','MT5_LOGIN','MT5_SERVER','MT5_TERMINAL_PATH']) {
    if (env[key]) child[key]=env[key];
  }
  return child;
}

function observe(request, signal, detailed=false, recovery=false) {
  return new Promise((ok,fail)=>{
    const worker=!detailed?'mt5-bridge/scanner_shadow.py':recovery?'mt5-bridge/scanner_recovery.py':'mt5-bridge/scanner_intelligence.py';
    const child=execFile(process.env.MT5_PYTHON,['-IB',resolve(worker),'--shadow-readonly'],
      {windowsHide:true,env:readerEnv(process.env),timeout:20000,maxBuffer:32768,signal}, (error,out)=>{
        if(error) return fail(error);
        try { ok(JSON.parse(out)); } catch { fail(Error('format')); }
      });
    child.stdin.on('error',fail);
    child.stdin.end(JSON.stringify(request)+'\n');
  });
}

function validRows(rows,extras,zeroCommission=false,relaxed=false) {
  const floor=relaxed ? scannerFloor : {minScore:70,minRewardRisk:1.5};
  return Array.isArray(rows) && rows.length<=3 && new Set(rows.map(r=>r.symbol)).size===rows.length &&
    rows.every(r=>extras.has(r.symbol) && (!relaxed || !['ETHUSDc','XAGUSDc'].includes(r.symbol)) &&
      [1,-1].includes(r.side) && positive(r.entry) &&
      (zeroCommission ? r.fee===0 : positive(r.fee)) &&
      Number.isInteger(r.score) && r.score>=floor.minScore && r.score<=100 && Number.isFinite(r.rr) && r.rr>=floor.minRewardRisk);
}

// Counts only. An absent/old/invalid breakdown must never affect V3 selection or journal loading.
function funnel(raw, valid, shown,extras) {
  if (!raw) return undefined;
  const {extras: available, setup, score, shortlist} = raw;
  const counts = [available, setup, score, shortlist, shown];
  if (!counts.every((n,i) => Number.isInteger(n) && n >= 0 && (!i || n <= counts[i-1])) ||
      available > Math.min(extras.size, valid) || available < valid - (29-extras.size) || shortlist > 3) return undefined;
  return {extras:available, setup, score, shortlist, shown};
}

export function shadowScanner({file,allowed,markets,now=Date.now,read=observe,settings,onTop,intelligence=false,recovery=false,focused=false,revision=()=>0,zeroCommission=false,relaxed=false}) {
  if (relaxed && !focused) throw Error('Relaxed scan requires four primaries');
  const noFee=focused===true && zeroCommission===true;
  const primary=focused?primaryPair:tradingSymbols;
  const extras=new Set(roster.split(',').filter(s=>!primary.includes(s)));
  const ready=focused?pairHold:allHold;
  const detailed=focused || (intelligence===true && !onTop);
  const names=roster.split(',');
  function tracked(run) {
    return detailed && run.diagnostics ? run.rows.concat(run.diagnostics.filter(r=>r.outcomes)) : run.rows;
  }
  let runs=[], busy, stopped=false, broken=false, error=false;
  try {
    const saved=JSON.parse(readFileSync(file,'utf8'));
    if (!Array.isArray(saved) || saved.length>720 || !saved.every((r,i)=>Number.isSafeInteger(r.at) &&
        (!i || hour(r.at)>hour(saved[i-1].at)) && validRows(r.rows,extras,focused && r.zeroCommission===true,relaxed) && r.rows.every(row=>
          row.outcomes && horizons.every(h=>row.outcomes[h]==null || Number.isFinite(row.outcomes[h]))))) throw Error('journal');
    if (detailed) for (const run of saved) {
      run.diagnostics=observations(run.diagnostics,names,extras,run);
    }
    runs=saved;
  } catch(e) { broken=e.code!=='ENOENT'; }
  function save() {
    try {
      writeFileSync(file+'.tmp',JSON.stringify(runs),{mode:0o600});
      renameSync(file+'.tmp',file);
    } catch { broken=true; }
  }
  function enabled(){ return !stopped && !broken && allowed(); }
  function settle(at, quotes) {
    let changed=false;
    for (const run of runs) for (const r of tracked(run)) for (const h of horizons) {
      const target=run.at+h*HOUR;
      if (h in r.outcomes || target>at) continue;
      const q=quotes[r.symbol];
      if (positive(q?.bid) && positive(q.ask) && q.ask>q.bid && q.time>=target && q.time<=at && q.time<=target+30000) {
        const exit=r.side===1 ? q.bid : q.ask;
        const bp=(r.side*(exit-r.entry)-r.fee)*10000/r.entry;
        r.outcomes[h]=Number.isFinite(bp) ? +bp.toFixed(5) : null;
      } else if (at>target+30000) r.outcomes[h]=null;
      else continue;
      changed=true;
    }
    return changed;
  }
  async function poll() {
    if (busy || stopped || broken) return;
    try {
      if (!enabled()) return;
      const start=now(), last=runs.at(-1), rules=settings?.();
      if (settle(start,{})) save();
      if (broken) return;
      const due=new Set();
      for (const run of runs.slice(-9)) for (const r of tracked(run)) {
        if (horizons.some(h=>!(h in r.outcomes) && run.at+h*HOUR<=start)) due.add(r.symbol);
      }
      const initial=markets(), version=revision();
      const scan=(!last || hour(last.at)<hour(start)) && ready(initial,start);
      const key=scan && focused ? holdKey(initial) : null;
      if (!scan && !due.size) return;
      // Reserve the hour before starting the process. Do not retry a failed scan on every poll.
      if (scan) {
        runs.push({at:start,valid:0,rows:[],status:'FAILED'});
        runs=runs.slice(-720);
        save();
        if (broken) return;
      }
      busy=new AbortController();
      const result=await read({scan,quotes:[...due],...(focused?{focused:true}:{}),...(noFee?{zeroCommission:true}:{}),
        ...(relaxed?{relaxed:true}:{})},busy.signal,detailed,focused || (detailed && recovery===true));
      const end=now();
      if (!enabled() || busy.signal.aborted || end<start || end-start>30000 ||
          !Number.isSafeInteger(result.at) || result.at<start-1000 || result.at>end || !result.quotes) return;
      const changed=settle(end,result.quotes);
      if (scan && hour(start)===hour(end) && ready(markets(),end) &&
          (!focused || (version===revision() && key===holdKey(markets()))) && validRows(result.rows,extras,noFee,relaxed) &&
          Number.isInteger(result.valid) && result.valid>=result.rows.length && result.valid<=29) {
        // Presentation policy can only narrow an already validated V3 shortlist.
        const filtered=rules ? result.rows.filter(r=>r.score>=rules.minScore && r.rr>=rules.minRewardRisk)
          .slice(0,rules.maxCandidates) : result.rows;
        const selected=focused?filtered.slice(0,1):filtered;
        const rows=selected.map(({symbol,side,score,rr,entry,fee})=>({symbol,side,score,rr,entry,fee,outcomes:{}}));
        const counts = result.funnel?.shortlist === result.rows.length && funnel(result.funnel,result.valid,rows.length,extras);
        const run={at:Math.max(start,result.at),valid:result.valid,rows,status:rows.length?'WATCH':result.valid?'HOLD':'NO_DATA',
          ...(relaxed ? {relaxed:true} : {}),
          ...(noFee ? {zeroCommission:true} : {}), ...(counts ? {funnel:counts} : {})};
        if (detailed) run.diagnostics=observations(result.diagnostics,names,extras,run,result.rows);
        runs[runs.length-1]=run;
      }
      if (changed || scan) save();
      // Only a freshly validated result, never journal replay or a 1/4/8h update.
      // No quote, lot, authority or order is copied from the scanner.
      const fresh = scan && runs.at(-1);
      if (onTop && fresh?.status === 'WATCH' && enabled() && !busy.signal.aborted) {
        const {symbol,side}=fresh.rows[0];
        onTop({symbol,side,at:fresh.at});
      }
      error=false;
    } catch { error=true; } finally { busy=undefined; }
  }
  function view() {
    try {
      if (broken || !enabled()) return {status:broken?'ERROR':'PAUSED'};
      const at=now(), last=runs.at(-1), current=last && hour(last.at)===hour(at) && last.at<=at;
      const status=busy?'READING':error?'ERROR':current?last.status:'WAIT';
      const history=runs.filter(r=>r.rows.length).slice(-(settings?.().historyLimit ?? 10)).reverse().map(run=>({at:run.at,
        rows:run.rows.map(({symbol,side,score,rr,outcomes})=>({symbol,side,score,rr,outcomes:Object.fromEntries(
          horizons.filter(h=>h in outcomes).map(h=>[h,outcomes[h]]))}))}));
      // Candidate history omits empty scans; report retained attempts separately.
      const counts=current && ['HOLD','WATCH','NO_DATA'].includes(status) && funnel(last.funnel,last.valid,last.rows.length,extras);
      return {status,at:current?last.at:null,valid:current?last.valid:null,history,
        ...(counts ? {funnel:counts} : {}),
        ...(detailed ? observationsView(runs,counts?last:null,settings?.().historyLimit ?? 10) : {}),
        attemptCount:runs.length,lastAttempt:last?{at:last.at,status:busy && current?'READING':last.status}:null,
        ...(status==='WAIT'?{waiting:waitingFor(markets(),at,primary)}:{})};
    } catch { return {status:'ERROR'}; }
  }
  return {poll,view,isBusy:()=>!!busy,stop(){stopped=true; busy?.abort();}};
}
