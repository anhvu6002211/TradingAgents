// Local private worker only. Never expose a ticket, raw request or transport to a model.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {existsSync, readFileSync, writeFileSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {tradingSymbols} from './deepseek-profile.mjs';
import {pinWorker,roster} from './desk-scanner.mjs';

const id=z.int().positive(), price=z.number().positive();
const planSchema=z.strictObject({cycle:z.uuid(),symbol:z.enum(process.env.DESK_SCANNER_TOP1==='1' && process.env.MT5_ALLOWED_SYMBOLS===roster ? roster.split(',') : tradingSymbols),
  side:z.enum(['buy','sell']),entry:price,stop:price,target:price.nullable(),volume:price,created_at_s:id});
const recordSchema=z.strictObject({plan:planSchema,ticket:id,targets:z.array(price)})
  .refine(r=>(r.targets[0] ?? null)===r.plan.target);
const receipt=z.strictObject({order:id,state:z.enum(['PENDING','FILLED','EXPIRED','CANCELED']),
  fill:z.strictObject({ticket:id,identifier:id,price,deal:id}).optional()})
  .refine(r=>(r.state==='FILLED')===!!r.fill);

export function limitPort({file,lock,journal,report,launch=spawn,now=Date.now}) {
  const read=()=>existsSync(file)?recordSchema.parse(JSON.parse(readFileSync(file,'utf8'))):null;
  let current=read(), pending, busy=false;
  // Read-only display history, keyed by cycle, never a source of order authorization.
  const receipts=new Map();
  function update() {
    if (!current) { pending=undefined; return; }
    const p=current.plan;
    pending=Object.freeze({mode:'LIVE',cycle:p.cycle,symbol:p.symbol,side:p.side,price:p.entry,
      stopLoss:p.stop,takeProfit:p.target,expires:(p.created_at_s+3600)*1000});
  }
  update();
  function unchanged() {
    return JSON.stringify(current)===JSON.stringify(read());
  }
  function apply(record,result) {
    if (!unchanged() || (record.ticket && record.ticket!==result.order)) throw Error('LIMIT identity changed');
    const p=record.plan;
    if (result.state==='PENDING') {
      if (!current) {
        const saved=recordSchema.parse({...record,ticket:result.order});
        writeFileSync(file,JSON.stringify(saved),{flag:'wx',flush:true,mode:0o600});
        current=saved; update();
      }
      return;
    }
    if (result.state==='FILLED') {
      journal.confirm({symbol:p.symbol,side:p.side,entry_price:p.entry,stop_loss:p.stop,take_profit:p.target,volume:p.volume},
        result.fill,{targets:record.targets,trigger:{kind:'IMMEDIATE'}});
    }
    if (current) { unlinkSync(file); current=null; update(); }
  }
  async function run(op,record,deadline,authorized) {
    const inspect=op==='status';
    if (busy || existsSync(lock) || !unchanged() || !authorized()) return 'REFUSED';
    busy=true;
    let child, timer, committed=false;
    try {
      const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
        /^(SystemRoot|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|MT5_(LOGIN|SERVER|TERMINAL_PATH|READONLY_ACCOUNT|ALLOWED_SYMBOLS|COSTS_CURRENCY|ESTIMATED_COSTS_PER_LOT_[A-Z]+|PER_TRADE_RISK_PCT|MAX_TOTAL_RISK_PCT))$/i.test(k)));
      if (process.env.MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC==='250') env.MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC='250';
      pinWorker(env,record.plan.symbol);
      child=launch(process.env.MT5_PYTHON,['-u',join('mt5-bridge','live_entry.py'),'--limit-'+op],{
        windowsHide:true,stdio:['pipe','pipe','ignore'],env:{...env,DESK_LIMIT_WORKER:'1',MT5_TRADING_ENABLED:inspect?'0':'1'}});
      const lines=createInterface({input:child.stdout});
      const replies=lines[Symbol.asyncIterator]();
      child.on('error',()=>lines.close()); child.stdin.on('error',()=>lines.close());
      timer=setTimeout(()=>{lines.close();child.kill();},20000);
      child.stdin.write(JSON.stringify({...record.plan,ticket:record.ticket,expires_ms:deadline})+'\n');
      for await (const line of replies) {
        if (line==='READY' && !inspect && !committed) {
          if (now()>=deadline || !authorized() || !unchanged()) return 'REFUSED';
          writeFileSync(lock,JSON.stringify({cycle:record.plan.cycle,symbol:record.plan.symbol}),{flag:'wx',flush:true,mode:0o600});
          committed=true;
          child.stdin.end(`COMMIT ${record.plan.cycle}\n`);
        } else if (/^REFUSED [a-z_]+$/.test(line) && !inspect) {
          if (committed) unlinkSync(lock);
          report(line);
          return 'REFUSED';
        } else if ((inspect || committed) && line.startsWith('LIMIT ')) {
          const result=receipt.parse(JSON.parse(line.slice(6)));
          if (op==='cancel' && result.state==='PENDING') throw Error('Cancellation not confirmed');
          apply(record,result);
          if (committed) unlinkSync(lock);
          receipts.set(record.plan.cycle,result.state);
          if (receipts.size>200) receipts.delete(receipts.keys().next().value);
          if (!inspect || result.state!=='PENDING') report(`${record.plan.symbol} LIMIT ${result.state}`);
          return result.state;
        } else break;
      }
      if (committed || inspect) throw Error('Verify MT5 LIMIT before continuing');
      return 'REFUSED';
    } finally {
      clearTimeout(timer);
      if (child && !child.stdin.writableEnded) child.stdin.end();
      busy=false;
    }
  }
  return {
    pending:()=>pending,
    receiptFor:cycle=>receipts.get(cycle),
    async place(order,authorized,plan) {
      if (current || plan?.trigger?.kind!=='IMMEDIATE' || !z.array(price).safeParse(plan.targets).success ||
          (plan.targets[0] ?? null)!==order.take_profit) return 'REFUSED';
      const record={plan:planSchema.parse({cycle:order.cycle,symbol:order.symbol,side:order.side,entry:order.entry_price,
        stop:order.stop_loss,target:order.take_profit,volume:order.volume,created_at_s:Math.floor(now()/1000)}),
        targets:z.array(price).parse(plan.targets)};
      const state=await run('place',record,order.expires_ms,authorized);
      return state==='PENDING'||state==='FILLED'?'CONFIRMED':'REFUSED';
    },
    async cancel(cycle,authorized) {
      if (!current || cycle!==pending.cycle) return false;
      return await run('cancel',current,Math.min(now()+25000,pending.expires),authorized)==='CANCELED';
    },
    async inspect() {
      if (!current) return;
      if (await run('status',current,0,()=>true)==='REFUSED') throw Error('Cannot reconcile LIMIT');
    },
  };
}
