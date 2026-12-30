// V3.2: local observations only. Never return the input, position records or account values.
export function positionState({checked, positions, locked, symbol}, now = Date.now()) {
  if (locked !== false || !Number.isSafeInteger(checked) || checked <= 0 || !Number.isSafeInteger(now) ||
      now < checked || now - checked > 25_000 || !Array.isArray(positions)) return 'UNKNOWN';
  if (symbol !== undefined) {
    const roster = ['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'];
    if (!roster.includes(symbol) || positions.some(p => !roster.includes(p?.symbol)) ||
        new Set(positions.map(p=>p.symbol)).size !== positions.length) return 'UNKNOWN';
    if (positions.some(p=>p.symbol === symbol)) return 'OCCUPIED';
    if (positions.some(p=>p.risk_known!==true || !Number.isFinite(p.risk_to_stop_account_currency) ||
        p.risk_to_stop_account_currency<0 || !(p.stop_loss>0))) return 'UNKNOWN';
    return 'FLAT';
  }
  return positions.length ? 'OCCUPIED' : 'FLAT';
}

export function readExposure(read, symbol) {
  try {
    const value = read(symbol);
    if (value === 'FLAT' || value === 'OCCUPIED') return value;
  } catch { /* Missing evidence is never a positive observation. */ }
  return 'UNKNOWN';
}

// Match scanner_shadow.closures for gold H1: 17:00 New York to 18:00,
// Mon–Thu or Friday to Sunday. Check each end separately across US DST changes.
const ny = new Intl.DateTimeFormat('en-US', { timeZone:'America/New_York', hourCycle:'h23', hour:'2-digit' });
function goldClosure(from, to) {
  const day = from.getUTCDay();
  if (day < 1 || day > 5 || from.getTime() % 3600000 || to.getTime() % 3600000) return false;
  const days = Math.floor(to.getTime() / 86400000) - Math.floor(from.getTime() / 86400000);
  return days === (day === 5 ? 2 : 0) && ny.format(from) === '17' && ny.format(to) === '18';
}

// Diagnostics from the first untruncated snapshot, not another market request. A possible
// Friday/Sunday closure is not proof of trading hours and never repairs a gap.
export function gapSamples(snapshot) {
  const result = {};
  for (const [tf, minutes] of Object.entries({H4:240,H1:60,M15:15})) {
    const frame = snapshot.timeframes?.[tf];
    const idx = Array.isArray(frame?.columns) ? frame.columns.indexOf('time_utc') : -1;
    if (idx < 0 || !Array.isArray(frame.rows) || frame.rows.length < 2 || frame.quality?.valid !== true || frame.quality.stale !== false) continue;
    const period = minutes * 60_000;
    const goldSession = snapshot.symbol === 'XAUUSDc' && (tf === 'H1' || tf === 'M15');
    let session = goldSession;
    let last, count = 0, weekend = !goldSession && /^(EURUSD|GBPUSD|XAUUSD)c$/.test(snapshot.symbol);
    for (const row of frame.rows) {
      const raw = Array.isArray(row) && row[idx];
      const time = typeof raw === 'string' && /(?:Z|\+00:00)$/.test(raw) ? Date.parse(raw) : NaN;
      if (!Number.isFinite(time) || (last !== undefined && last >= time)) { last = undefined; break; }
      if (last !== undefined && time - last !== period) {
        count++;
        const from = new Date(last + period), to = new Date(time);
        session &&= goldClosure(from, to);
        const hours = (time - last - period) / 3_600_000;
        weekend &&= hours >= 40 && hours <= 56 &&
          ((from.getUTCDay() === 5 && from.getUTCHours() >= 18) || (from.getUTCDay() === 6 && from.getUTCHours() < 4)) &&
          ((to.getUTCDay() === 0 && to.getUTCHours() >= 18) || (to.getUTCDay() === 1 && to.getUTCHours() < 4));
      }
      last = time;
    }
    if (count && last !== undefined && last + period === Date.parse(frame.quality.last_closed_close_utc)) {
      result[tf] = {count, close:last+period, hint:session ? 'SESSION_POSSIBLE' : weekend ? 'WEEKEND_POSSIBLE' : 'UNEXPLAINED'};
    }
  }
  return result;
}
