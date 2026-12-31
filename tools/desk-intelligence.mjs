// Optional observations, never a source of candidates or Top 1 events.
const frames = new Set(['TRENDING_UP','TRENDING_DOWN','RANGING','VOLATILE','UNCLEAR']);
const setups = new Set(['TREND_PULLBACK','BREAKOUT_RETEST','BREAKOUT']);
const rejected = new Set(['LOW_NET_RR','LOW_SCORE','OUTSIDE_TOP_5','TOP_3_FULL','UNKNOWN_CORRELATION','CORRELATED','DISPLAY_FILTER']);
const skipped = new Set(['NO_H4_TREND','H1_STRUCTURE','FRAME_CONFLICT','M15_MOMENTUM','WAIT_SETUP']);
const failures = new Set(('OUTSIDE_ROSTER STALE_TICK INVALID_QUOTE UNAVAILABLE CONTRACT_CHANGED NO_BARS GAP_M15 GAP_H1 GAP_H4 '+
  'STALE_OR_FUTURE_SNAPSHOT FUTURE_TICK MIN_VOLUME MISSING_COST SPREAD_LIMIT SHORT_HISTORY STALE_BARS NO_TICKS '+
  'NO_MOVEMENT PRICE_MOVED INVALID_SPREAD INVALID_OHLC INVALID_TICK_TIME INVALID_TICK_VOLUME UNALIGNED_OR_FORMING '+
  'INVALID_NUMBER INVALID_SPECS INVALID_DATA').split(' '));
const positive = x => Number.isFinite(x) && x>0;
const horizons = [1,4,8];

function freshness(d) {
  const ages={};
  for (const tf of ['H4','H1','M15']) {
    const value=d.ages?.[tf];
    if (Number.isSafeInteger(value) && value>=0) ages[tf]=value;
  }
  return {...(Object.keys(ages).length?{ages}:{}),...(typeof d.retry==='boolean'?{retry:d.retry}:{})};
}

// Parse both live observations and disk history. Copy only expected scalars. Never
// accept prefilled outcomes on a fresh observation, or replay a primary or a pick.
export function observations(raw, names, extras, run, freshRows) {
  if (!Array.isArray(raw) || raw.length!==names.length || !run.funnel) return;
  const byName=new Map(raw.map(d=>[d?.symbol,d]));
  const rows=[];
  for (const symbol of names) {
    const d=byName.get(symbol);
    if (!d || typeof d.valid!=='boolean') return;
    if (!d.valid) {
      if (!failures.has(d.reason)) return;
      rows.push({symbol,valid:false,reason:d.reason,...freshness(d)}); continue;
    }
    const {h4,h1,m15,side,rr,spread,setup,score}=d;
    const fallback=run.relaxed===true && ['RANGING','UNCLEAR'].includes(h4);
    const direction=fallback ? (d.h1Structure==='HH_HL'?1:d.h1Structure==='LH_LL'?-1:0)
      : h4==='TRENDING_UP'?1:h4==='TRENDING_DOWN'?-1:0;
    if (![h4,h1,m15].every(f=>frames.has(f)) || side!==direction ||
        !Number.isFinite(rr) || !positive(spread) || !(setup===null || setups.has(setup)) ||
        !(score===undefined || (Number.isInteger(score) && score>=0 && score<=100))) return;
    const picked=run.rows.some(r=>r.symbol===symbol);
    let reason=d.reason, source=d;
    if (freshRows) {
      const original=freshRows.find(r=>r.symbol===symbol);
      if (!!original !== (reason==='WATCHLIST') || reason==='DISPLAY_FILTER') return;
      if (original && !picked) { reason='DISPLAY_FILTER'; source=original; }
    }
    if (picked!==(reason==='WATCHLIST') || (!extras.has(symbol))!==(reason==='PRIMARY')) return;
    const row={symbol,valid:true,h4,h1,m15,side,rr,spread,setup,score,reason,...freshness(d)};
    if (fallback && side) row.h1Structure=d.h1Structure;
    if (rejected.has(reason)) {
      if (!side || !setup || !positive(source.entry) || !(positive(source.fee) || (run.zeroCommission===true && source.fee===0)) || source.fee>=source.entry) return;
      const outcomes={};
      if (!freshRows) {
        if (!d.outcomes || typeof d.outcomes!=='object' || Array.isArray(d.outcomes)) return;
        for (const h of horizons) if (Object.hasOwn(d.outcomes,h)) {
          const bp=d.outcomes[h];
          if (bp!==null && !Number.isFinite(bp)) return;
          outcomes[h]=bp;
        }
      }
      Object.assign(row,{entry:source.entry,fee:source.fee,outcomes});
    } else if (!picked && reason!=='PRIMARY' && !skipped.has(reason)) return;
    rows.push(row);
  }
  const valid=rows.filter(d=>d.valid), extra=valid.filter(d=>extras.has(d.symbol));
  if (valid.length!==run.valid || extra.length!==run.funnel.extras ||
      extra.filter(d=>d.reason==='WATCHLIST'||d.reason==='DISPLAY_FILTER').length!==run.funnel.shortlist) return;
  return rows;
}

export function observationsView(runs, current, limit) {
  const result={};
  if (current?.diagnostics) result.diagnostics=current.diagnostics.map(({entry,fee,outcomes,...d})=>d);
  const replay=[];
  for (let i=runs.length-1;i>=0 && replay.length<limit;i--) {
    const rows=runs[i].diagnostics?.filter(d=>d.outcomes);
    if (rows?.length) replay.push({at:runs[i].at,rows:rows.map(({symbol,side,reason,outcomes})=>
      ({symbol,side,reason,outcomes:{...outcomes}}))});
  }
  if (replay.length) result.replay=replay;
  return result;
}
