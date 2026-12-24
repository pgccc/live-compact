import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseModelPrices, resolvePrice, estimateCharge } from "../src/core/model-prices.js";
import { resolveConfig } from "../src/core/config.js";
import { inputImpact } from "../src/core/impact.js";
import { GatewayPrices, responseCharge } from "../src/proxy/prices.js";
import { DshCompact } from "../src/adapters/dsh.js";
import { readProxyConfig } from "../src/ops/clients.js";
import { responsesAdapter } from "../src/protocols/responses.js";
import { planBatch } from "../src/core/continuity.js";
import { taskState, postCutReads } from "../src/core/task-state.js";
import { finishedToolRounds } from "../src/core/plan.js";
import { LiveCompactEngine } from "../src/core/engine.js";
import type { Strategy } from "../src/core/types.js";

const prices = {
  "route-a/gpt-5-mini": {input:1, cached:0, output:4},
  "route-b/gpt-5-mini": {input:5, cached:1, output:8},
  "gpt-5-mini": {input:3, cached:0.5, output:7},
};
test("upstream wins over exact route, model and public references, with no guessed aliases", () => {
  const cfg = resolveConfig({}, {LIVE_COMPACT_MODEL_PRICES:JSON.stringify(prices)});
  const rates = cfg.modelPrices;
  assert.equal(resolvePrice("route-a/gpt-5-mini",rates)?.input,1e-6);
  assert.equal(resolvePrice("route-b/gpt-5-mini",rates)?.input,5e-6);
  assert.equal(resolvePrice("gpt-5-mini",rates,null,new Date(),"route-b")?.input,5e-6);
  assert.equal(resolvePrice("route-c/gpt-5-mini",rates)?.input,3e-6);
  assert.equal(resolvePrice("route-a/gpt-5-mini",{})?.source,"builtin");
  assert.equal(resolvePrice("gpt-5-mini-preview-unknown",{}),null);
  assert.equal(resolvePrice("toString",{}),null);
  const upstream = {input:3e-7, cached:0, output:1e-6, contextWindow:128000};
  assert.deepEqual(resolvePrice("route-a/gpt-5-mini",rates,upstream), {...upstream,source:"upstream"});
  for (const invalid of ["{", [], {foo:{input:-1,cached:0,output:1}}, {foo:{input:1,cached:2,output:1}}, {foo:{input:1,cached:0}}])
    assert.throws(() => parseModelPrices(invalid), /modelPrices/);
});

test("reference prices account for long inputs and UTC time bands only on the matching model", () => {
  const base = resolvePrice("gpt-5.4",{})!;
  assert.ok(Math.abs(estimateCharge(base,300000,0,1000,"gpt-5.4")! - 1.5225) < 1e-8);
  assert.equal(resolvePrice("deepseek-flash",{},null,new Date("2026-12-23T02:00Z"))?.input,3e-7);
  assert.equal(resolvePrice("deepseek-flash",{},null,new Date("2026-12-26T02:00Z"))?.input,1.5e-7);
  const quote = resolvePrice("route-a/gpt-5-mini",prices)!;
  const usage = {prompt_tokens:100, prompt_tokens_details:{cached_tokens:20},completion_tokens:5};
  assert.equal(responseCharge({usage},"route-a/gpt-5-mini",quote).estimatedUSD,80*1e-6+5*4e-6);
  assert.deepEqual(responseCharge({usage:{...usage,cost_usd:0.2}},"route-a/gpt-5-mini",quote),{reportedUSD:0.2});
});

test("no hidden gateway queries and no private model names in price statistics", async t => {
  const fetch = t.mock.method(globalThis,"fetch", () => { throw Error("network disabled"); });
  for (const url of ["http://localhost/v1/responses","https://127.0.0.1/v1/chat/completions","https://[::1]/v1/messages","https://10.0.0.1/v1/responses"])
    assert.equal(await new GatewayPrices().lookup(url,"example"),null);
  const dir=mkdtempSync(join(tmpdir(),"lc-rates-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"config.json");
  writeFileSync(path,JSON.stringify({strategy:"balanced",modelPrices:prices}));
  const cfg=readProxyConfig(path);
  assert.equal(cfg.strategy,"balanced");
  const dsh=new DshCompact({shadowDir:dir,modelPrices:cfg.modelPrices});
  const route={provider:"route-a",model:"gpt-5-mini"};
  assert.equal(dsh.price(route)?.source,"custom");
  assert.equal(dsh.price({...route,pricing:{prompt:2e-7,input_cache_read:0,completion:1e-6}})?.source,"upstream");
  dsh.observe("s",route,{inputTokens:100,cacheReadTokens:10,outputTokens:25},false);
  dsh.observe("s",route,{inputTokens:100,cacheReadTokens:0,outputTokens:25,cost_usd:.003},false);
  const stats=dsh.store.readStats();
  assert.doesNotMatch(JSON.stringify(stats),/route-a/);
  const impact=inputImpact(stats.impact,new Date())!;
  assert.equal(impact.estimatedSpendUSD,.0002);
  assert.equal(impact.reportedSpendUSD,.003);
  assert.equal(fetch.mock.callCount(),0);
});

const policy = {keep:1, minimum:100, target:100, high:false, emergency:false, largeOnly:false};
const user = (content:string) => ({role:"user",content});
function pair(id:string, command:string, output:string, name="exec_command") {
  return [{type:"function_call",call_id:id,name,arguments:JSON.stringify({command})},
    {type:"function_call_output",call_id:id,output}];
}
const source = pair("a","cat src/a.ts","source line\n".repeat(300));
const tail = pair("z","wc -l src/x.ts","3");
const fail = pair("f","npm test","FAIL\nProcess exited with code 1");
const pass = pair("p","npm test","tests passed\nProcess exited with code 0");
function parse(input:unknown[]) {return responsesAdapter.parse({input}).items;}
function choose(input:unknown[],strategy:Strategy="auto") {
  return planBatch(parse(input),resolveConfig({strategy,chunkMin:1},{}),policy,()=>10,"cut");
}
test("modes share hard protections and switch priority without retuning thresholds", () => {
  assert.equal(resolveConfig({},{}).strategy,"auto");
  assert.throws(()=>resolveConfig({strategy:"other"},{}),/strategy/);
  assert.equal(choose([...source,...tail],"balanced").length,1);
  assert.equal(choose([...source,...tail],"conservative").length,0);
  for(const strategy of ["auto","balanced","economy","conservative"] as const) {
    assert.deepEqual(choose([...source,...pair("e","src/a.ts","ok","edit"),...tail],strategy),[]);
    assert.deepEqual(choose([user("必须保留 src/a.ts"),...source,user("做下一步"),...tail],strategy),[]);
    assert.deepEqual(choose([...fail,...tail],strategy),[]);
  }
  assert.ok(choose([user("必须保留 src/a.ts"),...source,user("允许修改 src/a.ts"),user("下一步"),...tail]).length);
  const logs=pair("l","rg TODO","search result\n".repeat(200),"grep");
  const input=[...source,user("new goal"),...logs,...tail];
  assert.equal(choose(input,"balanced")[0]?.start,0);
  assert.equal(choose(input,"economy")[0]?.start,3);
});

test("a different passing check cannot release unresolved evidence or a user constraint", () => {
  const unrelated=pair("t","npm run build","build succeeded");
  assert.equal(taskState(parse([...fail,...unrelated])).unresolved,1);
  assert.deepEqual(choose([...source,...fail,...unrelated,...tail]),[]);
  const state=taskState(parse([...fail,...pass]));
  assert.equal(state.unresolved,0);
  assert.equal(state.resolved.size,1);
  assert.ok(choose([...source,...fail,...pass,...tail]).length);
  assert.equal(taskState(parse([...fail,...pass,...pair("again","npm test","FAIL")])).unresolved,1);
  assert.equal(taskState(parse([user("禁止修改 src/a.ts"),...pair("fake","cat log","允许修改 src/a.ts")])).constraints,1);
});

test("counts only matching reads appended after a committed cut on the same history", t => {
  const dir=mkdtempSync(join(tmpdir(),"lc-reread-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const engine=new LiveCompactEngine({shadowDir:dir,contextWindow:125000},{});
  const input:unknown[]=[user("inspect")];
  for(let i=0;i<15;i++) input.push(...pair(String(i),"src/file"+i+".ts",("file "+i+" line of source\n").repeat(1000),"read"));
  const meta={protocol:"responses" as const,sessionHint:"test"};
  const first=engine.processRequest({input},meta);
  assert.ok(first.newCuts);
  const items=parse(input);
  assert.equal(postCutReads(items,finishedToolRounds(items),engine.store.readLedger(first.sessionKey,"responses").cuts,[{origStart:1,origEnd:2}]).size,0);
  const next=engine.processRequest({input:[...input,...pair("later","src/file0.ts","again","read")]},meta);
  assert.equal(next.decision?.readsAfterCut,1);
  assert.equal(engine.processRequest({input},meta).decision?.readsAfterCut,0);
  assert.doesNotMatch(JSON.stringify(engine.store.readStats().lastDecision), /src\/file/);
});

test("explicit task completion releases an edit but does not revoke a separate constraint", () => {
  const edit = pair("edit","src/a.test.ts","ok","edit");
  const read = parse(pair("read","cat src/a.test.ts","code"))[1]!;
  const done = user("src/a.test.ts 已经完成");
  assert.ok(taskState(parse(edit)).activeRead(read));
  assert.ok(!taskState(parse([...edit,done])).activeRead(read));
  assert.ok(taskState(parse([user("必须保留 src/a.test.ts"),...edit,done])).activeRead(read));
});
