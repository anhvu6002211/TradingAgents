// Trusted local maintenance command only. Never called by the web server.
import {spawnSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bundleFrom, liveBuild, releaseRoot, releaseStore, smartModules, entryModules} from './desk-release.mjs';
import {packScratch} from './desk-v33-package.mjs';
// Verification uses the five-module format, never publishes a release.
const verifyOnly=['--verify-v34','--verify-v35'].includes(process.argv[2]);
const v332=verifyOnly || process.argv[2]==='--smart-v332';
const v33=v332 || process.argv[2]==='--smart-v33';
const smart=v33 || process.argv[2]==='--smart-v3';
if(process.argv.length!==(smart?3:2)) throw Error('Unsupported release mode');
const names=v332 ? entryModules : smart ? smartModules : ['desk-runner.js','web.js'];
const format=v332?'v332':smart;

const cwd=fileURLToPath(new URL('../',import.meta.url));
const env=Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','PATH','PATHEXT','USERPROFILE','LOCALAPPDATA','APPDATA','HOME'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
function run(args){
  const r=spawnSync(process.execPath,args,{cwd,env,timeout:180000,encoding:'utf8',shell:false});
  if(r.error || r.status!==0) throw Error((r.stdout+'\n'+r.stderr).slice(-2500)||'Offline check failed');
  return r.stdout;
}
const jsFiles=dir=>readdirSync(dir,{recursive:true}).filter(name=>name.endsWith('.js')).sort();
const work=mkdtempSync(join(cwd,'.forex-desk',v33?'verify-':'v2-check-'));
function checkV33(names){
  const testFiles=names.map(name=>`tools/${name}.test.mjs`);
  const report=run(['--import','./tools/desk-offline-imports.mjs','--test','--test-reporter=spec',...testFiles]);
  if(!/pass [1-9]\d*/.test(report) || !/fail 0\b/.test(report) || !/skipped 0\b/.test(report) || !/cancelled 0\b/.test(report)) throw Error('Incomplete offline suite');
  return report;
}
const store=releaseStore();
function ensureIdle(){
  if(readdirSync(releaseRoot).some(name=>name==='next-start.json'||name.startsWith('handoff-'))) throw Error('Update in progress');
  const current=store.get(store.active().current).id;
  if(current!==store.staged()) throw Error('Another package is already staged');
  return current;
}
try {
  const current=v33?ensureIdle():null;
  for(const name of ['desk-bootstrap','deepseek-live-main','desk-release']) run(['--check',`tools/${name}.mjs`]);
  run(['node_modules/typescript/bin/tsc','-p','tsconfig.build.json','--outDir',work,'--noEmitOnError']);
  if(v33){
    env.DESK_OFFLINE_BUILD=work;
    run(['--check','tools/deepseek-live.mjs']);
    const units=checkV33(['forex-opportunity-unit']);
    console.log('M15 unit:',units.match(/pass \d+/)?.[0]);
    packScratch(work,liveBuild);
    run(['--check',join(work,'forex','desk-runner.js')]);
  }
  const files=jsFiles(work).filter(file=>!['forex/opportunity.js','forex/hold-diagnostics.js'].includes(file.replaceAll('\\','/')));
  const runtimeFiles=jsFiles(liveBuild).filter(file=>!['forex/opportunity.js','forex/hold-diagnostics.js'].includes(file.replaceAll('\\','/')));
  if(JSON.stringify(files)!==JSON.stringify(runtimeFiles)) throw Error('Installed runtime differs. Full offline review required.');
  for(const file of files){
    if(names.some(name=>'forex/'+name===file.replaceAll('\\','/')) || file.replaceAll('\\','/')==='forex/hold-diagnostics.js' || (v33 && ['forex/desk-main.js','forex/auto-entry.js','forex/balanced-policy.js','forex/catalog.js','forex/desk-review.js','forex/entry-contract.js','forex/desk-runner.js'].includes(file.replaceAll('\\','/')))) continue;
    if(!readFileSync(join(work,file)).equals(readFileSync(join(liveBuild,file)))) throw Error('Outside V2 scope: '+file);
  }
  const bundle=bundleFrom(join(work,'forex'),format);
  // Use exactly the live import URLs with the candidate bytes, including indirect imports.
  const suite=`import {registerHooks} from 'node:module';
    import {bundleFrom,loadBundle} from './tools/desk-release.mjs';
    const bundle=bundleFrom(${JSON.stringify(relative(cwd,join(work,'forex')))},${smart});
    if(bundle.id!=='${bundle.id}') throw Error('Changed build');
    loadBundle(bundle);
    registerHooks({resolve(s,c,next){return next(s.replace(/^\\.\\.\\/(?:dist|\\.forex-desk\\/(?:recovery-offline-build|eth-check-build))\\/forex\\//,'../.forex-desk/deepseek-live-build/forex/'),c)}});
    for (const name of ['forex-data-recovery','forex-context','forex-signal-guards','forex-parallel','deepseek-profile','desk-scanner','desk-updates','desk-release']) await import('./tools/'+name+'.test.mjs');`;
  // V3.3 tests use only scratch imports, with base dependencies and no standalone opportunity.js.
  const report=v33 ? checkV33(['forex-data-recovery','forex-context','forex-signal-guards','forex-parallel',
    'deepseek-profile','desk-scanner','desk-updates','desk-release','forex-opportunity','forex-diagnostics',
    'forex-contract','desk-hold','deepseek-auto-entry','deepseek-limits','deepseek-management','forex-web-health'])
    : run(['--input-type=module','-e',suite]);
  if(v33 && (bundleFrom(join(work,'forex'),format).id!==bundle.id || ensureIdle()!==current)) throw Error('Release changed during test');
  console.log(report.split('\n').slice(-9).join('\n'));
  if(!/pass [1-9]\d*/.test(report) || !/fail 0\b/.test(report) || !/skipped 0\b/.test(report)) throw Error('Incomplete test report');
  if(verifyOnly){
    const previous=store.get(current);
    if(previous.source.length!==entryModules.length || previous.source[4]!==bundle.source[4])
      throw Error('Entry execution differs from installed five-module release');
    console.log('V3.5 offline only:',bundle.id,'(not staged or installed)');
  } else {
    mkdirSync(releaseRoot,{recursive:true});
    if(!lstatSync(releaseRoot).isDirectory()) throw Error('Invalid release directory');
    const dest=join(releaseRoot,bundle.id);
    if(!existsSync(dest)){
      const tmp=join(work,'package');mkdirSync(tmp);
      for(const [i,name] of names.entries()) writeFileSync(join(tmp,name),bundle.source[i],{flag:'wx'});
      writeFileSync(join(tmp,'tested'),bundle.id,{flag:'wx'});
      renameSync(tmp,dest);
    }
    store.stage(bundle.id);
    console.log(smart?'Smart V3 staged:':'V2 staged:',bundle.id.slice(0,12),'(no live process changed)');
  }
} finally {rmSync(work,{recursive:true,force:true});}
