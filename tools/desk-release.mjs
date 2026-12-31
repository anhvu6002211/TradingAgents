// Local, offline-prepared Desk releases. The browser never supplies a path, module or command.
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, renameSync, writeFileSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';

export const releaseRoot=fileURLToPath(new URL('../.forex-desk/updates-v2/',import.meta.url));
export const liveBuild=fileURLToPath(new URL('../.forex-desk/deepseek-live-build/',import.meta.url));
const legacyModules=['desk-runner.js','web.js'];
const modules=['desk-runner.js','web.js','hold-diagnostics.js'];
const legacySmartModules=Object.freeze([...legacyModules,'catalog.js','desk-review.js']);
const legacyEntryModules=Object.freeze([...legacySmartModules,'auto-entry.js']);
export const smartModules=Object.freeze([...modules,'catalog.js','desk-review.js']);
// Separate format so rollback retains both the old and diagnostics-enabled entry formats.
export const entryModules=Object.freeze([...smartModules,'auto-entry.js']);
// V3.4 includes the strict market-context schema in the release hash and loader overlay.
export const contextModules=Object.freeze([...modules,'market-context.js']);
export const contextEntryModules=Object.freeze([...contextModules,'catalog.js','desk-review.js','auto-entry.js']);
const smartBundle = bundle => [smartModules.length,entryModules.length,legacySmartModules.length,legacyEntryModules.length,
  contextModules.length,contextEntryModules.length].includes(bundle.source.length);
const valid=id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id);
function requireValid(value){ if(!value) throw Error('Invalid local Desk release'); }
function read(file,max=2048){
  const stat=lstatSync(file);
  requireValid(stat.isFile() && stat.size>0 && stat.size<=max);
  return readFileSync(file,'utf8');
}
function atomic(file,text){
  const temp=file+'.'+randomUUID();
  writeFileSync(temp,text,{flag:'wx',flush:true});
  renameSync(temp,file);
}
export function bundleFrom(dir,smart=false){
  const hasDiagnostics=existsSync(join(dir,'hold-diagnostics.js'));
  const names=smart==='v34' ? contextEntryModules : smart==='v332' ? (hasDiagnostics ? entryModules : legacyEntryModules) : smart==='legacy-v332' ? legacyEntryModules : smart==='legacy' ? legacySmartModules : smart ? (hasDiagnostics ? smartModules : legacySmartModules) : (hasDiagnostics ? modules : legacyModules);
  const source=names.map(name=>read(join(dir,name),1024*1024));
  const format=smart==='v34'?'desk-v34':smart==='v332'||smart==='legacy-v332'?'desk-v332':smart==='legacy'?'desk-v3':smart?'desk-v3':'desk-v2';
  const id=createHash('sha256').update(JSON.stringify([format,...source])).digest('hex');
  return {id,source};
}
// Only these exact ESM URLs can change. V2 uses the original base catalog/review.
export function loadBundle(bundle){
  const names=bundle.source.length===contextEntryModules.length ? contextEntryModules : bundle.source.length===entryModules.length ? entryModules :
    bundle.source.length===smartModules.length ? smartModules : bundle.source.length===legacyEntryModules.length ? legacyEntryModules :
    bundle.source.length===contextModules.length ? contextModules : bundle.source.length===contextSmartModules.length ? contextSmartModules :
    bundle.source.length===legacySmartModules.length ? legacySmartModules : legacyModules;
  requireValid(bundle.source.length===names.length);
  const sources=new Map(names.map((name,i)=>[pathToFileURL(join(liveBuild,'forex',name)).href,bundle.source[i]]));
  return registerHooks({load(url,context,next){
    if(sources.has(url)) return {format:'module',source:sources.get(url),shortCircuit:true};
    return next(url,context);
  }});
}
export function releaseStore(root=releaseRoot){
  const file=name=>join(root,name);
  function get(id){
    requireValid(valid(id) && lstatSync(root).isDirectory() && lstatSync(file(id)).isDirectory());
    const hasDiagnostics=existsSync(join(root,id,'hold-diagnostics.js'));
    const smart=smartModules.slice(modules.length).some(name=>existsSync(join(root,id,name)));
    const legacySmart=legacySmartModules.slice(legacyModules.length).some(name=>existsSync(join(root,id,name)));
    const hasEntry=existsSync(join(root,id,'auto-entry.js'));
    const bundle=bundleFrom(file(id),hasEntry ? (existsSync(join(file(id),'market-context.js')) ? 'v34' : (hasDiagnostics ? 'v332' : 'legacy-v332')) : (smart ? 'v3' : legacySmart ? 'legacy' : false));
    requireValid(bundle.id===id && read(join(root,id,'tested'))===id);
    return bundle;
  }
  function active(){
    if(!existsSync(file('active.json'))) return {current:null,previous:null};
    const {current,previous}=JSON.parse(read(file('active.json')));
    requireValid(valid(current) && (previous===null || valid(previous)));
    return {current,previous};
  }
  function staged(){return get(read(file('staged'))).id;}
  function select(kind,current){
    const state=active();
    requireValid(state.current===current && ['install','restore'].includes(kind));
    return kind==='restore' ? get(state.previous).id : staged();
  }
  // Only an orderly exit and the corresponding launcher nonce allow a restart.
  const ticket=nonce=>{requireValid(typeof nonce==='string' && /^[0-9a-f]{32}$/.test(nonce));return file('handoff-'+nonce);};
  // Preservation is a separate, one-use install operation, never a restore or offline selection.
  function validateHandoff(current,kind,id,preserved){
    const keep=kind==='preserve';
    requireValid(id!==current && id===select(keep?'install':kind,current));
    const activeBundle=get(current);
    if(keep) {
      requireValid(valid(preserved) && activeBundle.source.length===contextEntryModules.length &&
        get(id).source.length===contextEntryModules.length && !existsSync(offline));
    } else requireValid(preserved===undefined);
  }
  function handoff(nonce,current,kind,id,now=Date.now(),preserved){
    validateHandoff(current,kind,id,preserved);
    writeFileSync(ticket(nonce),JSON.stringify({current,kind,id,at:now,preserved}),{flag:'wx',flush:true});
  }
  // Local offline maintenance only. Never exposed as an HTTP action. Keep the
  // confirmed release until the candidate actually passes the startup checks.
  const offline=file('next-start.json');
  function selectOffline(current,id){
    requireValid(current && current!==id && active().current===current && staged()===id);
    get(current);
    requireValid(smartBundle(get(id)));
    writeFileSync(offline,JSON.stringify({current,id}),{flag:'wx',flush:true});
  }
  function open(nonce,now=Date.now(),consumeOffline=false){
    const {current}=active();
    let target=current, preserved;
    if(nonce){
      const path=ticket(nonce), request=JSON.parse(read(path));
      unlinkSync(path);
      requireValid(current && current===request.current && Number.isSafeInteger(request.at) &&
        now>=request.at && now-request.at<=30000);
      validateHandoff(current,request.kind,request.id,request.preserved);
      preserved=request.preserved;
      target=request.id;
    } else if(consumeOffline && existsSync(offline)){
      const request=JSON.parse(read(offline));
      requireValid(current && current===request.current && current!==request.id && request.id===staged());
      get(current);
      requireValid(smartBundle(get(request.id)));
      // Single attempt. If verification fails, the next manual start uses current.
      unlinkSync(offline);
      target=request.id;
    } else if(!target) target=staged();
    const bundle=get(target);
    return {bundle,preserved,changing:!!current && target!==current,commit(verified){
      requireValid(active().current===current);
      if(preserved!==undefined) {
        requireValid(verified===preserved);
        validateHandoff(current,'preserve',target,preserved);
      }
      if(target!==current){
        get(target);
        atomic(file('active.json'),JSON.stringify({current:target,previous:current}));
      }
    }};
  }
  return {get,active,staged,select,selectOffline,validateHandoff,handoff,open,stage(id){get(id);atomic(file('staged'),id);}};
}

// Only after the runner, manager and journal have drained and the bridge has
// been asked to close. Its shutdown watchdog needs up to 1.5 s. Do not spend
// the launcher's one-use ticket lifetime waiting for idle HTTP handles to die.
export async function finishHandoff(boot, restart, stillSafe) {
  if (!restart) return;
  await new Promise(resolve=>setTimeout(resolve,2000));
  if (!stillSafe() || process.getActiveResourcesInfo().includes('ProcessWrap')) {
    throw Error('Desk restart cancelled: shutdown not confirmed');
  }
  boot.handoff(restart); // synchronous, flushed; a failure must never signal success
  process.exit(75);
}

// Ordinary updates always require a flat account. The separate preserve path
// additionally requires a paused controller and matching managed plans.
export function releaseIdle({flags,checked,locked,analyzing,scanning,now=Date.now()}){
  const age=now-checked;
  if(locked!==false || flags?.autoEntry!==false || flags?.autoPositionManagement!==false ||
      flags?.emergencyStop!==false || !Number.isSafeInteger(checked) || checked<=0 ||
      !(age>=0 && age<=25000)) return 'locked';
  if(analyzing===true) return 'analysis';
  if(scanning===true) return 'scanner';
  return analyzing===false && scanning===false ? true : 'locked';
}

export function updateGate(input){
  return Array.isArray(input.positions) && input.positions.length===0 ? releaseIdle(input) : 'locked';
}

// A request only arms a bounded wait. The main loop is the sole consumer, immediately
// after a new successful position read and before starting more analysis or scanning.
export function releaseQueue({store,current,gate,preserve,now=Date.now}){
  let revision=0,available=null,previous=null,pending=null,message='idle',checkedPlan=null;
  function snapshot(){
    try {const value=preserve?.();return valid(value)?value:null;} catch {return null;}
  }
  const canPreserve=()=>!!checkedPlan && checkedPlan===snapshot();
  const lock=()=>{try{return gate();}catch{return 'locked';}};
  const waiting=reason=>reason==='analysis'||reason==='scanner';
  const clear=reason=>{pending=null;message=reason;revision++;};
  function status(){
    const reason=lock();
    return {revision,canPreserve:!!available && !pending && canPreserve(),current:current.slice(0,12),available:available?.slice(0,12)??null,
      previous:previous?.slice(0,12)??null,queued:pending?.kind??null,message,lock:reason===true?null:reason};
  }
  function action(kind,expected){
    if(expected!==revision) return false;
    if(pending){if(kind!=='cancel') return false;clear('cancelled');return true;}
    if(kind==='check'){
      available=previous=checkedPlan=null;
      try{
        const state=store.active();
        requireValid(state.current===current);
        store.get(current);
        if(state.previous) previous=store.get(state.previous).id;
        const next=store.staged();
        if(next!==current) available=next;
        const plan=available && snapshot();
        if(plan){
          try {store.validateHandoff(current,'preserve',available,plan);checkedPlan=plan;}
          catch {checkedPlan=null;} // Other formats still support ordinary flat installs.
        }
        clear(available?'ready':'current');
      }catch{clear('invalid');}
      return true;
    }
    if(kind==='preserve'){
      if(!available || !canPreserve()) return false;
      pending={kind,id:available,at:now(),preserved:checkedPlan};
      message='queued';revision++;return true;
    }
    const id=kind==='install'?available:kind==='restore'?previous:null;
    const reason=lock();
    if(!id || (reason!==true && !waiting(reason))) return false;
    pending={kind,id,at:now()};message='queued';revision++;return true;
  }
  function cancel(){if(pending) clear('cancelled');}
  function tick(){
    if(!pending) return null;
    const age=now()-pending.at;
    if(!(age>=0 && age<900000)){clear('expired');return null;}
    if(pending.kind==='preserve'){
      const {kind,id,preserved}=pending;
      if(age>=30000){clear('expired');return null;}
      try {store.validateHandoff(current,kind,id,preserved);}
      catch {available=checkedPlan=null;clear('invalid');return null;}
      if(snapshot()!==preserved){cancel();return null;}
      clear('restarting');return {kind,id,preserved};
    }
    const reason=lock();
    if(waiting(reason)) return null;
    if(reason!==true){cancel();return null;}
    const {kind,id}=pending;
    try{
      requireValid(store.select(kind,current)===id);
      store.get(current);
      if(lock()!==true){cancel();return null;}
    }catch{available=previous=null;clear('invalid');return null;}
    clear('restarting');return {kind,id};
  }
  return {status,action,tick,cancel,queued:()=>!!pending};
}
