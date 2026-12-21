// Observation only: no controller, MCP client, model, execution or watchlist mutation.
import {execFile} from 'node:child_process';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {tradingSymbols} from './deepseek-profile.mjs';

const roster = 'AUDCADc,AUDCHFc,AUDJPYc,AUDNZDc,AUDUSDc,BTCUSDc,CADJPYc,CHFJPYc,ETHUSDc,EURAUDc,EURCADc,EURCHFc,EURGBPc,EURJPYc,EURNZDc,EURUSDc,GBPAUDc,GBPCADc,GBPCHFc,GBPJPYc,GBPNZDc,GBPUSDc,NZDJPYc,NZDUSDc,USDCADc,USDCHFc,USDJPYc,XAGUSDc,XAUUSDc';
const extras = new Set(roster.split(',').filter(s=>!tradingSymbols.includes(s)));
const HOUR=3600000, horizons=[1,4,8];
const hour = now => Math.floor(now/HOUR)*HOUR;
const positive = n => Number.isFinite(n) && n>0;

function waitingFor(markets, now) {
  const rows=Array.isArray(markets)?markets:[];
  const reasons=[];
  for (const symbol of tradingSymbols) {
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
  if (rows.length!==5 && !reasons.length) reasons.push('Danh sách không đúng 5 mã');
  return reasons;
}
export function allHold(markets, now) {
  return waitingFor(markets,now).length===0;
}

export function readerEnv(env) {
  if (env.MT5_TRADING_ENABLED!=='0' || env.MT5_READONLY_ACCOUNT!=='real' || env.MT5_PASSWORD ||
      !env.MT5_PYTHON || !env.MT5_TERMINAL_PATH || !/^\d+$/.test(env.MT5_LOGIN) ||
      !/^Exness-MT5Real\d+$/.test(env.MT5_SERVER) || env.MT5_ALLOWED_SYMBOLS!==tradingSymbols.join(',')) throw Error('pins');
  const child={MT5_ALLOWED_SYMBOLS:roster,MT5_RECONNECT_ATTEMPTS:'1',MT5_TRADING_ENABLED:'0',MT5_READONLY_ACCOUNT:'real'};
  for (const key of ['SystemRoot','WINDIR','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','MT5_LOGIN','MT5_SERVER','MT5_TERMINAL_PATH']) {
    if (env[key]) child[key]=env[key];
  }
  return child;
}

function observe(request, signal) {
  return new Promise((ok,fail)=>{
    const child=execFile(process.env.MT5_PYTHON,['-IB',resolve('mt5-bridge/scanner_shadow.py'),'--shadow-readonly'],
      {windowsHide:true,env:readerEnv(process.env),timeout:20000,maxBuffer:32768,signal}, (error,out)=>{
        if(error) return fail(error);
        try { ok(JSON.parse(out)); } catch { fail(Error('format')); }
      });
    child.stdin.on('error',fail);
    child.stdin.end(JSON.stringify(request)+'\n');
  });
}

function validRows(rows) {
  return Array.isArray(rows) && rows.length<=3 && new Set(rows.map(r=>r.symbol)).size===rows.length &&
    rows.every(r=>extras.has(r.symbol) && [1,-1].includes(r.side) && positive(r.entry) && positive(r.fee) &&
      Number.isInteger(r.score) && r.score>=70 && r.score<=100 && Number.isFinite(r.rr) && r.rr>=1.5);
}

export function shadowScanner({file,allowed,markets,now=Date.now,read=observe,settings}) {
  let runs=[], busy, stopped=false, broken=false, error=false;
  try {
    const saved=JSON.parse(readFileSync(file,'utf8'));
    if (!Array.isArray(saved) || saved.length>720 || !saved.every((r,i)=>Number.isSafeInteger(r.at) &&
        (!i || hour(r.at)>hour(saved[i-1].at)) && validRows(r.rows) && r.rows.every(row=>
          row.outcomes && horizons.every(h=>row.outcomes[h]==null || Number.isFinite(row.outcomes[h]))))) throw Error('journal');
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
    for (const run of runs) for (const r of run.rows) for (const h of horizons) {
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
      for (const run of runs.slice(-9)) for (const r of run.rows) {
        if (horizons.some(h=>!(h in r.outcomes) && run.at+h*HOUR<=start)) due.add(r.symbol);
      }
      const scan=(!last || hour(last.at)<hour(start)) && allHold(markets(),start);
      if (!scan && !due.size) return;
      // Reserve the hour before starting the process. Do not retry a failed scan on every poll.
      if (scan) {
        runs.push({at:start,valid:0,rows:[],status:'FAILED'});
        runs=runs.slice(-720);
        save();
        if (broken) return;
      }
      busy=new AbortController();
      const result=await read({scan,quotes:[...due]},busy.signal);
      const end=now();
      if (!enabled() || busy.signal.aborted || end<start || end-start>30000 ||
          !Number.isSafeInteger(result.at) || result.at<start-1000 || result.at>end || !result.quotes) return;
      const changed=settle(end,result.quotes);
      if (scan && hour(start)===hour(end) && allHold(markets(),end) && validRows(result.rows) &&
          Number.isInteger(result.valid) && result.valid>=result.rows.length && result.valid<=29) {
        // Presentation policy can only narrow an already validated V3 shortlist.
        const selected=rules ? result.rows.filter(r=>r.score>=rules.minScore && r.rr>=rules.minRewardRisk)
          .slice(0,rules.maxCandidates) : result.rows;
        const rows=selected.map(({symbol,side,score,rr,entry,fee})=>({symbol,side,score,rr,entry,fee,outcomes:{}}));
        runs[runs.length-1]={at:Math.max(start,result.at),valid:result.valid,rows,status:rows.length?'WATCH':result.valid?'HOLD':'NO_DATA'};
      }
      if (changed || scan) save();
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
      return {status,at:current?last.at:null,valid:current?last.valid:null,history,
        attemptCount:runs.length,lastAttempt:last?{at:last.at,status:busy && current?'READING':last.status}:null,
        ...(status==='WAIT'?{waiting:waitingFor(markets(),at)}:{})};
    } catch { return {status:'ERROR'}; }
  }
  return {poll,view,isBusy:()=>!!busy,stop(){stopped=true; busy?.abort();}};
}
