import {execFile} from 'node:child_process';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {readerEnv} from './desk-scanner.mjs';

async function read(signal) {
  const {stdout}=await promisify(execFile)(process.env.MT5_PYTHON,
    ['-IB',resolve('mt5-bridge/desk_coins.py'),'--catalog-readonly'],
    {env:readerEnv(process.env),windowsHide:true,timeout:15000,maxBuffer:65536,signal});
  return JSON.parse(stdout);
}

// A display-only string; discovery never feeds the candidate or order list.
export function coinCatalog(fetchNames=read,now=Date.now) {
  let busy, next=0, stopped=false, text='Coin MT5: đang chờ đọc danh sách';
  async function poll() {
    if (stopped || busy || now()<next) return;
    busy=new AbortController();
    try {
      const names=await fetchNames(busy.signal);
      if(!Array.isArray(names) || !names.every(n=>typeof n==='string' && /^[A-Za-z0-9._#-]{3,32}$/.test(n))) throw Error('catalog');
      const other=names.filter(s=>!['BTCUSDc','ETHUSDc'].includes(s));
      text=['Coin MT5: '+names.length, names.includes('BTCUSDc')?'BTCUSDc (mã chính)':'',
        names.includes('ETHUSDc')?'ETHUSDc (chưa có ngưỡng spread hợp lệ)':'',
        other.length?'Chỉ hiển thị, chưa xét Top 1: '+other.join(', '):''].filter(Boolean).join(' · ');
      next=now()+3600000;
    } catch {text='Chưa đọc được danh sách coin MT5';next=now()+300000;}
    finally {busy=undefined;}
  }
  return {poll,status:()=>text,stop(){stopped=true;busy?.abort();}};
}
