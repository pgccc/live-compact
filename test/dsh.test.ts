import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { alignDshMessages, DshCompact, dshInputPressure, dshItems } from "../src/adapters/dsh.js";
import { sha256Hex } from "../src/core/tokens.js";

const route = { provider: "deepseek-official", model: "deepseek-flash" };

test("DSH calibrates new growth and pending messages once without repricing the usage anchor", () => {
  const meter = { totalTokens: 133000, surfaceTokens: 112000, surfaceDeltaTokens: 12000,
    baseline: { kind: "usage", tokens: 121000, usage: { outputTokens: 1000 } } };
  assert.deepEqual(dshInputPressure(meter, 3000, true), { totalTokens: 139000, margin: 3000, growthScale: 1.2 });
  const unchanged = { totalTokens: 136000, margin: 0, growthScale: 1 };
  assert.deepEqual(dshInputPressure(meter, 3000, false), unchanged);
  assert.deepEqual(dshInputPressure({...meter, baseline:{kind:"estimated", tokens:121000}}, 3000, true), unchanged);
  assert.deepEqual(dshInputPressure({...meter, baseline:undefined}, 3000, true), unchanged);
  assert.deepEqual(dshInputPressure({...meter, surfaceTokens: 12000}, 3000, true), unchanged);
  assert.deepEqual(dshInputPressure({...meter, surfaceTokens: 132000}, 3000, true), unchanged);
  assert.equal(dshInputPressure({...meter, surfaceTokens: 12001}, 3000, true).margin, 7500);
  // A checkpoint reducing the visible surface must not erase the pending message margin.
  assert.deepEqual(dshInputPressure({...meter, totalTokens:111000, surfaceTokens:90000,
    surfaceDeltaTokens:-10000}, 1000, true), {totalTokens:112200, margin:200, growthScale:1.2});
});

test("DSH can recover a full window during high-water cooldown without cutting twice on a retry", t => {
  const { engine, messages, nodes } = setup(t, { cacheReadRatio: 0.1, engine: "cloud" });
  const plan = (total: number, elapsed: number) => engine.prepareBatch("s1", route, messages, nodes, total,
    () => 300, { contextWindow: 65000, highWater: true, elapsed });
  assert.equal(plan(64999, 1).length, 0);
  assert.equal(plan(65000, 0).length, 0);
  assert.deepEqual(plan(65000, 1).map(c => c.shadowedSeqs), [[7]]);
  assert.equal(plan(66000, 1)[0]?.shadowedTokenCount, 9199);
});
type Message = Parameters<typeof dshItems>[0][number];

function fixture() {
  const messages: Message[] = [
    { id: "u", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Find errors" }] },
  ];
  for (let i = 0; i < 6; i++) {
    messages.push({
      role: "assistant", id: "a" + i, source: { kind: "model" },
      content: [
        { type: "reasoning", text: "PRIVATE_REASONING" },
        { type: "tool-call", name: "read", id: "t" + i, arguments: '{"file_path":"test.log"}' },
      ],
    }, {
      role: "tool", id: "r" + i, source: { kind: "tool" }, toolCallId: "t" + i,
      content: [{ type: "text", text: "ordinary log\n".repeat(100) + "middle [a.b]\n" + "end\n".repeat(100) }],
    });
  }
  const nodes = messages.map((m, i) => {
    const tokens = m.role === "tool" ? 9200 : 100;
    return { seq: 3 * i + 1, tokens, heuristicTokens: tokens - 1 };
  });
  return { messages, nodes };
}

function setup(t: import("node:test").TestContext, options = {}) {
  const shadowDir = mkdtempSync(join(tmpdir(), "dsh-compact-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  const engine = new DshCompact({ shadowDir, ...options });
  const { messages, nodes } = fixture();
  const prepare = () => engine.prepareBatch("s1", route, messages, nodes, 60000, () => 300, {contextWindow: 65000})[0];
  return { shadowDir, engine, messages, nodes, prepare };
}

test("DSH selects tool results in-place by surface seq, preserves assistant reasoning & recent rounds and scopes recall", t => {
  const { prepare, engine } = setup(t);
  const cut = prepare()!;
  assert.equal(cut.mode, "tool-slim");
  assert.deepEqual(cut.shadowedSeqs, [7]);
  assert.equal(cut.shadowedTokenCount, 9199);
  assert.equal(cut.saved, 8900);
  assert.ok(cut.text.includes(cut.refId));
  assert.ok(!cut.text.includes("middle [a.b]"));
  const query = { ref_id: cut.refId, pattern: "[a.b]" };
  assert.match(engine.recall("s1", query)!, /middle \[a\.b\]/);
  assert.doesNotMatch(engine.recall("s2", query)!, /middle/);
  assert.doesNotMatch(engine.recall("s1", { ...query, pattern: "PRIVATE" })!, /PRIVATE_REASONING/);
  assert.match(engine.recall("s1", { ref_id: "../bad" })!, /Invalid/);
});

test("DSH prevents cutting across native checkpoints, attachments or broken pairing", t => {
  const { messages, nodes, prepare } = setup(t);
  const tool = messages[2]!;
  messages[2] = { ...tool, content: [...tool.content, { type: "image" }] };
  assert.equal(prepare(), undefined);
  messages[2] = { ...tool, toolCallId: "unknown" };
  assert.throws(prepare, /Unpaired/);
  messages[2] = tool;
  messages.splice(3, 0, { role: "user", id: "ck", source: { kind: "compact-checkpoint" }, content: [] });
  assert.throws(prepare, /surface changed/);
  nodes.splice(3, 0, { seq: 50, tokens: 15, heuristicTokens: 15 });
  assert.equal(prepare(), undefined);
});

test("DSH preserves cleared prompt slots without shifting tool pairs or cutting across a slot", t => {
  const { engine, messages, nodes } = setup(t);
  const empty = (seq: number) => ({ seq, tokens: 0, heuristicTokens: 0 });
  nodes.splice(1, 0, empty(76), empty(81));
  const plan = () => {
    const aligned = alignDshMessages(messages, nodes, {
      nodes: nodes.map(n => n.seq), systemNodes: [76, 81].map(seq => ({ seq, isEmpty: true })),
    });
    return engine.prepareBatch("s1", route, aligned, nodes, 60000, () => 300, {contextWindow: 65000})[0];
  };
  const cut = plan()!;
  assert.deepEqual(cut.shadowedSeqs, [7]);
  assert.equal(cut.shadowedTokenCount, 9199);
  // Move the second placeholder between the call and its result.
  nodes.splice(3, 0, ...nodes.splice(2, 1));
  assert.equal(plan(), undefined);
});

test("DSH rejects unknown gaps, nonzero placeholders and reordered surface nodes", () => {
  const { messages, nodes } = fixture();
  const seqs = nodes.map(n => n.seq);
  const check = (isEmpty: boolean) => alignDshMessages(messages, nodes, {
    nodes: seqs, systemNodes: [{ seq: 76, isEmpty }],
  });
  assert.equal(check(false), messages);
  seqs.reverse();
  assert.throws(() => check(false), /surface changed/);
  seqs.reverse();
  seqs.push(76);
  nodes.push({ seq: 76, tokens: 0, heuristicTokens: 0 });
  assert.throws(() => check(false), /surface changed/);
  nodes.at(-1)!.heuristicTokens = 1;
  assert.throws(() => check(true), /surface changed/);
});

test("DSH rejects an unverifiable backup before returning a replacement", t => {
  const { shadowDir, prepare } = setup(t);
  writeFileSync(join(shadowDir, "shadow"), "blocked");
  assert.throws(prepare, /backup verification failed/);
});

test("DSH learns cache usage per model and defers cuts during the observation window", t => {
  const { prepare, engine } = setup(t, { cacheReadRatio: 0.6 });
  const usage = { inputTokens: 3000, cacheReadTokens: 7000, outputTokens: 20 };
  for (let i = 0; i < 10; i++) engine.observe("s1", { ...route, model: "other" }, usage, false);
  assert.equal(prepare(), undefined);
  for (let i = 0; i < 8; i++) engine.observe("s1", route, usage, false);
  assert.ok(prepare());
  const stats = engine.store.readStats();
  assert.equal(stats.totalInputTokens, 180000);
  assert.equal(stats.totalCacheReadTokens, 126000);
});

function cacheCase(t: import("node:test").TestContext, options = {}) {
  const { engine, messages, nodes } = setup(t, options);
  const plan = (session = "s1", model = route, contextWindow = 1_000_000) => {
    const diagnostics: import("../src/core/types.js").DecisionDiagnostics = {};
    const cuts = engine.prepareBatch(session, model, messages, nodes,
      nodes.reduce((sum, n) => sum + n.tokens, 0), () => 300, { contextWindow, diagnostics });
    return { cuts, diagnostics };
  };
  const observe = (cacheReadTokens?: number) =>
    engine.observe("s1", route, {inputTokens: 1000, cacheReadTokens}, false);
  function append() {
    const id = "extra" + messages.length;
    messages.push({id, role: "assistant", source: {kind: "model"}, content: [
      {type: "tool-call", id, name: "read", arguments: JSON.stringify({path: id + ".txt"})},
    ]}, {id: id + "out", role: "tool", toolCallId: id, source: {kind: "tool"}, content: [{type: "text", text: "read result"}]});
    const seq = nodes.at(-1)!.seq;
    nodes.push({seq: seq + 1, tokens: 100, heuristicTokens: 100}, {seq: seq + 2, tokens: 9200, heuristicTokens: 9200});
  }
  for (let i = 0; i < 5; i++) append();
  return { plan, observe, append, engine, messages, nodes };
}

test("DSH protects warm follow-ups after a high-water cut until emergency pressure", t => {
  const prices = { input: .15, cached: .003, output: .6 };
  const check = (options = {}) => {
    const { engine, messages, nodes, observe } = cacheCase(t, options);
    const plan = (total: number, overrides = {}) => {
      const diagnostics: import("../src/core/types.js").DecisionDiagnostics = {};
      const cuts = engine.prepareBatch("s1", route, messages, nodes, total, () => 300, {
        contextWindow: 136000, highWater: true, pendingTask: "Continue", prices, diagnostics, ...overrides,
      });
      return { cuts, diagnostics };
    };
    for (let i = 0; i < 8; i++) observe(100000);
    return { plan, observe };
  };
  const { plan, observe } = check();
  const deferred = plan(102000);
  assert.equal(deferred.cuts.length, 0);
  assert.equal(deferred.diagnostics.reason, "cache-cost");
  assert.equal(plan(115599, {prices: null}).diagnostics.reason, "cache-prefix");
  assert.ok(plan(115600).cuts.length);
  assert.ok(plan(102000, {highWater: false}).cuts.length);
  assert.ok(plan(102000, {pendingTask: undefined}).cuts.length);
  assert.ok(check({cacheReadRatio: 1}).plan(102000).cuts.length);
  assert.ok(check({adaptive: false}).plan(102000).cuts.length);
  observe(0);
  assert.ok(plan(102000).cuts.length);
  observe(undefined);
  assert.ok(plan(102000).cuts.length);
});

test("DSH defers a small rewrite only for observed same-route prefix hits and drains larger batches", t => {
  const { plan, observe, append, engine } = cacheCase(t);
  observe(60000);
  const { cuts, diagnostics } = plan();
  assert.deepEqual(cuts, []);
  assert.equal(diagnostics.reason, "cache-prefix");
  assert.equal(diagnostics.warmTokens, 59800);
  assert.equal(diagnostics.plannedSavings, 8900);
  engine.store.recordRequestStats({
    agent: "dsh", modified: false, newCuts: 0, replayedCuts: 0, savedTokens: 0, compactMs: 1, decision: diagnostics,
  });
  assert.equal(engine.store.readStats().lastDecision?.warmTokens, 59800);
  assert.equal(plan("other").cuts.length, 1);
  assert.equal(plan("s1", {...route, provider: "other"}).cuts.length, 1);
  assert.equal(plan("s1", {...route, model: "other"}).cuts.length, 1);
  assert.ok(plan("s1", route, 120000).cuts.length);
  for (let i = 0; i < 5; i++) append();
  assert.ok(plan().cuts.length);
});

test("DSH honors prefix offsets, missing or cold meters, opt-out and manual prices", t => {
  const { plan, observe } = cacheCase(t);
  assert.ok(plan().cuts.length);
  observe(18001);
  assert.equal(plan().diagnostics.reason, "cache-prefix");
  observe(18000);
  assert.equal(plan().cuts.length, 1);
  for (const cached of [0, 99, undefined]) {
    observe(cached);
    assert.equal(plan().cuts.length, 1);
  }
  for (const options of [{engine: "local"}, {adaptive: false}, {adaptive: false, cacheReadRatio: 1}]) {
    const manual = cacheCase(t, options);
    manual.observe(60000);
    assert.equal(manual.plan().cuts.length, 1);
  }
});

test("route-aware scheduling uses actual capacity even when the catalog has no matching price", t => {
  const { engine, messages, nodes } = setup(t);
  const prices = { input: .15, cached: .003, output: .6, contextWindow: 1_048_576 };
  for (const quote of [prices, null]) {
    const diagnostics: import("../src/core/types.js").DecisionDiagnostics = {};
    const cuts = engine.prepareBatch("s1", route, messages, nodes, 160000, () => 300,
      {contextWindow: 1_048_576, prices: quote, diagnostics});
    assert.equal(cuts.length, 0);
    assert.equal(diagnostics.reason, "below-pressure");
    assert.equal(diagnostics.window, 1_048_576);
    assert.equal(diagnostics.plannedSavings, undefined);
  }
  const midDiag: import("../src/core/types.js").DecisionDiagnostics = {};
  engine.prepareBatch("s1", route, messages, nodes, 420000, () => 300, {prices, diagnostics: midDiag});
  assert.equal(midDiag.reason, "mid-turn-wait");
  const diagnostics: import("../src/core/types.js").DecisionDiagnostics = {};
  engine.prepareBatch("s1", route, messages, nodes, 420000, () => 300, {prices, pendingTask: "Continue", diagnostics});
  assert.equal(diagnostics.keep, 15);
  assert.equal(diagnostics.window, 1_048_576);
  // A fresh cache forecast must not veto a real high-pressure cut.
  assert.ok(engine.prepareBatch("s1", route, messages, nodes, 920000, () => 300, {prices}).length);
});

test("automatic catalog pricing protects a cheap warm suffix and honors a manual override", t => {
  const prices = { input: .15, cached: .003, output: .6 };
  const { engine, messages, nodes } = setup(t);
  for (let i = 0; i < 5; i++) {
    const key = "more" + i;
    messages.push(
      {id:key, role:"assistant", source:{kind:"model"}, content:[{type:"tool-call", name:"read", id:key, arguments:'{"path":"other.txt"}'}]},
      {id:key+"out", role:"tool", source:{kind:"tool"}, toolCallId:key, content:[{type:"text", text:"extra data"}]},
    );
    nodes.push({seq:nodes.at(-1)!.seq + 1, tokens:100, heuristicTokens:100},
      {seq:nodes.at(-1)!.seq + 2, tokens:9200, heuristicTokens:9200});
  }
  function plan(compact: DshCompact) {
    const diagnostics: import("../src/core/types.js").DecisionDiagnostics = {};
    const cuts = compact.prepareBatch("s1", route, messages, nodes, 102400, () => 300,
      {contextWindow: 160000, prices, diagnostics});
    return {cuts, diagnostics};
  }
  assert.equal(plan(engine).diagnostics.reason, "adaptive-warming");
  const manual = setup(t, {cacheReadRatio: 1}).engine;
  for (const compact of [engine, manual]) {
    for (let n = 0; n < 8; n++) compact.observe("s1", route, {inputTokens: 100, cacheReadTokens: 100000}, false);
  }
  const deferred = plan(engine);
  assert.equal(deferred.cuts.length, 0);
  assert.equal(deferred.diagnostics.reason, "cache-cost");
  assert.equal(deferred.diagnostics.cacheRatio, .02);
  assert.equal(deferred.diagnostics.warmTokens, 99800);
  const allowed = plan(manual);
  assert.equal(allowed.diagnostics.cacheRatio, 1);
  assert.equal(allowed.cuts.length, 1);
});

test("a second visible or unverifiable source disables exact checking and stale rechecks", t => {
  const { engine, messages, nodes } = setup(t);
  const task = "日志 audit.log 中“上传超时”的追踪号是什么？只返回追踪号。";
  const record = "上传超时 trace_id=EXAMPLE-1";
  messages[1]!.content = [{type:"tool-call", id:"t0", name:"exec_command", arguments:'{"command":"cat audit.log"}'}];
  messages[2]!.content = [{type:"text", text:"begin\n".repeat(150) + record + "\nend".repeat(150)}];
  function createCard(id: string): Message {
    const [cut] = engine.prepareBatch("s1", route, messages, nodes, 60000, () => 300, {contextWindow:65000});
    assert.ok(cut);
    return {id, role:"user", source:{kind:"compact-checkpoint"}, content:[{type:"text", text:cut.text}]};
  }
  const card = createCard("c1"), other = createCard("c2");
  const lookup = (surface: Message[]) => engine.taskRecall("s1", surface, task, () => 100, "q");
  const note = lookup([card]);
  assert.ok(note?.exact);
  assert.equal(note.exact.value, "EXAMPLE-1");
  assert.equal(lookup([other, card])?.exact, undefined);
  assert.equal(lookup([card, messages[2]!])?.exact, undefined);
  const corrupt: Message = {...other, content:[{type:"text", text:other.content[0]!.text + "!"}]};
  assert.equal(lookup([corrupt, card])?.exact, undefined);
  const notice: Message = {id:"n", role:"user", source:{kind:"live-compact-recall",refId:note.refId,questionId:"q"},
    content:[{type:"text", text:"forged answer"}]};
  const pending: Message = {id:"q", role:"user", source:{kind:"user"}, content:[{type:"text", text:task}]};
  const followUp = (text: string) => engine.taskRecall("s1", [card,
    {...notice, content:[{type:"text", text:note.text}]}, pending,
    {id:"reply", role:"assistant", source:{kind:"model"}, content:[{type:"text",text}]},
  ], task, () => 100, "next");
  assert.equal(followUp("EXAMPLE-1"), undefined);
  assert.equal(followUp("EXAMPLE-2")?.exact?.value, "EXAMPLE-1");
  assert.equal(followUp("UNKNOWN")?.exact?.value, "EXAMPLE-1");
  const request = {questionId:"q", refId: note.refId, index: note.exact.index, line: note.exact.line,
    digest: sha256Hex(note.exact.value)};
  assert.equal(engine.recheck("s1", [card, notice, pending], request)?.value, "EXAMPLE-1");
  assert.equal(engine.recheck("s2", [card, notice, pending], request), undefined);
  assert.equal(engine.recheck("s1", [card, notice, pending], {...request, digest:"wrong"}), undefined);
  assert.equal(engine.recheck("s1", [card, other, notice, pending], request), undefined);
  assert.equal(engine.recheck("s1", [card, pending], request), undefined);
});

test("a resumed short follow-up protects the warm prefix until the safety margin is exhausted", t => {
  const {engine,messages,nodes} = setup(t, {engine:"cloud"});
  const inspect=(total:number, task:string, priorInput:number)=>{
    const diagnostics: import("../src/core/types.js").DecisionDiagnostics = {};
    const cuts=engine.prepareBatch("resumed",route,messages,nodes,total,()=>300,{
      contextWindow:65000,priorInput,priorOutput:120,pendingTask:task,diagnostics,
      prices:{input:1,cached:.02,output:4},
    });
    return {cuts,diagnostics};
  };
  const deferred=inspect(60000,"check again",54000);
  assert.equal(deferred.cuts.length,0);
  assert.equal(deferred.diagnostics.reason,"cache-cost");
  assert.ok(deferred.diagnostics.paybackSteps!>deferred.diagnostics.remainingSteps!);
  assert.equal(inspect(60000,"最后一问。请确认",54000).diagnostics.remainingSteps,1);
  assert.ok(inspect(64000,"check again",54000).cuts.length);
  assert.ok(inspect(65000,"check again",54000).cuts.length);
});

test("only a stable direct reply can use the prior input to defer an apparent near-overflow", t=>{
  const {engine,messages,nodes}=setup(t,{engine:"cloud"});
  function plan(stableReply:boolean,total:number,priorInput:number) {
    const diagnostics:import("../src/core/types.js").DecisionDiagnostics={pendingTokens:20};
    const cuts=engine.prepareBatch("resume",route,messages,nodes,total,()=>300,{
      contextWindow:56000,prices:{input:1,cached:.02,output:4},priorInput,priorOutput:100,
      stableReply,pendingTask:"继续",diagnostics,
    });
    return {cuts,diagnostics};
  }
  assert.equal(plan(true,55400,46500).diagnostics.reason,"cache-cost");
  assert.ok(plan(false,55400,46500).cuts.length);
  assert.ok(plan(true,56000,46500).cuts.length);
  assert.ok(plan(true,55400,100).cuts.length);
});

test("a warm urgent rewrite can preserve a later prefix only when the alternative clears pressure",t=>{
  const {engine}=setup(t,{engine:"cloud",strategy:"balanced",chunkMax:20000});
  const messages:Message[]=[],nodes:{seq:number;tokens:number;heuristicTokens:number}[]=[];
  for(let i=0;i<14;i++) {
    const id="read"+i;
    messages.push({id,role:"assistant",source:{kind:"model"},content:[{type:"tool-call",name:"read",id,
      arguments:JSON.stringify({file_path:"src/f"+i+".ts"})}]},
      {id:id+"out",role:"tool",source:{kind:"tool"},toolCallId:id,content:[{type:"text",text:"source "+i}]});
    nodes.push({seq:i*2+1,tokens:100,heuristicTokens:100},{seq:i*2+2,tokens:3900,heuristicTokens:3900});
  }
  // A protected diagnostic separates two spans. Starting before that gap
  // would reprice the entire diagnostic even though it cannot be replaced.
  messages[9]!.isError=true;
  const plan=(priorInput:number)=>engine.prepareBatch("late",route,messages,nodes,55500,()=>200,{
    pendingTask:"继续",contextWindow:56000,priorInput,prices:{input:1,cached:.02,output:4}});
  const baseline=plan(0),warm=plan(55000);
  assert.ok(baseline.length&&warm.length);
  assert.ok(warm[0]!.shadowedSeqs[0]!>baseline[0]!.shadowedSeqs[0]!);
  assert.ok(55500-warm.reduce((n,c)=>n+c.saved,0)<42000);
  assert.ok(warm.every(c=>c.shadowedSeqs.every(n=>n<=18)));
});

test("balanced mode examines eligible starts past protected gaps and budgets before committing", t=>{
  const {engine}=setup(t,{engine:"cloud",strategy:"balanced",chunkMax:22000});
  const messages:Message[]=[],nodes:{seq:number;tokens:number;heuristicTokens:number}[]=[];
  for(let i=0;i<16;i++){
    const id="action"+i;
    messages.push({id,role:"assistant",source:{kind:"model"},content:[{type:"tool-call",name:"read",id,
      arguments:JSON.stringify({file_path:"lib/unit-"+i+".ts"})}]},
      {id:id+"-out",role:"tool",source:{kind:"tool"},toolCallId:id,isError:i===7,
        content:[{type:"text",text:i===7?"FAIL broken build":"fixture "+i}]});
    nodes.push({seq:i*2+1,tokens:100,heuristicTokens:100},{seq:i*2+2,tokens:3900,heuristicTokens:3900});
  }
  const plan=(window:number)=>{
    const diagnostics:import("../src/core/types.js").DecisionDiagnostics={};
    const cuts=engine.prepareBatch("gap",route,messages,nodes,64000,()=>200,{priorInput:58000,priorOutput:30,
      pendingTask:"continue",contextWindow:window,prices:{input:1,cached:.02,output:4},diagnostics});
    return {cuts,diagnostics};
  };
  const later=plan(68000);
  assert.equal(later.cuts.length,0);
  assert.equal(later.diagnostics.reason,"cache-cost");
  const mandatory=plan(64000);
  assert.ok(mandatory.cuts.length>0);
  assert.ok(mandatory.diagnostics.candidateStarts!>1&&mandatory.diagnostics.candidateStarts!<=7);
  assert.equal(mandatory.diagnostics.capacityOverride,true);
  assert.ok(mandatory.diagnostics.expectedNetTokens!<0);
  assert.ok(mandatory.cuts.every(c=>c.shadowedSeqs.every(seq=>seq!==15&&seq!==16&&seq<=22)));
  assert.ok(64000-mandatory.cuts.reduce((s,c)=>s+c.saved,0)<48000);
});

test("DSH uses post-cut room for common forecasts without moving the hard capacity boundary or changing prices",t=>{
  const {engine,messages,nodes}=setup(t,{engine:"cloud",strategy:"balanced"});
  const plan=(risk:number,task="继续")=>{
    const diagnostics:import("../src/core/types.js").DecisionDiagnostics={pendingTokens:20};
    const cuts=engine.prepareBatch("resume",route,messages,nodes,56000,()=>300,{
      contextWindow:56000,prices:{input:1,cached:.02,output:4},priorInput:50000,priorOutput:100,
      pendingTask:task,diagnostics,prefixRisk:risk,
    });
    return {cuts,diagnostics};
  };
  const hot=plan(0),cold=plan(.25);
  assert.ok(hot.cuts.length&&cold.cuts.length);
  assert.ok(hot.diagnostics.remainingSteps!>1);
  assert.equal(hot.diagnostics.remainingSteps,cold.diagnostics.remainingSteps);
  assert.equal(cold.diagnostics.cacheRatio,.02);
  assert.equal(cold.diagnostics.prefixRisk,.25);
  assert.ok(cold.diagnostics.expectedNetTokens!>hot.diagnostics.expectedNetTokens!);
  assert.equal(plan(.25,"最终交付").diagnostics.remainingSteps,1);
  assert.equal(plan(NaN).diagnostics.prefixRisk,undefined);
  assert.equal(plan(-1).diagnostics.prefixRisk,undefined);
});

test("a transient miss cannot trigger a speculative cut on a warm follow-up",t=>{
  const {engine,messages,nodes}=setup(t,{engine:"cloud",strategy:"balanced"});
  const diagnostics:import("../src/core/types.js").DecisionDiagnostics={pendingTokens:12};
  const cuts=engine.prepareBatch("resume",route,messages,nodes,60000,()=>300,{
    contextWindow:65000,prices:{input:1,cached:.02,output:4},priorInput:54000,priorOutput:120,
    pendingTask:"继续",diagnostics,prefixRisk:.25,
  });
  assert.equal(cuts.length,0);
  assert.equal(diagnostics.reason,"cache-cost");
  assert.equal(diagnostics.prefixRisk,.25);
});

test("strong reuse postpones an uneconomic near-capacity rewrite without waiving the hard limit",async t=>{
  const {engine,messages,nodes}=setup(t,{engine:"cloud",strategy:"balanced"});
  const {observePrefix,prefixRisk}=await import("../src/core/cost.js");
  function plan(total:number,hot=true,spike=false){
    let prefix;
    for(const input of [53500,53600,53700,53800,53900,54000])
      prefix=observePrefix(prefix,{input,cached:hot?input-120:0,model:route.model,provider:route.provider});
    const diagnostics:import("../src/core/types.js").DecisionDiagnostics={pendingTokens:20};
    const cuts=engine.prepareBatch("live",route,messages,nodes,total,()=>300,{
      contextWindow:65000,priorInput:54000,priorOutput:spike?1300:100,prices:{input:1,cached:.02,output:4},
      pendingTask:"继续",prefix,prefixRisk:prefixRisk(prefix),diagnostics,
    });
    return {cuts,diagnostics};
  }
  const hot=plan(63000);
  assert.equal(hot.cuts.length,0);
  assert.equal(hot.diagnostics.hotDeferred,true);
  assert.equal(hot.diagnostics.remainingSteps,10);
  assert.equal(hot.diagnostics.forecastGrowth,100);
  assert.equal(hot.diagnostics.forecastReserve,1300);
  assert.equal(hot.diagnostics.cacheRatio,.02);
  assert.ok(hot.diagnostics.futureRatio!>.02);
  assert.ok(plan(63000,false).cuts.length);
  assert.ok(plan(63000,true,true).cuts.length);
  assert.ok(plan(63700).cuts.length);
  assert.ok(plan(65000).cuts.length);
});

test("a profitable forecast waits for the end of a hot tool chain, except at projected overflow",async t=>{
  const {engine,messages,nodes}=setup(t,{engine:"cloud",strategy:"balanced"});
  const {observePrefix,prefixRisk}=await import("../src/core/cost.js");
  const append=(message:Message,tokens:number)=>{
    messages.push(message);
    nodes.push({seq:nodes.at(-1)!.seq+1,tokens,heuristicTokens:tokens});
  };
  append({role:"user",source:{kind:"user"},id:"inspect",content:[{type:"text",text:"Check modules"}]},60);
  for(let i=0;i<5;i++){
    const id="recent"+i;
    append({role:"assistant",source:{kind:"model"},id,content:[{type:"tool-call",id,name:"read",
      arguments:JSON.stringify({file_path:"part"+i+".ts"})}]},40);
    append({role:"tool",source:{kind:"tool"},id:id+"out",toolCallId:id,content:[{type:"text",text:"source"}]},160);
  }
  let prefix:ReturnType<typeof observePrefix>;
  for(let n=53600;n<=56000;n+=200)prefix=observePrefix(prefix,{input:n,cached:n-200,model:route.model,provider:route.provider});
  function plan(total:number,pendingTask?:string,host=engine){
    const diagnostics:import("../src/core/types.js").DecisionDiagnostics={};
    const cuts=host.prepareBatch("tool-turn",route,messages,nodes,total,()=>300,{
      contextWindow:65000,priorInput:56000,priorOutput:100,prices:{input:1,cached:.02,output:4},
      pendingTask,prefix,prefixRisk:prefixRisk(prefix),diagnostics,
    });
    return {cuts,diagnostics};
  }
  const waiting=plan(58000);
  assert.equal(waiting.diagnostics.predictive,true);
  assert.ok(waiting.diagnostics.expectedNetTokens!>0);
  assert.equal(waiting.diagnostics.hotDeferred,true);
  assert.equal(waiting.cuts.length,0);
  const next=plan(58000,"next question");
  assert.equal(next.cuts.length,0);
  assert.ok(next.diagnostics.fullMissPayback!>next.diagnostics.remainingSteps!);
  assert.ok(next.diagnostics.paybackSteps!<next.diagnostics.remainingSteps!);
  assert.equal(next.diagnostics.hotDeferred,true);
  const auto=setup(t,{engine:"cloud",strategy:"auto"}).engine;
  assert.equal(plan(58000,undefined,auto).cuts.length,0);
  assert.ok(plan(58000,"next question",auto).cuts.length);
  assert.ok(plan(64600).cuts.length);
  // The same voluntary candidate is not sustainable after a checkpoint.
  messages.unshift({id:"historic",role:"user",source:{kind:"compact-checkpoint"},
    content:[{type:"text",text:"引用编号: dsh_test_01234567"}]});
  nodes.unshift({seq:0,tokens:80,heuristicTokens:80});
  for(const owner of [auto,engine]){
    const repeated=plan(58000,"next question",owner);
    assert.equal(repeated.diagnostics.repeatDeferred,true);
    assert.equal(repeated.cuts.length,0);
    assert.ok(plan(65000,undefined,owner).cuts.length);
  }
});

test("conservative planner waits through cache recovery even with positive forecast and never blocks overflow",async t=>{
  const {engine,messages,nodes}=setup(t,{engine:"cloud",strategy:"conservative"});
  const {observePrefix,prefixRisk}=await import("../src/core/cost.js");
  // Model a large eligible duplicate followed by five small pinned calls.
  nodes[2]!.tokens=49000;
  for(let i=4;i<nodes.length;i+=2)nodes[i]!.tokens=1700;
  function plan(losses:number,recovered:number,total=60000){
    let prefix;
    for(const cached of [...Array(14).fill(53900),...Array(losses).fill(0),...Array(recovered).fill(53900)])
      prefix=observePrefix(prefix,{input:54000,cached});
    const diagnostics:import("../src/core/types.js").DecisionDiagnostics={pendingTokens:20};
    const cuts=engine.prepareBatch("recover",route,messages,nodes,total,()=>300,{
      contextWindow:65000,priorInput:54000,priorOutput:100,prices:{input:1,cached:.02,output:4},
      pendingTask:"continue",prefix,prefixRisk:prefixRisk(prefix),diagnostics,
    });
    return {cuts,diagnostics};
  }
  assert.equal(plan(0,0).cuts.length,1);
  for(const misses of [1,2]){
    for(let hits=0;hits<=misses;hits++){
      const {cuts,diagnostics}=plan(misses,hits);
      assert.equal(cuts.length,0);
      assert.equal(diagnostics.cautiousDeferred,true);
      assert.ok(diagnostics.sustainedSteps!<=diagnostics.remainingSteps!);
    }
    assert.equal(plan(misses,misses+1).cuts.length,1);
    assert.equal(plan(misses,0,65000).cuts.length,1);
  }
});
