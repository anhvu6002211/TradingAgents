// Local presentation only. Never pass account metrics to model prompts, logs or order paths.
function milestones(plan, rows) {
  const row=rows?.[0];
  if (!plan || rows.length!==1 || row.magic!==26051 || row.ticket!==plan.ticket ||
      row.identifier!==plan.identifier || row.symbol!==plan.symbol || row.direction!==plan.side.toUpperCase() ||
      row.open_price!==plan.open_price || row.volume!==plan.volume || row.stop_loss!==plan.sl || row.take_profit!==plan.tp ||
      !(row.current_price>0 && Number.isFinite(row.current_price))) return null;
  const sign=plan.side==='buy'?1:-1;
  const unit=sign*(plan.open_price-plan.initial_sl);
  if (!(unit>0)) return null;
  return {symbol:plan.symbol, r:sign*(row.current_price-plan.open_price)/unit,
    one:plan.open_price+sign*unit, two:plan.open_price+sign*2*unit};
}

export function capitalDisplay(now=Date.now) {
  let peak=0, snapshot=null, next=0, loading=false;
  return {
    // At most one history read per minute. A missing summary must never disable trading or trigger a retry loop.
    async refresh(client) {
      if (loading || now()<next) return;
      loading=true;
      next=now()+60000;
      try {
        const s=await client.callTool('mt5_get_account_snapshot',{capital_only:true});
        if (!Number.isFinite(s?.equity) || !Number.isSafeInteger(s.at) || Math.abs(now()-s.at)>25000) {
          snapshot=null;return;
        }
        peak=Math.max(peak,s.equity);
        snapshot={at:s.at,equity:s.equity,dayPct:s.dayPct,weekPct:s.weekPct,losses:s.losses,lastLossMs:s.lastLossMs,
          drawdownPct:peak>0?100*(peak-s.equity)/peak:null};
      } catch { snapshot=null; }
      finally { loading=false; }
    },
    view(checked,positions,journal) {
      const at=now();
      if (!checked || checked>at || at-checked>25000) return null;
      const s=snapshot && at-snapshot.at>=-2000 && at-snapshot.at<85000 &&
        Math.floor(at/86400000)===Math.floor(snapshot.at/86400000) ? snapshot : null;
      let milestone=null;
      try { if (positions.length===1) milestone=milestones(journal.read(positions[0].symbol),positions); } catch { /* unidentified plan */ }
      const known=positions.every(p=>p.risk_known===true && Number.isFinite(p.risk_to_stop_account_currency) && p.risk_to_stop_account_currency>=0);
      return {dayPct:s?.dayPct??null, weekPct:s?.weekPct??null, losses:s?.losses??null,
        lastLossMs:s?.lastLossMs??null,drawdownPct:s?.drawdownPct??null,asOf:s?.at??null,
        riskPct:s?.equity>0 && known?100*positions.reduce((v,p)=>v+p.risk_to_stop_account_currency,0)/s.equity:null,
        riskBySymbol:s?.equity>0 && known && new Set(positions.map(p=>p.symbol)).size===positions.length
          ? Object.fromEntries(positions.map(p=>[p.symbol,100*p.risk_to_stop_account_currency/s.equity])):null,
        milestone};
    },
  };
}
