import {secondary, pairHold, holdKey} from './desk-scanner.mjs';

const H=3600000, hour=t=>Math.floor(t/H)*H;
// Construct the dormant runners while Auto is OFF. Only the current winner ever polls;
// refreshOnly prevents scheduled, recovery and M15 runs outside its one manual turn.
export function topOne({create,markets,available,controller,submit,submitLimit,eligible=secondary,now=Date.now}) {
  let current, used=-1, stopped=false, text='';
  const valid=job=>{
    const t=now(), rows=markets();
    return !stopped && current===job && !job.cancelled && t>=job.at && hour(t)===used &&
      controller.version===job.version && available() && pairHold(rows,t) && holdKey(rows)===job.key;
  };
  function port(symbol,send) {
    if (!send) return undefined;
    return async (order,authorized,plan)=>{
      const job=current;
      const allowed=()=>job?.symbol===symbol && order.symbol===symbol && job.armed && valid(job) &&
        controller.canAutoEntry() && authorized() && order.side===job.side &&
        Date.parse(job.runner.analysisStatus()[0].analyzedH1Close)===used;
      if (!allowed() || job.attempted) return 'REFUSED';
      job.attempted=true;
      job.order=Object.freeze({...order,expires_ms:Math.min(order.expires_ms,used+H)});
      try { return await send(job.order,allowed,plan); }
      finally { job.order=undefined; }
    };
  }
  const pool=new Map(secondary.filter(symbol=>eligible.includes(symbol)).map(symbol=>[symbol,create({symbols:[symbol],submit:port(symbol,submit),
    submitLimit:port(symbol,submitLimit)}).runner]));
  async function run(job) {
    const {runner,symbol}=job;
    await runner.pollOnce(true);
    const row=runner.analysisStatus()[0];
    if (!valid(job) || row.dataIssue || row.feeIssue || Date.parse(row.nextH1Close)!==used+H ||
        !runner.analyzeNow({symbol}).started) {
      text=symbol+' · HOLD · dữ liệu, phí hoặc điều kiện chưa hợp lệ'; return;
    }
    await runner.idle();
    const r=runner.analysisStatus()[0];
    const signal=runner.recentSignals(1)[0]?.signal;
    const receipt=signal?.at===r.result?.at && !r.result?.duplicate ? signal?.execution : null;
    text=`${symbol} · ${r.completed}/8 · ${r.failed || !r.result ? 'HOLD' : r.result.displayStatus}`+
      (receipt?' · '+receipt:'');
  }
  function onTop({symbol,side,at}) {
    const t=now(), rows=markets();
    if (stopped || current || !pool.has(symbol) || ![1,-1].includes(side) || !Number.isSafeInteger(at) ||
        at>t || t-at>30000 || hour(at)!==hour(t) || hour(t)<=used || !available() || !pairHold(rows,t)) return;
    used=hour(t);
    const job={symbol,at,side:side===1?'buy':'sell',runner:pool.get(symbol),key:holdKey(rows),
      version:controller.version,armed:controller.canAutoEntry()};
    current=job;
    job.done=run(job).catch(()=>{text=symbol+' · HOLD · lỗi kiểm tra';}).finally(()=>{current=undefined;});
  }
  return {onTop, idle:()=>current?.done, owns:order=>!!order && current?.order===order,
    status:()=>current?`${current.symbol} · Đang phân tích ${current.runner.analysisStatus()[0].completed}/8`:hour(now())===used?text:'',
    async refresh(){
      const job=current;
      if (!job || job.attempted) return;
      if (!valid(job)) { job.cancelled=true; return; }
      if(job.runner.analyzing) await job.runner.pollOnce(true);
    },
    stop(){ stopped=true; current?.runner.stop(); },
  };
}
