// From repo root: node tools/desk-offline-check.mjs (Node 24). No install or activation.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleFrom } from './desk-release.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const dir = join(cwd, '.forex-desk');
mkdirSync(dir, {recursive:true});
const build = mkdtempSync(join(dir, 'verify-'));
function run(args, env = process.env) {
  const child = spawnSync(process.execPath, args, {cwd, env, stdio:'inherit'});
  if (child.error) throw child.error;
  if (child.status !== 0) process.exit(child.status ?? 1);
}
console.log('Isolated build:', build);
run(['node_modules/typescript/bin/tsc','-p','tsconfig.build.json','--noEmitOnError','--outDir',build]);
const tests = [
  'forex-safety','forex-signal-guards','forex-signal-quality','forex-contract','forex-desk-review',
  'desk-hold','desk-limit-replay','forex-opportunity-unit','forex-opportunity','forex-m15-trigger-snapshot','forex-conditional-force','forex-final-quote-clock','forex-final-sizing-clock','forex-presend-recheck','deepseek-final-decision','desk-full-model',
  'forex-data-recovery','deepseek-management','deepseek-profile','forex-backtest','forex-learning',
  'forex-strategy','desk-scanner','desk-top1','desk-portfolio','desk-coins','forex-diagnostics','forex-web-health','desk-scanner-demo','desk-release','desk-updates',
].map(name => `tools/${name}.test.mjs`);
run(['--import','./tools/desk-offline-imports.mjs','--test','--test-reporter=spec',...tests],
  {...process.env, DESK_OFFLINE_BUILD:build});
const bundle = bundleFrom(join(build,'forex'));
writeFileSync(join(build,'offline-passed'),bundle.id,{flag:'wx'});
console.log('Checked runner/web bundle (not installed):', bundle.id);
