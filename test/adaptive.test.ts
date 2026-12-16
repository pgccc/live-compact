import assert from "node:assert/strict";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { AdaptiveCosts } from "../src/core/cost.js";
import { parseCatalog } from "../src/proxy/prices.js";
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
  const proxy=createLiveCompactProxy({port:0,upstream:"http://127.0.0.1:"+address.port,compactOptions:{continuity:false,engine:"cloud",shadowDir}});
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
  const base = "http://127.0.0.1:"+addr.port;
  assert.deepEqual(await Promise.all([
    catalog.lookup(base+"/backend-api/codex/responses?debug=1",model),
    catalog.lookup(base+"/v1/responses",model),
  ]), [null,null]);
  assert.equal(calls,1);
  assert.equal(redirected,false);
});
