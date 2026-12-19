import { setTimeout as delay } from 'node:timers/promises';

// One serial monitor, one opportunity to spend. Neither a new bar nor UTC midnight
// rearms analysis. The SQLite exclusive create remains authoritative across processes.
export async function watchDesk({signal, observe, analyze, notify, paused, wait = delay}) {
  let available = typeof analyze === 'function';
  while (!signal.aborted) {
    if (!paused()) {
      let quote;
      try { quote = await observe(signal); }
      catch (err) {
        if (signal.aborted) break;
        notify('MT5','HOLD',undefined,{decision:'HOLD',reason:err.message});
      }
      if (signal.aborted) break;
      if (quote && !paused()) {
        notify('MT5','OK',undefined,quote);
        if (available) {
          available = false;
          try { await analyze(); }
          catch (err) {
            notify('desk','BLOCKED',undefined,{decision:'HOLD',reason:err.message});
          }
          notify('API','OFF',undefined,{reason:'ONE_CYCLE_CLOSED'});
        }
      }
    }
    try { await wait(30000,undefined,{signal}); }
    catch (err) { if (!signal.aborted) throw err; }
  }
}
