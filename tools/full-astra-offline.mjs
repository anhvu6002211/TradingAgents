// Standalone synthetic replay. No desk-main, live engine, credentials, bridge, order queue or gateway.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AiBudgetGuard } from '../.forex-desk/full-astra-offline-build/forex/ai-budget.js';
import { FOREX_AGENT_NAMES } from '../.forex-desk/full-astra-offline-build/forex/catalog.js';
import { ForexDeskRunner } from '../.forex-desk/full-astra-offline-build/forex/desk-runner.js';
import { deskModelResolver } from '../.forex-desk/full-astra-offline-build/forex/model-context.js';
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from './forex-context-fixture.mjs';

const astra = 'jpt/gpt-6.3-astra';
const roles = ['main', ...FOREX_AGENT_NAMES];
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = resolve(root, '.forex-desk/profiles/full-astra-test');
const file = name => join(dir, name);
const json = name => JSON.parse(readFileSync(file(name), 'utf8'));
const smoke = process.argv[2] === '--smoke';
assert.ok(process.permission && !process.permission.has('child') && !process.permission.has('worker'));
assert.equal(process.env.MT5_TRADING_ENABLED, '0');
assert.equal(process.permission.has('fs.write', resolve(root, '.forex-desk/model-config.json')), false);
assert.equal(realpathSync(dir), join(realpathSync(root), '.forex-desk', 'profiles', 'full-astra-test'));
for (const name of ['model-config.json','offline-only.json','auto-state.json','ai-budget.json','ai-budget.json.tmp','events.jsonl','signals.jsonl']) {
  if (!existsSync(file(name))) continue;
  const st = lstatSync(file(name));
  assert.ok(st.isFile() && st.nlink === 1 && !st.isSymbolicLink(), 'Unsafe profile file');
}
const policy = json('offline-only.json');
assert.deepEqual(policy, { mode:'mock', tradingEnabled:false, webPort:8792, maxRunsPerDay:3, maxTokensPerDay:3000 });
const auto = json('auto-state.json');
assert.deepEqual(auto, {autoEntry:false, autoPositionManagement:false, emergencyStop:true});
const overrides = json('model-config.json');
if (Object.keys(overrides).length !== 1 || roles.length !== 9 || Object.keys(overrides.models).length !== 9 ||
    roles.some(name => overrides.models[name] !== astra)) throw Error('Expected only the nine Full Astra routes');
// Metadata is deliberately unavailable, including in the presence of real credentials on the host.
globalThis.fetch = async () => { throw Error('External requests disabled'); };
const offline = deskModelResolver({fetch: async () => Response.json({data:[]})});
const resolved = await offline({provider:'openai-compatible', model:astra, baseURL:'https://offline.invalid',
  thinking:'none', sampling:{thinking:{},plain:{}}}, overrides);
for (const name of FOREX_AGENT_NAMES) {
  const agent = resolved.routing.catalog.agents.find(a => a.name === name);
  assert.equal(agent.model, astra);
  assert.equal(resolved.routing.agentModels.get(agent.model).model, astra);
  assert.equal(resolved.agentContexts.get(agent.model).contextWindow, resolved.main.contextWindow);
}
const limits = {maxRunsPerDay:policy.maxRunsPerDay, maxTokensPerDay:policy.maxTokensPerDay};
const symbol = 'SIM';
const at = Date.now();
const proposal = ready(symbol);
let sizings = 0;
const mock = {
  async callTool(name, args) {
    switch (name) {
      case 'mt5_poll_state': return {symbols:{SIM:{ok:true,h1_valid:true,h1_stale:false,tick_fresh:true,
        tick_time_utc:new Date(at).toISOString(), last_closed_h1_open_utc:new Date(at-at%3600000-3600000).toISOString(),
        bid:10,ask:10.01,spread_points:1,problems:[],fee_check:{status:'OK',unit_confirmed:true}}}};
      case 'mt5_get_market_context': return contextFixture(symbol, at);
      case 'mt5_get_market_snapshot': return snapshotFixture(symbol, at);
      case 'mt5_calculate_position_size':
        assert.deepEqual(args,sizeArgs(proposal));
        sizings++;
        return sized(args, at);
      default: throw Error('Non-fixture operation refused');
    }
  },
};
let state;
const server = createServer((req,res) => {
  if (req.method !== 'GET' || !['/', '/api/state'].includes(req.url)) return res.writeHead(403).end();
  res.writeHead(200, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(state, null, 2));
});
const address = '127.0.0.1';
const port = policy.webPort;
server.listen(port,address);
await once(server,'listening'); // A second launcher must fail before touching the budget.
try {
  const budget = new AiBudgetGuard(limits, smoke ? undefined : file('ai-budget.json'));
  if (!budget.check().allowed) throw Error('Mock budget exhausted for this UTC day');
  const runner = new ForexDeskRunner({symbols:[symbol], requiredAgents:FOREX_AGENT_NAMES,
    now:()=>at, analyzeOnStart:true, budget, mt5:mock,
    emit(event) {
      if (smoke || event.type === 'poll') return;
      const record = JSON.stringify({mock:true,...event})+'\n';
      appendFileSync(file('events.jsonl'),record);
      if (event.type === 'signal') appendFileSync(file('signals.jsonl'),JSON.stringify({mock:true,...event.signal})+'\n');
    },
    async analyze(_prompt,signal,_progress,tools) {
      // Fixed reports, not a model invocation. Both sizing responses are synthetic.
      await tools.callTool('mt5_calculate_position_size',sizeArgs(proposal),signal,riskRun,proposal.proposal_id);
      return {agents:[...FOREX_AGENT_NAMES],status:'completed',...reportsFor(proposal),
        answer:`FINAL_DECISION: ${JSON.stringify(proposal)}`,usage:{inputTokens:800,outputTokens:200}};
    },
  });
  await runner.pollOnce();
  await runner.idle();
  const result = runner.recentSignals()[0]?.signal;
  assert.equal(result?.final,'BUY');
  assert.equal(sizings,2);
  assert.equal(result.agentsConsulted.length,8);
  state = {mode:'MOCK ONLY — synthetic reports and sizing, no orders',tradingEnabled:false,...auto,
    routes:overrides.models, limits:resolved.main, budget:budget.snapshot(), mockSignal:result.final, sizings};
  console.log(`MOCK ONLY | 9 routes | Auto OFF | trading OFF | http://${address}:${port}`);
  if (smoke) {
    const check = (method,path) => new Promise((ok,fail) => {
      const req = request({hostname:address,port,method,path},res=>{
        let body=''; res.on('data',chunk=>body+=chunk); res.on('end',()=>ok([res.statusCode,body]));
      });
      req.on('error',fail); req.end();
    });
    const [status,body] = await check('GET','/api/state');
    assert.equal(status,200);assert.deepEqual(JSON.parse(body),state);
    for (const path of ['confirm','auto-trade','position-mgmt','emergency-stop','model-config','analyze-now'])
      assert.equal((await check('POST',`/api/${path}`))[0],403);
    console.log('PASS: isolated state, denied POSTs, two mock sizings, no disk writes');
  } else {
    console.log('Read-only. Ctrl+C to stop. One synthetic cycle per launch.');
    await new Promise(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});
  }
} finally { server.close(); }
