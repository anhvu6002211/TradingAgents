import { request } from 'node:https';

// One connection, one request. No redirect, SDK retry or shared socket replay.
export function singleExchange(url,{method,signal,headers,body}) {
  return new Promise((resolve,reject)=>{
    const req = request(url,{method,signal,headers,agent:false,rejectUnauthorized:true},res=>{
      const chunks = [];
      let size = 0;
      res.on('error',reject);
      res.on('data',chunk=>{
        size += chunk.length;
        if (size > 4_194_304) res.destroy(Error('response too large'));
        else chunks.push(chunk);
      });
      res.on('end',()=>{
        if (!res.complete) return reject(Error('incomplete response'));
        const text = () => Buffer.concat(chunks).toString('utf8');
        resolve({status:res.statusCode,text,json:()=>JSON.parse(text())});
      });
    });
    req.on('error',reject);
    req.end(body);
  });
}

function check(ok, reason) { if (!ok) throw Error(`BLOCKED: ${reason}`); }
function n(value) {
  check(Number.isSafeInteger(value) && value >= 0, 'missing or invalid billing value');
  return BigInt(value);
}
// Prices are micro-VND/token. Unknown cache usage is never assumed to be zero.
export function price(usage, rates, bounds) {
  const {input,output,cacheRead,cacheWrite,extraMicroVnd} = usage;
  check(n(input) > 0n && n(input) <= n(bounds.maxInput) && n(output) <= n(bounds.maxOutputIncludingReasoning)
    && n(cacheRead) <= n(bounds.maxCacheRead) && n(cacheWrite) <= n(bounds.maxCacheWrite)
    && n(cacheRead)+n(cacheWrite) <= n(input) && n(extraMicroVnd) <= n(bounds.extraMicroVnd), 'usage outside quote');
  return (n(input)-n(cacheRead)-n(cacheWrite))*n(rates.input) + n(output)*n(rates.output)
    + n(cacheRead)*n(rates.cacheRead) + n(cacheWrite)*n(rates.cacheWrite) + n(extraMicroVnd);
}
