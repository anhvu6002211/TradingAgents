// Offline only. Usage: node tools/astra-phase2-plan.mjs [inputPricePerMillion outputPricePerMillion currency]
// Requires the same isolated build as start-full-astra-test.ps1 -Smoke. No provider, bridge or Desk startup.
import assert from 'node:assert/strict';
import { CONTEXT } from '../.forex-desk/full-astra-offline-build/contracts/limits.js';
import { createForexCatalog, FOREX_AGENT_NAMES } from '../.forex-desk/full-astra-offline-build/forex/catalog.js';
import { FOREX_MAIN_INSTRUCTIONS } from '../.forex-desk/full-astra-offline-build/forex/engine.js';
import { proposalInstructions, readDecision } from '../.forex-desk/full-astra-offline-build/forex/entry-contract.js';
import { contextFixture, snapshotFixture } from './forex-context-fixture.mjs';

import { pathToFileURL } from 'node:url';
// Shared only by the nine-role probe; never overrides the live Hybrid configuration.
import { model } from './astra-phase2-budget.mjs';
export { model };
const agents = createForexCatalog({agents:[],skills:[],notices:[]}).agents;
assert.equal(new Set(FOREX_AGENT_NAMES).size, 8);
assert.deepEqual(agents.map(a => a.name), FOREX_AGENT_NAMES);
const roles = [{name:'main',prompt:`${FOREX_MAIN_INSTRUCTIONS}\n${proposalInstructions}`}, ...agents];
const at = Date.UTC(2026, 0, 7, 12);
const symbol = 'SIM';
const proposal = {symbol,decision:'BUY',proposal_id:'sim_1',entry:10.01,stop_loss:9.8,take_profit:[10.43],
  status:'CONDITIONAL',trigger:null,conditions:['Await confirmation']};
const trader = `TRADER_PROPOSAL: ${JSON.stringify(proposal)}`;
assert.ok(readDecision(trader,symbol,'TRADER_PROPOSAL'));
const rejected = `RISK_VERDICT: ${JSON.stringify({proposal_id:proposal.proposal_id,verdict:'REJECTED'})}`;
const fixture = {source:'synthetic only',snapshot:snapshotFixture(symbol,at),context:contextFixture(symbol,at)};
const tool = {type:'function',function:{name:'read_fixture',description:'Return the synthetic SIM case only.',
  parameters:{type:'object',properties:{symbol:{type:'string',enum:[symbol]}},required:['symbol'],additionalProperties:false}}};
const toolCall = {id:'call_sim',type:'function',function:{name:tool.function.name,arguments:JSON.stringify({symbol})}};

// Two independent request shapes per role: a tool call, then a response using a local tool result.
// This is not a forecast of the variable number of steps or tool payloads in a production cycle.
function sample({name,prompt}) {
  let task = 'Return one JSON object with role, evidence, uncertainty and as_of_utc. Report unavailable inputs honestly.';
  let result = fixture;
  if (name === 'fx-trader-agent') {
    task = `Check serialization of this conditional example without promoting it. End with ${trader}`;
  } else if (name === 'fx-risk-challenger') {
    task = `Check this proposal: ${trader}. Reject if the fixture sizing failed. End with a single RISK_VERDICT line.`;
    result = {...fixture,sizing:{proposal_id:proposal.proposal_id,approved:false,reason:'Unknown existing risk'}};
  } else if (name === 'main') {
    task = `Given ${trader} and ${rejected}, explain the veto and end with one FINAL_DECISION line.`;
  }
  const messages = [
    {role:'system',content:`Capability test only, not a trading cycle. Do not delegate or access real services. Use read_fixture once instead of all external tools. Apply the following role and output rules to the synthetic case:\n${prompt}`},
    {role:'user',content:`SIM, fixture time ${new Date(at).toISOString()}. ${task}`},
  ];
  const first = {model,messages,tools:[tool],tool_choice:'required',max_tokens:256};
  const second = {model,messages:[...messages,{role:'assistant',content:null,tool_calls:[toolCall]},
    {role:'tool',tool_call_id:toolCall.id,content:JSON.stringify(result)}],max_tokens:768};
  return [first,second];
}

// Return a deep copy so callers cannot mutate the next request or the shared fixture.
export function probePlan() {
  return structuredClone([{role:'metadata'}, ...roles.flatMap(role =>
    sample(role).map(body => ({role:role.name,body})))]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) printEstimate(process.argv.slice(2));
function printEstimate(args) {
  const price = s => /^\d+(?:\.\d+)?$/.test(s) && Number.isFinite(Number(s));
  if (args.length && !(args.length === 3 && price(args[0]) && price(args[1]) && /^[A-Z]{3}$/.test(args[2]))) {
    console.error('Offline usage: node tools/astra-phase2-plan.mjs [inputPricePerMillion outputPricePerMillion currency]');
    process.exit(2);
  }
// Use the Desk's character heuristic on each full serialized body, including replayed tool calls.
// Neither the heuristic nor requested output lengths enforce a monetary ceiling.
let input = 0, output = 0, requests = 0, largest = 0;
console.log(`OFFLINE PLAN ONLY | ${model} | no network calls | no retries`);
console.log('Role                     Est. input   Requested output');
for (const role of roles) {
  let roleInput = 0, roleOutput = 0;
  for (const body of sample(role)) {
    const estimate = Math.ceil(JSON.stringify(body).length / CONTEXT.charsPerToken);
    roleInput += estimate;
    roleOutput += body.max_tokens;
    largest = Math.max(largest, estimate + body.max_tokens);
    requests++;
  }
  input += roleInput;
  output += roleOutput;
  console.log(role.name.padEnd(24),String(roleInput).padStart(10),String(roleOutput).padStart(18));
}
console.log(`Planned: 1 metadata GET + ${requests} chat POSTs. Largest estimated input + requested output: ${largest}.`);
console.log(`Estimate: ${input} input (${CONTEXT.charsPerToken} chars/token), ${output} requested output tokens.`);
console.log(`Token cost scenario only: (${input} * inputRate + ${output} * outputRate) / 1000000. Excludes any extra fees.`);
if (args.length) {
  const cost = (input * Number(args[0]) + output * Number(args[1])) / 1e6;
  assert.ok(Number.isFinite(cost), 'Rates too large');
  console.log(`At supplied rates: ${cost.toPrecision(8)} ${args[2]}. Not a spending limit or measured bill.`);
}
}
