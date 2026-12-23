// Offline only. Preserve the four-module Smart V3 format understood by a running V3.2 Desk.
// Link the two private dependencies of the runner, NOT the shared execution/risk modules.
import {readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';

function replaceOnce(source, from, to) {
  if(source.split(from).length!==2) throw Error('Unexpected V3.3 module boundary: '+from);
  return source.replace(from,()=>to);
}
function privateModule(source, bindings) {
  const code=source.replace(/^\/\/# sourceMappingURL=.*$/gm,'').replace(/^export (?=(?:const|class|function) )/gm,'');
  if(/^\s*(?:import|export)\b/m.test(code)) throw Error('Unexpected dependency in private module');
  return `const { ${bindings} } = (() => {\n${code}\nreturn { ${bindings} };\n})();`;
}
export function linkRunner({runner,policy,opportunity,contract,baseContract}) {
  // Reuse the base JSON scanner exactly. The only permitted contract delta is its export.
  const plain=replaceOnce(contract,'export function uniqueJson(text) {','function uniqueJson(text) {');
  if(plain!==baseContract) throw Error('Unexpected change to entry contract');
  const scanner=plain.match(/^function uniqueJson\(text\) \{\r?\n[\s\S]*?^\}(?=\r?\nconst riskVerdict = )/m)?.[0];
  if(!scanner) throw Error('Unrecognized JSON scanner');
  const bindings='closeSlot, instructions, observe, priorEvidence, rangeBreak, reconcile, watching';
  const watch=replaceOnce(replaceOnce(opportunity,'import { z } from "zod";',''),
    'import { uniqueJson } from "./entry-contract.js";',scanner);
  const linked=replaceOnce(runner,`import { ${bindings} } from "./opportunity.js";`,
    'import { z } from "zod";\n'+privateModule(watch,bindings));
  return replaceOnce(linked,'import { BalancedAnalysisGate } from "./balanced-policy.js";',
    privateModule(policy,'BalancedAnalysisGate')).replace(/^\/\/# sourceMappingURL=.*$/gm,'');
}

// Transform only a new compiler scratch directory. The regular release checks then
// compare every non-bundled byte against the base and test this exact file layout.
export function packScratch(work,base) {
  const path=(dir,name)=>join(dir,'forex',name+'.js');
  const read=(name,dir=work)=>readFileSync(path(dir,name),'utf8');
  const result=linkRunner({runner:read('desk-runner'),policy:read('balanced-policy'),
    opportunity:read('opportunity'),contract:read('entry-contract'),baseContract:read('entry-contract',base)});
  writeFileSync(path(work,'desk-runner'),result);
  for(const name of ['balanced-policy','entry-contract'])writeFileSync(path(work,name),read(name,base));
  writeFileSync(path(work,'hold-diagnostics'),read('hold-diagnostics'));
  unlinkSync(path(work,'opportunity'));
}
