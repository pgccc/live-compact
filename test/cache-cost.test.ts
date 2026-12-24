import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { resolveConfig } from "../src/core/config.js";
import { expectedInputSavings } from "../src/core/cost.js";
import { LiveCompactEngine } from "../src/core/engine.js";

function engine(t: TestContext, overrides: Record<string, unknown> = {}) {
  const shadowDir = mkdtempSync(join(tmpdir(), "live-compact-cost-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  return new LiveCompactEngine({ shadowDir, engine: "cloud", cacheReadRatio: 0.02,
    continuity: false,
    minTokens: 1, ...overrides }, {});
}

function history(sizes: number[]) {
  const input: Record<string, unknown>[] = [{ role: "user", content: "Inspect data." }];
  for (const [i, size] of sizes.entries()) {
    input.push({ type: "function_call", name: "exec_command", call_id: String(i), arguments: "{}" },
      { type: "function_call_output", call_id: String(i), output: "sample result\n".repeat(size) });
  }
  return { input };
}

const meta = { protocol: "responses", sessionHint: "cost" } as const;

it("charges once for losing the warm span and suffix, then discounts future reads", () => {
  assert.equal(expectedInputSavings(9000, 11000, 0.1, 2), 0);
  assert.equal(expectedInputSavings(9000, 11000, 0.1, 3), 900);
  assert.equal(expectedInputSavings(9000, 11000, 0, 50), -2000);
  assert.equal(expectedInputSavings(9000, 11000, 1, 3), 27000);
  assert.equal(resolveConfig({}, { LIVE_COMPACT_CACHE_READ_RATIO: "0" }).cacheReadRatio, 0);
  assert.equal(resolveConfig({}, {}).cacheReadRatio, undefined);
  assert.throws(() => resolveConfig({ cacheReadRatio: -0.5 }), RangeError);
});

it("defers a warm, costly rewrite without writing any card or backup, even above urgentTokens", (t) => {
  const e = engine(t, { urgentTokens: 1 });
  const body = history([3000, 1000, 1000, 1000]);
  const r = e.processRequest(body, meta);
  assert.equal(r.skippedReason, "cache-cost");
  assert.equal(r.body, body);
  assert.equal(r.cacheDecision?.deferred, true);
  assert.equal(existsSync(e.store.shadowRoot), false);
  assert.equal(e.store.readLedger(r.sessionKey, "responses").cuts.length, 0);
  for (const override of [{ engine: "local" }, { cacheReadRatio: 1 }, { cacheReadRatio: undefined }]) {
    assert.equal(engine(t, override).processRequest(body, meta).newCuts, 1);
  }
});

it("does not charge an appended result as warm and replays paid-for cards without new charges", (t) => {
  const e = engine(t);
  const body = history([3500, 5, 5, 3500]);
  assert.equal(e.processRequest(history([3500, 5, 5]), meta).modified, false);
  const result = e.processRequest(body, meta);
  assert.equal(result.newCuts, 1);
  assert.equal(result.cacheDecision?.deferred, false);
  const replay = e.processRequest(body, meta);
  assert.equal(replay.replayedCuts, 1);
  assert.equal(replay.cacheDecision, undefined);
  const fork = engine(t);
  fork.processRequest(history([3501, 5, 5]), meta);
  assert.equal(fork.processRequest(body, meta).skippedReason, "cache-cost");
});

it("normalizes token estimates before computing the payback point, reserving recall once",async()=>{
  const {rewriteBudget}=await import("../src/core/cost.js");
  const budget=rewriteBudget(50000,100000,40000,30000,.02,6,500);
  assert.equal(budget.retained,20000);
  assert.equal(budget.warm,30000);
  assert.equal(budget.net,14500);
  assert.equal(budget.steps,53);
  assert.ok(budget.benefit<0);
  assert.ok(rewriteBudget(50000,100000,40000,30000,.02,53,500).benefit>0);
  assert.equal(rewriteBudget(50000,100000,40000,30000,0,53,500).steps,null);
});

it("balanced selection uses the full horizon and breaks equal savings toward smaller input",async()=>{
  const {preferRewrite,rewriteBudget}=await import("../src/core/cost.js");
  const original=rewriteBudget(30000,30000,2000,18000,.02,6,512);
  const later=rewriteBudget(30000,30000,8000,12100,.02,6,512);
  assert.ok(later.warm-later.net<original.warm-original.net);
  assert.ok(!preferRewrite(later,original));
  assert.ok(preferRewrite(later,original,true));
  assert.ok(!preferRewrite(original,later,true));
  assert.ok(preferRewrite({...original,benefit:1},later,true));
  const protectedGap=rewriteBudget(30000,30000,12000,12100,.02,6,512);
  assert.ok(preferRewrite(protectedGap,original));
  assert.ok(!preferRewrite({...original,net:original.net-1},original));
});

it("mandatory cuts respect break-even, choose the smallest miss and are independent of candidate order",async()=>{
  const {preferRewrite,rewriteBudget}=await import("../src/core/cost.js");
  const budget=rewriteBudget(30000,30000,5000,14000,.02,6,512);
  const equal={...budget,benefit:0};
  const smaller={...budget,retained:7000,warm:23000,benefit:-1};
  const profitable={...budget,benefit:1};
  const choose=(plans:typeof budget[])=>plans.reduce((best,p)=>preferRewrite(p,best,true)?p:best);
  assert.equal(choose([equal,smaller]),smaller);
  assert.equal(choose([smaller,equal]),smaller);
  assert.equal(choose([smaller,profitable,equal]),profitable);
  assert.equal(choose([profitable,equal,smaller]),profitable);
  assert.equal(choose([smaller,{...smaller,benefit:-2}]),smaller);
});

it("prefix risk excludes cold starts, new input, own rewrites and different routes",async()=>{
  const {observePrefix,prefixRisk}=await import("../src/core/cost.js");
  const call=(input:number,cached?:number,model="m")=>({input,cached,model,provider:"group"});
  const cold=observePrefix(undefined,call(100,0));
  assert.equal(prefixRisk(cold),0);
  const growth=observePrefix(cold,call(600,100));
  assert.equal(prefixRisk(growth),0);
  const rewritten=observePrefix(growth,call(120,0),true);
  assert.equal(prefixRisk(rewritten),0);
  const miss=observePrefix(rewritten,call(180,60));
  assert.equal(prefixRisk(miss),.1);
  assert.equal(prefixRisk(observePrefix(miss,call(240))),.1);
  assert.equal(prefixRisk(observePrefix(miss,call(240,999))),.1);
  assert.equal(prefixRisk(observePrefix(miss,call(240,0,"other"))),0);
  assert.equal(prefixRisk(observePrefix(miss,{...call(240,0),provider:"other"})),0);
  assert.equal(observePrefix(miss,undefined),undefined);
  let recent=miss;
  for(let i=0;i<40;i++)recent=observePrefix(recent,call(240,0));
  assert.equal(recent?.count,12);
  assert.ok(prefixRisk(recent)>.7 && prefixRisk(recent)<=.8);
  for(let i=0;i<60;i++)recent=observePrefix(recent,call(240,240));
  assert.ok(prefixRisk(recent)<.01);
});

it("ordinary headless seed boundaries retain prefix history but real compactions reset it",async()=>{
  const {restorePrefix,prefixRisk}=await import("../src/core/cost.js");
  const reply=(cached:number)=>({type:"assistant/message",input:26000,cached,model:"one"});
  const seed={type:"session/end-seed"};
  const sample=[reply(0),seed,reply(0),seed];
  const get=(events:({type:string}|ReturnType<typeof reply>)[])=>restorePrefix(events,e=>"input" in e?e:undefined);
  assert.equal(prefixRisk(get(sample)),.25);
  const history=get([...sample,reply(25000),seed]);
  assert.equal(history?.count,2);
  assert.equal(prefixRisk(history),(1+1-25000/26000)/5);
  assert.equal(prefixRisk(get([...sample,{type:"compaction/end"},reply(0),seed])),0);
  assert.equal(get([...sample,...Array(96).fill(seed)]),undefined);
});

it("hot forecasts require contiguous samples, bound the horizon and retain a growth reserve",async()=>{
  const {observePrefix,warmForecast}=await import("../src/core/cost.js");
  const call=(n:number,cached=n-100)=>({input:n,cached,model:"m",provider:"one"});
  let h=observePrefix(undefined,call(30000,0));
  for(const n of [30100,30200])h=observePrefix(h,call(n));
  const plan=()=>warmForecast(h,h!.last.input,36000,30,.02);
  assert.equal(plan(),undefined);
  h=observePrefix(h,call(30300));
  assert.equal(plan()?.hot,true);
  assert.equal(plan()?.horizon,6);
  assert.equal(plan()?.reserve,720);
  for(let i=0;i<15;i++)h=observePrefix(h,call(h!.last.input+100));
  assert.equal(plan()?.horizon,24);
  assert.equal(warmForecast(h,h!.last.input,36000,30,.02,4)?.horizon,4);
  assert.equal(warmForecast(h,h!.last.input,36000,30,.75)?.hot,false);
  assert.equal(warmForecast(h,h!.last.input+1,36000,30,.02),undefined);
  h=observePrefix(h,call(h!.last.input+1200));
  assert.equal(plan()?.reserve,3600);
  h=observePrefix(h,call(h!.last.input+100,0));
  assert.equal(plan()?.hot,false);
  h=observePrefix(h,call(20000,0),true);
  assert.equal(plan(),undefined);
  assert.equal(warmForecast(observePrefix(h,{input:20100}),20100,36000,30,.02),undefined);
});

it("a change in expected future reuse never discounts the initial rewrite",async()=>{
  const {rewriteBudget}=await import("../src/core/cost.js");
  const budget=(n:number,r:number)=>rewriteBudget(50000,50000,20000,20000,.02,n,0,r);
  assert.equal(budget(1,.02).benefit,budget(1,.1).benefit);
  assert.equal(budget(1,.02).steps,25);
  assert.equal(budget(1,.1).steps,6);
  assert.ok(budget(5,.1).benefit<0);
  assert.ok(budget(6,.1).benefit>0);
});

it("keeps an isolated recovery across the rolling window but rejects repeated misses",async()=>{
  const {observePrefix,warmForecast,prefixRisk,restorePrefix}=await import("../src/core/cost.js");
  const events:{type:string,input:number,cached:number}[]=[];
  let history:ReturnType<typeof observePrefix>;
  function add(cached:number){
    const event={type:"assistant/message",input:30000,cached};
    events.push(event);
    history=observePrefix(history,event);
    return warmForecast(history,30000,36000,100,.02);
  }
  for(let i=0;i<10;i++)add(29990);
  assert.equal(add(0)?.hot,false);
  assert.equal(add(29990)?.hot,false);
  const now=add(29990)!;
  assert.ok(now.recovered&&now.hot&&now.coldRate>0);
  assert.ok(prefixRisk(history)>.05);
  assert.equal(warmForecast(history,30000,36000,100,.25)?.hot,false);
  for(let i=0;i<25;i++){
    assert.equal(add(29990)?.hot,true);
    assert.deepEqual(restorePrefix(events,e=>e),history);
  }
  add(0);add(29990);add(0);add(29990);
  assert.equal(add(29990)?.hot,false);
  assert.equal(add(29990)?.recovered,false);
  assert.equal(observePrefix(history,{input:31000,cached:0},true)?.recovered,false);
});

it("sustained payback charges another possible cold prefix without counting the initial loss twice",async()=>{
  const {sustainedBudget,payback}=await import("../src/core/cost.js");
  const plan=(rate:number,n=20)=>sustainedBudget(25000,29000,.02,n,120,rate,36000);
  assert.equal(plan(0).steps,payback(25000,29000,.02));
  assert.equal(plan(1,1).reserve,0);
  assert.equal(plan(1).reserve,Math.ceil((4000+19*120)*.98));
  assert.ok(plan(.01).steps!>plan(0).steps!);
  assert.ok(plan(.01).benefit>plan(.2).benefit);
  assert.equal(sustainedBudget(1,2000,0,20,1,.1,5000).steps,null);
  assert.equal(sustainedBudget(0,2000,.02,100,10000,1,5000).reserve,4900);
});

it("conservative resume keeps valid reply samples through dense tool events but not across stale or rewritten history",async()=>{
  const {restorePrefix}=await import("../src/core/cost.js");
  const reply={type:"assistant/message",input:26000,cached:25900,model:"fixture"};
  const noise={type:"tool/result"};
  const events=Array.from({length:15},()=>[reply,...Array(12).fill(noise)]).flat();
  const restore=(e:typeof events)=>restorePrefix(e,item=>item,true);
  assert.ok(restorePrefix(events,item=>item)!.count<12);
  assert.equal(restore(events)?.count,12);
  assert.equal(restore([...events,{type:"compaction/end"},reply])?.count,0);
  assert.equal(restore([...events,...Array(96).fill(noise)]),undefined);
  assert.equal(restore([...events,...Array(96).fill(noise),reply])?.count,0);
  assert.equal(restore([...events,{...reply,model:"different"}])?.count,0);
});

it("waits for two clean comparisons after one severe loss, three after repeated losses",async()=>{
  const {observePrefix,recoveryWait,restorePrefix}=await import("../src/core/cost.js");
  const log:{type:string;model:string;input:number;cached:number}[]=[];
  let history:ReturnType<typeof observePrefix>;
  function sample(cached:number,input=20000,model="demo"){
    const e={type:"assistant/message",model,input,cached};
    log.push(e);
    history=observePrefix(history,e);
    assert.equal(recoveryWait(restorePrefix(log,x=>x,true),input),recoveryWait(history,input));
    return recoveryWait(history,input);
  }
  assert.equal(sample(0),0);
  assert.equal(sample(19968),0);
  assert.equal(sample(0),2);
  assert.equal(sample(19968),1);
  assert.equal(sample(19800),0);
  assert.equal(sample(50),3);
  assert.equal(sample(0),3);
  assert.equal(sample(19968),2);
  assert.equal(sample(19968),1);
  assert.equal(sample(19968),0);
  assert.equal(sample(19968,65000),0,"new data is not lost reuse");
  assert.equal(sample(0,65000),3);
  assert.equal(recoveryWait(history,12000),0);
  assert.equal(sample(0,20000,"other"),0);
});
