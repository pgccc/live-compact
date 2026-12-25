import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pressure, planBatch, protectedEvidence } from "../src/core/continuity.js";
import { resolveConfig } from "../src/core/config.js";
import { LiveCompactEngine } from "../src/core/engine.js";
import { responsesAdapter } from "../src/protocols/responses.js";
import { parseCatalog } from "../src/proxy/prices.js";

const cfg = resolveConfig({}, {});
function setup(t: TestContext) {
  const shadowDir = mkdtempSync(join(tmpdir(),"continuity-"));
  t.after(() => rmSync(shadowDir,{recursive:true,force:true}));
  return shadowDir;
}

function history(count: number, lines = 1000) {
  const input: Record<string,unknown>[] = [{role:"user",content:"Inspect reports"}];
  for (let i = 0; i < count; i++) {
    input.push({type:"function_call", name:"read", arguments:JSON.stringify({path:"source"+i+".ts"}),call_id:String(i)},
      {type:"function_call_output", call_id:String(i),output:("file "+i+" line of source\n").repeat(lines)});
  }
  return {input};
}

test("pressure keeps 15/10/8/5 rounds, re-arms at 75%, and honors explicit limits", () => {
  const at = (n:number, elapsed?:number, high?:boolean) => pressure(cfg,n,1_000_000,elapsed,high);
  assert.equal(at(63999), undefined);
  assert.equal(at(64000)?.largeOnly, true);
  assert.equal(at(95999)?.keep,15);
  assert.equal(at(96000)?.keep,10);
  assert.equal(at(749999,10,true),undefined);
  assert.equal(at(750000,10,true)?.keep,8);
  assert.equal(at(750000)?.target,200000);
  assert.equal(at(849999,9),undefined);
  assert.equal(at(850000,0),undefined);
  assert.equal(at(850000,1),undefined);
  assert.equal(at(850000,2)?.keep,5);
  assert.equal(at(880000,9,true),undefined);
  assert.equal(at(880000,10,true)?.keep,5);
  assert.equal(at(200000)?.target,112000);
  assert.equal(at(200000)?.high,false);
  assert.equal(pressure({...cfg,keepRounds:20},90000,100000)?.keep,20);
  assert.equal(pressure({...cfg,stopTokens:650000},850000,1000000),undefined);
  assert.equal(pressure(resolveConfig({}, {LIVE_COMPACT_CONTEXT_WINDOW:"1000000"}),90000,128000)?.largeOnly,true);
  assert.equal(parseCatalog({data:[{id:"m",context_length:256000,pricing:{
    prompt:1, input_cache_read:0, completion:3,
  }}]}).get("m")?.contextWindow,256000);
});

test("low pressure admits only very large low-value results and keeps current source", () => {
  const {input} = history(16,1);
  input[2]!.output = "large result\n".repeat(12000);
  const plan = () => planBatch(responsesAdapter.parse({input}).items,cfg,pressure(cfg,50000,100000)!,()=>100,"cut");
  assert.deepEqual(plan(),[]);
  input[1]!.name = "grep";
  assert.equal(plan()[0]?.pointerOnly,true);
  input[2]!.output = "success\n".repeat(4000);
  assert.deepEqual(plan(),[]);
});

test("only exact duplicate reads bypass recent file protection", () => {
  const {input} = history(11,3000);
  input[21]!.arguments = input[1]!.arguments;
  const plan = () => planBatch(responsesAdapter.parse({input}).items,cfg,pressure(cfg,60000,100000)!,()=>100,"cut");
  assert.equal(plan().length,0);
  input[22]!.output = input[2]!.output;
  assert.equal(plan().length,1);
  input[2]!.output = [ {type:"input_image",image_url:"data:xxx"}, {type:"text",text:input[22]!.output} ];
  assert.equal(plan().length,0);
});

test("recognized errors, mutations and agent results survive emergency pressure", () => {
  for (const [name,cmd,text] of [
    ["bash","npm test","2 failed"],["exec_command","tsc","a.ts TS2345: mismatch"],
    ["bash","python","Traceback (most recent call last)"],["bash","git apply a.patch","ok"],
    ["edit","","ok"],["wait_agent","","summary"],["send_message","","done"],
    ["live_compact_recall","","retrieved evidence"],
  ] as const) assert.ok(protectedEvidence(name,cmd,text),name);
  const {input} = history(10);
  input[1]!.name = "edit";
  input[3]!.name = "wait_agent";
  input[6]!.output += "\nError: keep this";
  input[7]!.name = "subagent";
  const cuts = planBatch(responsesAdapter.parse({input}).items,cfg,pressure(cfg,90000,100000)!,()=>100,"cut");
  assert.deepEqual(cuts.map(c => [c.start,c.end]),[[10,10]]);
  assert.equal(cuts[0]?.mode,"tool-slim");
  const spanCuts = planBatch(responsesAdapter.parse({input}).items,{...cfg,preserveThinking:false},pressure(cfg,90000,100000)!,()=>100,"cut");
  assert.deepEqual(spanCuts.map(c => [c.start,c.end]),[[9,10]]);
});

test("mid-pressure threshold is net of actual cards, no backups for a rejected plan", t => {
  const shadowDir = setup(t);
  const engine = new LiveCompactEngine({shadowDir}, {});
  const body = history(12,630);
  const meta = {protocol:"responses" as const,contextWindow:100000};
  assert.equal(engine.processRequest(body,meta).newCuts,0);
  assert.equal(existsSync(engine.store.shadowRoot),false);
  const items = responsesAdapter.parse(history(12)).items;
  const p = pressure(cfg,60000,100000)!;
  const eligible = items.slice(1,5).reduce((sum,it) => sum+it.tokens,0);
  assert.equal(planBatch(items,cfg,p,()=>eligible-7999,"cut").length,0);
  assert.equal(planBatch(items,cfg,p,()=>eligible-8000,"cut").length,1);
  const custom = {...cfg, batchMinSavings:12000};
  assert.equal(planBatch(items,custom,pressure(custom,60000,100000)!,()=>eligible-11999,"cut").length,0);
});

test("main engine keeps the tail, replays a batch byte-for-byte after restart and cools down on appends", t => {
  const shadowDir = setup(t);
  const meta = {protocol:"responses" as const, contextWindow:125000, sessionHint:"history"};
  const body = history(15);
  const engine = new LiveCompactEngine({shadowDir}, {});
  const before = engine.processRequest(body,{...meta,contextWindow:1_000_000});
  assert.equal(before.newCuts,0);
  const first = engine.processRequest(body,meta);
  assert.ok(first.newCuts && first.savedTokens >= 12000);
  assert.deepEqual((first.body.input as unknown[]).slice(-20),body.input.slice(-20));
  const restarted = new LiveCompactEngine({shadowDir}, {});
  const replay = restarted.processRequest(body,meta);
  assert.equal(replay.replayedCuts,first.newCuts);
  assert.deepEqual(replay.body,first.body);
  const appended = restarted.processRequest(history(20),meta);
  assert.equal(appended.newCuts,0);
  assert.ok(appended.totalTokensAfter > meta.contextWindow*.6);
  const emergency = restarted.processRequest(history(24),meta);
  assert.ok(emergency.newCuts > 0);
  const rewind = restarted.processRequest(history(2),meta);
  assert.equal(rewind.replayedCuts,2);
  const diverged = restarted.processRequest(history(2,500),meta);
  assert.equal(diverged.replayedCuts,0);
});

test("main batch preserves pinned gaps, charges cache cost once, and replays multiple cuts", t => {
  const shadowDir = setup(t);
  const body = history(20);
  body.input.splice(9,0,{role:"developer",content:"keep me"});
  const meta = {protocol:"responses" as const,contextWindow:130000,sessionHint:"batch"};
  const expensive = new LiveCompactEngine({shadowDir,engine:"cloud",cacheReadRatio:0},{});
  const deferred = expensive.processRequest(body,meta);
  assert.equal(deferred.cacheDecision?.deferred,true);
  assert.equal(deferred.newCuts,0);
  const engine = new LiveCompactEngine({shadowDir,engine:"cloud",cacheReadRatio:1},{});
  const first = engine.processRequest(body,meta);
  assert.ok(first.newCuts > 1);
  assert.ok((first.body.input as unknown[]).includes(body.input[9]));
  assert.equal(first.cacheDecision?.expectedSavings,first.savedTokens*6);
  const replay = engine.processRequest(body,meta);
  assert.equal(replay.replayedCuts,first.newCuts);
  assert.deepEqual(replay.body,first.body);
});

test("a failed second backup cancels the whole batch before rewriting or recording cuts", t => {
  const engine = new LiveCompactEngine({shadowDir:setup(t), shadowMaxMb:1}, {});
  const write = engine.store.writeBackup.bind(engine.store);
  let attempts = 0;
  engine.store.writeBackup = (...args) => {
    attempts++;
    return write(args[0], args[1], attempts === 2 ? "x".repeat(1024*1024+1) : args[2], args[3], args[4]);
  };
  const body = history(20);
  const outcome = engine.processRequest(body,{protocol:"responses",contextWindow:130000});
  assert.equal(attempts,2);
  assert.equal(outcome.newCuts,0);
  assert.equal(outcome.body,body);
  assert.equal(engine.store.readLedger(outcome.sessionKey,"responses").cuts.length,0);
});

test("a successful test log keeps middle totals and source declarations without a named query", () => {
  const body = history(11,3000);
  body.input[2]!.output = "line\n".repeat(5000)+"Tests: 902 passed, 0 failed\nexport function loadReport() {}\n"+"tail\n".repeat(5000);
  const cut = planBatch(responsesAdapter.parse(body).items,cfg,pressure(cfg,60000,100000)!,()=>100,"cut")[0];
  assert.match(cut!.text,/902 passed/);
  assert.match(cut!.text,/loadReport/);
});

test("hyphenated names in read commands do not look like touch mutations", () => {
  for (const cmd of ["rg touch-target app.ts", "cat mobile-touch.css", "grep data-touch-id app.html"]) {
    assert.equal(protectedEvidence("bash",cmd,"ok"),false);
  }
  for (const cmd of ["touch report.txt", "cd src && touch file", "/usr/bin/touch -c foo","rg foo && touch foo"]) {
    assert.equal(protectedEvidence("bash",cmd,"ok"),true);
  }
});

test("ambiguous diagnostic matches keep complete overlapping windows, even for very long search results", () => {
  const {input} = history(11,1);
  input[1]!.name = "grep";
  const excerpt = ["first","  second","const result = 'failed';","bridge","  const state = 'fail';","sixth","last"];
  input[2]!.output = ["head\n".repeat(18000), ...excerpt, "tail\n".repeat(18000)].join("\n");
  const [cut] = planBatch(responsesAdapter.parse({input}).items,cfg,pressure(cfg,170000,1000000)!,()=>600,"cut");
  assert.ok(cut && !cut.pointerOnly);
  assert.ok(cut.text.includes(excerpt.map(s=>"│ "+s).join("\n")));
  assert.equal(cut.text.split("│ bridge").length,2);
  assert.equal(cut.text.split("source0.ts").length,2);
  assert.ok(cut.text.includes(cut.refId));
});

test("diagnostic overflow, execution failures and user-named source stay intact", () => {
  const {input} = history(11,3000);
  const output = input[2]!.output as string;
  const plan = () => planBatch(responsesAdapter.parse({input}).items,cfg,pressure(cfg,200000,1000000)!,()=>500,"cut");
  for (const signal of [
    "const state = 'failed';\n".repeat(300), "remote: TypeError: unexpected value", "2 failed",
    "✖ build failed", "Error: keep this", "[exit code: 1]", "[stderr]\nFAIL case",
  ]) {
    input[2]!.output = output + signal;
    assert.equal(plan().length,0);
  }
  input[2]!.output = output + "const state = 'failed';";
  input[0]!.content = "inspect source0.ts";
  assert.equal(plan().length,0);
});

test("when parallel result excerpts omit a tool in span mode, its action and reference survive", () => {
  const {input} = history(11,1);
  const results = Array.from({length:6},(_,i) => ({type:"function_call_output",call_id:"p"+i,
    output:Array.from({length:120},(_,line) => `export function fn_${i}_${line}(arg_${line}: number) { return ${line}; }`).join("\n")}));
  const calls = results.map((r,i) => ({type:"function_call",call_id:r.call_id,name:"read",
    arguments:JSON.stringify({path:"parallel"+i+".js"})}));
  input.splice(1,2,...calls,...results);
  const [cut] = planBatch(responsesAdapter.parse({input}).items,{...cfg,preserveThinking:false},pressure(cfg,135000,1000000)!,()=>600,"cut");
  assert.ok(cut && cut.text.includes("已省略"));
  for (let i=0;i<6;i++) {
    assert.ok(cut.text.includes("p"+i));
    assert.equal(cut.text.split("parallel"+i+".js").length,2);
  }
});

test("adaptive proxy retains million-window context and protects a confirmed small window during price discovery", t => {
  const body = history(20);
  for (const prices of [null, {input:.15, cached:.003, output:.6}]) {
    const engine = new LiveCompactEngine({shadowDir:setup(t), engine:"cloud"}, {});
    const meta = {protocol:"responses" as const, model:"cloud/flash", prices};
    const large = engine.processRequest(body,{...meta, contextWindow:1_048_576});
    assert.equal(large.newCuts, 0);
    const tight = engine.processRequest(body,{...meta, contextWindow:110000});
    assert.ok(tight.newCuts > 0);
    assert.equal(tight.decision?.reason, "compacted");
    assert.equal(tight.cacheDecision, undefined);
  }
});
