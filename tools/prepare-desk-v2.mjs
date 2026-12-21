// Trusted local maintenance command only. Never called by the web server.
import {spawnSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bundleFrom, liveBuild, releaseRoot, releaseStore} from './desk-release.mjs';

const cwd=fileURLToPath(new URL('../',import.meta.url));
const env=Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','PATH','PATHEXT','USERPROFILE','LOCALAPPDATA','APPDATA','HOME'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
function run(args){
  const r=spawnSync(process.execPath,args,{cwd,env,timeout:180000,encoding:'utf8',shell:false});
  if(r.error || r.status!==0) throw Error((r.stdout+'\n'+r.stderr).slice(-2500)||'Offline check failed');
  return r.stdout;
}
const jsFiles=dir=>readdirSync(dir,{recursive:true}).filter(name=>name.endsWith('.js')).sort();
const work=mkdtempSync(join(cwd,'.forex-desk','v2-check-'));
try {
  for(const name of ['desk-bootstrap','deepseek-live-main','desk-release']) run(['--check',`tools/${name}.mjs`]);
  run(['node_modules/typescript/bin/tsc','-p','tsconfig.build.json','--outDir',work,'--noEmitOnError']);
  const files=jsFiles(work);
  if(JSON.stringify(files)!==JSON.stringify(jsFiles(liveBuild))) throw Error('Installed runtime differs. Full offline review required.');
  for(const file of files){
    if(['forex/web.js','forex/desk-runner.js'].includes(file.replaceAll('\\','/'))) continue;
    if(!readFileSync(join(work,file)).equals(readFileSync(join(liveBuild,file)))) throw Error('Outside V2 scope: '+file);
  }
  const bundle=bundleFrom(join(work,'forex'));
  // Use exactly the live import URLs with the candidate bytes, including indirect imports.
  const suite=`import {registerHooks} from 'node:module';
    import {bundleFrom,loadBundle} from './tools/desk-release.mjs';
    const bundle=bundleFrom(${JSON.stringify(relative(cwd,join(work,'forex')))});
    if(bundle.id!=='${bundle.id}') throw Error('Changed build');
    loadBundle(bundle);
    registerHooks({resolve(s,c,next){return next(s.replace(/^\\.\\.\\/(?:dist|\\.forex-desk\\/(?:recovery-offline-build|eth-check-build))\\/forex\\//,'../.forex-desk/deepseek-live-build/forex/'),c)}});
    for (const name of ['forex-data-recovery','forex-context','forex-signal-guards','forex-parallel','deepseek-profile','desk-scanner','desk-updates','desk-release']) await import('./tools/'+name+'.test.mjs');`;
  const report=run(['--input-type=module','-e',suite]);
  console.log(report.split('\n').slice(-9).join('\n'));
  if(!/pass [1-9]\d*/.test(report) || !/fail 0\b/.test(report) || !/skipped 0\b/.test(report)) throw Error('Incomplete test report');
  mkdirSync(releaseRoot,{recursive:true});
  if(!lstatSync(releaseRoot).isDirectory()) throw Error('Invalid release directory');
  const dest=join(releaseRoot,bundle.id);
  if(!existsSync(dest)){
    const tmp=join(work,'package');mkdirSync(tmp);
    for(const [i,name] of ['desk-runner.js','web.js'].entries()) writeFileSync(join(tmp,name),bundle.source[i],{flag:'wx'});
    writeFileSync(join(tmp,'tested'),bundle.id,{flag:'wx'});
    renameSync(tmp,dest);
  }
  releaseStore().stage(bundle.id);
  console.log('V2 staged:',bundle.id.slice(0,12),'(no live process changed)');
} finally {rmSync(work,{recursive:true,force:true});}
