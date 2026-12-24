import assert from "node:assert/strict";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { AdaptiveCosts } from "../src/core/cost.js";
import { inputImpact } from "../src/core/impact.js";
import { parseCatalog, responseCharge, responseCostUSD } from "../src/proxy/prices.js";
import { createLiveCompactProxy } from "../src/proxy/server.js";

const prices = {input:0.15, cached:0.003, output:0.6};
const model = "private-route/example";
const entry = {id:model, pricing:{prompt:"0.15",input_cache_read:"0.003",completion:"0.60"}};
it("accepts zero cache prices and rejects partial, invalid and inconsistent rates", () => {
  assert.deepEqual(parseCatalog({data:[entry]}).get(model),prices);
  for (const price of ["",null,-0.01,1,"unknown",undefined]) {
    assert.equal(parseCatalog({data:[{...entry,pricing:{...entry.pricing,input_cache_read:price}}]}).size,0);
  }
  assert.equal(parseCatalog({data:[{...entry,pricing:{...entry.pricing,input_cache_read:0}}]}).get(model)?.cached,0);
});

it("learns prefix reuse instead of treating appends and self-induced misses as cold", () => {
  const state = new AdaptiveCosts();
  const add = (inputTokens:number,cacheReadTokens?:number,cut=false) =>
    state.observe("a",{sessionKey:"a",protocol:"responses",inputTokens,cacheReadTokens,outputTokens:100},cut);
  add(2000,0);
  add(24000,2000);
  assert.equal(state.forecast("a",prices).reuse,1);
  assert.ok(state.forecast("a",prices).warming);
  assert.ok(!state.forecast("a",{...prices,cached:0.1}).warming);
  add(5000,0,true);
  add(6000);
  assert.equal(state.forecast("a",prices).reuse,1);
  add(6100,0);
  add(6200,0);
  const cold = state.forecast("a",prices);
  assert.ok(cold.effectiveRatio > cold.readRatio);
  assert.equal(cold.outputRatio,4);
  assert.ok(!cold.warming);
  assert.equal(state.forecast("b",prices).completed,0);
  for (let i=0;i<30;i++) add(7000,7000);
  assert.ok(state.forecast("a",prices).reuse > .99);
  assert.equal(state.forecast("a",prices).window,24);
});

it("discovers gateway prices without user headers and adapts to actual completed Responses",async t=>{
  let queries=0;
  let leaked=false;
  const gateway=createServer((req,res)=>{
    req.resume();
    res.setHeader("content-type","application/json");
    if (req.url==="/v1/models") {
      queries++;
      leaked ||= Boolean(req.headers.authorization || req.headers.cookie);
      res.end(JSON.stringify({data:[entry]}));
      return;
    }
    res.end(JSON.stringify({usage:{input_tokens:24000,input_tokens_details:{cached_tokens:23900},output_tokens:120}}));
  });
  await new Promise<void>(done=>gateway.listen(0,"127.0.0.1",done));
  const address=gateway.address();
  assert.ok(address && typeof address!=="string");
  const shadowDir=mkdtempSync(join(tmpdir(),"adaptive-"));
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) =>
    send(String(url).replace("https://fixture.invalid", "http://127.0.0.1:"+address.port), init));
  const proxy=createLiveCompactProxy({port:0,upstream:"https://fixture.invalid",compactOptions:{continuity:false,engine:"cloud",shadowDir}});
  const {port}=await proxy.listen();
  t.after(async()=>{await proxy.close();gateway.close();rmSync(shadowDir,{recursive:true,force:true});});
  const input:unknown[]=[{role:"user",content:"read"}];
  for(let n=0;n<4;n++) input.push({type:"function_call",name:"exec_command",call_id:String(n),arguments:"{}"},
    {type:"function_call_output",call_id:String(n),output:n?"ok":"data line\n".repeat(8200)});
  async function post(id:string) {
    const r=await fetch("http://127.0.0.1:"+port+"/v1/responses",{
      method:"POST",headers:{"content-type":"application/json",authorization:"Bearer dummy",cookie:"a=b"},
      body:JSON.stringify({input,model:id})});
    await r.text();
    return [r.headers.get("x-live-compact-adaptive"),r.headers.get("x-live-compact-status")];
  }
  for(let i=0;i<7;i++) assert.deepEqual(await post(model),["warming","skipped:adaptive-warming"]);
  assert.deepEqual(await post("unknown"),["unpriced","skipped:adaptive-unpriced"]);
  assert.deepEqual(await post(model),["active","compacted"]);
  const metadata = globSync("shadow/**/*.meta.json", { cwd: shadowDir });
  assert.equal(metadata.length, 1);
  for (const file of ["cuts.jsonl", ...metadata]) {
    const record = JSON.parse(readFileSync(join(shadowDir, file), "utf8"));
    assert.equal(record.model, "example");
  }
  const impact = inputImpact(proxy.engine.store.readStats().impact, new Date())!;
  assert.equal(impact.observations, 9);
  assert.equal(impact.priced, 8);
  assert.equal(impact.estimatedSpendUSD, 8 * (100 * prices.input + 23900 * prices.cached + 120 * prices.output));
  assert.equal(queries,1);
  assert.equal(leaked,false);
});

it("keeps the exact declaration and nearby source in evidence, and leaves the question unchanged", async () => {
  const { autoRecall } = await import("../src/core/auto-recall.js");
  const { responsesAdapter } = await import("../src/protocols/responses.js");
  const question = {role:"user",content:"Which statement defines activeJob?"};
  const input = [
    {role:"user",content:"Read logs."},
    {type:"function_call",name:"exec_command",call_id:"r",arguments:"{}"},
    {type:"function_call_output",call_id:"r",output:"const worker = create();\n  var activeJob = worker.run(),\n      rest = true;"},
    question,
  ];
  const view=responsesAdapter.parse({input});
  const [note]=autoRecall(view.items,[{start:1,end:2,cardText:"omitted",refId:"r",saved:12000}],true);
  assert.ok(note);
  assert.ok(note.text.includes("const worker = create();\n  var activeJob = worker.run(),\n      rest = true;"));
  assert.equal(note.before,3);
  assert.equal(input.at(-1), question);
});

it("rejects catalog redirects and shares one in-flight request per gateway", async t => {
  const { GatewayPrices } = await import("../src/proxy/prices.js");
  const catalog = new GatewayPrices();
  let calls = 0;
  let redirected = false;
  const server = createServer((req,res) => {
    calls++;
    if (req.url==="/v1/models") {
      res.writeHead(302,{location:"/other"});
      res.end();
    } else {
      redirected=true;
      res.end(JSON.stringify({data:[entry]}));
    }
  });
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  t.after(()=>{server.closeAllConnections();server.close();});
  const addr = server.address();
  assert.ok(addr && typeof addr==="object");
  const base = "https://fixture.invalid";
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) =>
    send(String(url).replace(base, "http://127.0.0.1:"+addr.port), init));
  assert.deepEqual(await Promise.all([
    catalog.lookup(base+"/backend-api/codex/responses?debug=1",model),
    catalog.lookup(base+"/v1/responses",model),
  ]), [null,null]);
  assert.equal(calls,1);
  assert.equal(redirected,false);
});

it("prices only reported Responses usage with compatible model and cache counts", () => {
  const usage = {input_tokens:10, output_tokens:2, input_tokens_details:{cached_tokens:8}};
  assert.equal(responseCostUSD({response:{model,usage}}, model, prices), 2*.15 + 8*.003 + 2*.6);
  assert.equal(responseCostUSD({model:"other",usage}, model, prices), undefined);
  assert.equal(responseCostUSD({usage:{...usage,cache_write_input_tokens:2}}, model, prices), undefined);
  assert.equal(responseCostUSD({usage:{...usage,input_tokens_details:{}}}, model, prices), undefined);
  assert.equal(responseCostUSD({usage:{...usage,input_tokens:7}}, model, prices), undefined);
  assert.equal(responseCostUSD({usage}, model, null), undefined);
});

it("keeps reported USD separate from gateway catalog estimates, including free responses", () => {
  const usage = { input_tokens:100, input_tokens_details:{cached_tokens:0}, output_tokens:10 };
  const quote = {input:1.5e-7,cached:3e-9,output:6e-7};
  assert.deepEqual(responseCharge({response:{usage:{...usage, cost_usd:0.00001}}}, model, quote), {reportedUSD:0.00001});
  assert.deepEqual(responseCharge({usage:{...usage,cost_usd:0}}, model, quote), {reportedUSD:0});
  assert.ok(Math.abs(responseCharge({usage}, model, quote).estimatedUSD! - 0.000021) < 1e-12);
});

it("a stable hot prefix defers a short follow-up but a near-overflow can still cut",async t=>{
  const {LiveCompactEngine} = await import("../src/core/engine.js");
  const dir=mkdtempSync(join(tmpdir(),"lc-prefix-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const engine=new LiveCompactEngine({shadowDir:dir,engine:"cloud",adaptive:true,autoRecall:false},{});
  const meta={protocol:"responses" as const,agent:"codex",model,prices,sessionHint:"fixture"};
  const input:unknown[]=[{role:"user",content:"inspect files"}];
  for (let i=0;i<16;i++) input.push(
    {type:"function_call",call_id:String(i),name:"read",arguments:JSON.stringify({path:"file"+i+".ts"})},
    {type:"function_call_output",call_id:String(i),output:("data line "+i+"\n").repeat(1200)});
  const first=engine.processRequest({model,input},{...meta,contextWindow:1_000_000});
  assert.equal(first.newCuts,0);
  const total=first.totalTokensBefore;
  for(let i=0;i<9;i++) engine.recordUsage({protocol:"responses",model,sessionKey:first.sessionKey,
    inputTokens:total,cacheReadTokens:total-100,outputTokens:50});
  const follow=[...input,{role:"user",content:"最后一问。简要说明结论。"}];
  const deferred=engine.processRequest({model,input:follow},{...meta,contextWindow:Math.floor(total/.90)});
  assert.equal(deferred.decision?.remainingSteps,1);
  assert.equal(deferred.decision?.reason,"cache-cost");
  assert.equal(deferred.newCuts,0);
  const urgent=engine.processRequest({model,input:follow},{...meta,contextWindow:Math.floor(total/.98)});
  assert.ok(urgent.newCuts>0);
});
