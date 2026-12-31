// Local presentation + observation only. No shell, dynamic imports, web-supplied paths or writes.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { Script } from 'node:vm';

export const scannerFloor = Object.freeze({minScore:60, minRewardRisk:1.2});
const defaults = Object.freeze({...scannerFloor, maxCandidates:3, historyLimit:10});
function settings(value) {
  if (!value || Object.keys(value).sort().join() !== Object.keys(defaults).sort().join()) throw Error('settings');
  const {minScore, minRewardRisk, maxCandidates, historyLimit} = value;
  if (!Number.isInteger(minScore) || minScore < scannerFloor.minScore || minScore > 100 ||
      !Number.isFinite(minRewardRisk) || minRewardRisk < scannerFloor.minRewardRisk || minRewardRisk > 100 ||
      !Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 3 ||
      !Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > 30) throw Error('range');
  return Object.freeze({minScore,minRewardRisk,maxCandidates,historyLimit});
}
function local(url, limit) {
  const stat=lstatSync(url);
  if (!stat.isFile() || stat.size > limit) throw Error('file');
  return readFileSync(url,'utf8');
}
const readSettings = () => JSON.parse(local(new URL('./desk-scanner-settings.json',import.meta.url),4096));
export function readDeskPage() {
  // Read only the trusted local PAGE literal. Never execute TypeScript or import server handlers.
  const source=local(new URL('../src/forex/web.ts',import.meta.url),512000);
  const literal=source.match(/^const PAGE = `([^`]*)`;/m)?.[1];
  if (!literal || literal.includes('${') || literal.replaceAll('\\\\','').includes('\\')) throw Error('literal');
  return literal.replaceAll('\\\\','\\').replaceAll('\r\n','\n');
}
// Only CSS and static help text are hot-swappable. Keep controls, handlers and scripts byte-identical.
function layout(page) {
  const split=page.indexOf('<script>');
  if (split<0) throw Error('script');
  return page.slice(0,split).replace(/<style>([^<]*)<\/style>/, (_,css)=>{
    if (/@import|url\s*\(|\\/i.test(css)) throw Error('external style');
    return '<style></style>';
  }).replace(/<p class="muted">[^<]*<\/p>/g,'<p class="muted"></p>')
    .replace(/<title>[^<]*<\/title>/,'<title></title>') + page.slice(split);
}
function bundle(page, config) {
  const rules=settings(config);
  if (!page.startsWith('<!doctype html>') || !page.endsWith('</html>') || !page.includes('id="desk-updates"') ||
      !page.includes('id="estop"') || !page.includes('/api/updates') || !page.includes('/api/emergency-stop') ||
      (page.match(/<script\b/gi) || []).length !== 1) throw Error('page');
  const code=page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!code) throw Error('script');
  new Script(code); // Syntax check only. Never run browser code here.
  const id=createHash('sha256').update(JSON.stringify([page,rules])).digest('hex');
  return {page,rules,id};
}

// A revision binds each action to the exact candidate seen in this Desk session.
export function deskUpdates({page, gate, readPage=readDeskPage, readRules=readSettings, now=Date.now}) {
  let active, candidate=null, previous=null, until=0, revision=0, message='idle';
  try { active=bundle(page,readRules()); }
  catch { active=bundle(page,defaults); message='invalid'; }
  const read=()=>{
    const nextPage=readPage();
    if (layout(nextPage)!==layout(page)) throw Error('restart required');
    return bundle(nextPage,readRules());
  };
  function lock() {
    try { const reason=gate(); return reason===true ? null : (typeof reason==='string' && reason ? reason : 'locked'); }
    catch { return 'locked'; }
  }
  function status() {
    return {revision,current:active.id.slice(0,12),available:candidate?.id.slice(0,12) ?? null,
      previous:previous?.id.slice(0,12) ?? null,queued:!!until,message,lock:lock(),
      pageChanged:!!candidate && candidate.page!==active.page, rules:active.rules,
      nextRules:candidate?.rules ?? null};
  }
  function clear(reason) { candidate=null; until=0; message=reason; revision++; }
  function commit(restore=false) {
    const next=restore ? previous : candidate;
    if (!next || lock()) return false;
    if (!restore) {
      try { if (read().id!==next.id) { clear('changed'); return false; } }
      catch { clear('invalid'); return false; }
    }
    if (lock()) return false;
    const changed=next.page!==active.page;
    previous=restore ? null : active;
    active=next;
    clear(changed ? 'reload' : restore ? 'restored' : 'applied');
    return true;
  }
  function tick() {
    if (!until) return;
    const remaining=until-now();
    if (!(remaining>0 && remaining<=900000)) { clear('expired'); return; }
    const reason=lock();
    if (!reason) commit();
    else if (!['analysis','scanner'].includes(reason)) clear('cancelled');
  }
  function action(kind, expected) {
    if (expected!==revision) return false;
    if (until) {
      if (kind!=='cancel') return false;
      clear('cancelled'); return true;
    }
    if (kind==='check') {
      try {
        const next=read();
        clear(next.id===active.id ? 'current' : 'ready');
        if (next.id!==active.id) candidate=next;
      } catch { clear('invalid'); }
      return true;
    }
    if (kind==='restore') return commit(true);
    if (!candidate) return false;
    if (kind==='apply') return commit();
    if (kind!=='queue') return false;
    const reason=lock();
    if (!reason) return commit();
    if (!['analysis','scanner'].includes(reason)) return false;
    until=now()+900000; revision++; message='queued'; return true;
  }
  return {status,action,tick,page:()=>active.page,rules:()=>active.rules};
}
