// Local, offline-prepared Desk releases. The browser never supplies a path, module or command.
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, renameSync, writeFileSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';

export const releaseRoot=fileURLToPath(new URL('../.forex-desk/updates-v2/',import.meta.url));
export const liveBuild=fileURLToPath(new URL('../.forex-desk/deepseek-live-build/',import.meta.url));
const modules=['desk-runner.js','web.js'];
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
export function bundleFrom(dir){
  const source=modules.map(name=>read(join(dir,name),1024*1024));
  const id=createHash('sha256').update(JSON.stringify(['desk-v2',...source])).digest('hex');
  return {id,source};
}
// Override only the two exact ESM URLs, from verified bytes in memory. All relative
// dependencies continue to resolve against the unchanged installed Desk build.
export function loadBundle(bundle){
  const sources=new Map(modules.map((name,i)=>[pathToFileURL(join(liveBuild,'forex',name)).href,bundle.source[i]]));
  return registerHooks({load(url,context,next){
    if(sources.has(url)) return {format:'module',source:sources.get(url),shortCircuit:true};
    return next(url,context);
  }});
}
export function releaseStore(root=releaseRoot){
  const file=name=>join(root,name);
  function get(id){
    requireValid(valid(id) && lstatSync(root).isDirectory() && lstatSync(file(id)).isDirectory());
    const bundle=bundleFrom(file(id));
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
  function handoff(nonce,current,kind,id,now=Date.now()){
    requireValid(id!==current && id===select(kind,current));
    get(current);
    writeFileSync(ticket(nonce),JSON.stringify({current,kind,id,at:now}),{flag:'wx',flush:true});
  }
  function open(nonce,now=Date.now()){
    const {current}=active();
    let target=current;
    if(nonce){
      const path=ticket(nonce), request=JSON.parse(read(path));
      unlinkSync(path);
      requireValid(current && current===request.current && Number.isSafeInteger(request.at) &&
        now>=request.at && now-request.at<=30000 && request.id===select(request.kind,current));
      target=request.id;
    } else if(!target) target=staged();
    const bundle=get(target);
    return {bundle,commit(){
      requireValid(active().current===current);
      if(target!==current){
        get(target);
        atomic(file('active.json'),JSON.stringify({current:target,previous:current}));
      }
    }};
  }
  return {get,active,staged,select,handoff,open,stage(id){get(id);atomic(file('staged'),id);}};
}

// Both update paths use the same exposure gate. Only analysis and scanning may wait.
export function updateGate({flags,checked,positions,locked,analyzing,scanning,now=Date.now()}){
  const age=now-checked;
  if(locked!==false || flags?.autoEntry!==false || flags?.autoPositionManagement!==false ||
      flags?.emergencyStop!==false || !Array.isArray(positions) || positions.length ||
      !Number.isSafeInteger(checked) || checked<=0 || !(age>=0 && age<=25000)) return 'locked';
  if(analyzing===true) return 'analysis';
  if(scanning===true) return 'scanner';
  return analyzing===false && scanning===false ? true : 'locked';
}

// A request only arms a bounded wait. The main loop is the sole consumer, immediately
// after a new successful position read and before starting more analysis or scanning.
export function releaseQueue({store,current,gate,now=Date.now}){
  let revision=0,available=null,previous=null,pending=null,message='idle';
  const lock=()=>{try{return gate();}catch{return 'locked';}};
  const waiting=reason=>reason==='analysis'||reason==='scanner';
  const clear=reason=>{pending=null;message=reason;revision++;};
  function status(){
    const reason=lock();
    return {revision,current:current.slice(0,12),available:available?.slice(0,12)??null,
      previous:previous?.slice(0,12)??null,queued:pending?.kind??null,message,lock:reason===true?null:reason};
  }
  function action(kind,expected){
    if(expected!==revision) return false;
    if(pending){if(kind!=='cancel') return false;clear('cancelled');return true;}
    if(kind==='check'){
      available=previous=null;
      try{
        const state=store.active();
        requireValid(state.current===current);
        store.get(current);
        if(state.previous) previous=store.get(state.previous).id;
        const next=store.staged();
        if(next!==current) available=next;
        clear(available?'ready':'current');
      }catch{clear('invalid');}
      return true;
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
