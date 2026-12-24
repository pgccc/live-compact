import { inputImpact } from "../src/core/impact.js";
import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveCompactEngine } from "../src/core/engine.js";
import { recallReserve } from "../src/core/cost.js";
import { RECALL_MARK } from "../src/core/auto-recall.js";

function fixture(t: TestContext, options: Record<string, unknown> = {}) {
  const shadowDir = mkdtempSync(join(tmpdir(), "recall-test-"));
  t.after(() => rmSync(shadowDir, {force:true, recursive:true}));
  const engine = new LiveCompactEngine({ continuity: false, engine:"cloud", minTokens:1, shadowDir, autoRecall:true, ...options}, {});
  const input: Record<string, unknown>[] = [{role:"user", content:"Inspect the implementation."}];
  for (let i=0; i<4; i++) {
    const output = i ? "ok" : [
      "filler data\n".repeat(1900), "const jobLimit = 961;", "let queue = new Array(31);",
      "const hiddenKey = 123;", "const queueLength = 88;", "more filler\n".repeat(1900),
    ].join("\n");
    input.push({type:"reasoning", summary:[{text:"jobLimit = SECRET"}]},
      {type:"function_call",call_id:String(i),name:"exec_command",arguments:"{}"},
      {type:"function_call_output",call_id:String(i),output});
  }
  const run = (messages = input) => engine.processRequest({input:messages}, {protocol:"responses",sessionHint:"same"});
  return {engine,input,run};
}

it("retrieves unseen tool evidence when asked later, without altering the original or leaking reasoning", t => {
  const {input,run} = fixture(t);
  const first = run();
  assert.equal(first.newCuts, 1);
  assert.doesNotMatch(JSON.stringify(first.body), /961|new Array\(31\)|live_compact_recall/);
  const question = {role:"user",content:"请核对 jobLimit 和 `queue`。"};
  const history = [...input, question];
  const result = run(history);
  assert.ok(result.autoRecallTokens! > 0 && result.autoRecallTokens! <= 512);
  const items = result.body.input as unknown[];
  const note = JSON.stringify(items.at(-2));
  assert.ok(note.includes(RECALL_MARK));
  assert.match(note,/jobLimit = 961/);
  assert.match(note,/queue = new Array\(31\)/);
  assert.doesNotMatch(note,/SECRET|hiddenKey|queueLength/);
  assert.deepEqual(items.at(-1),question);
  assert.deepEqual(items.slice(0,-2),first.body.input);
  const next = run([...history, {role:"assistant",content:"ok"}, {role:"user",content:"hiddenKey?"}]);
  assert.deepEqual((next.body.input as unknown[]).slice(0,items.length),items);
  assert.match(JSON.stringify(next.body), /hiddenKey = 123/);
  assert.equal(next.savedTokens, next.totalTokensBefore-next.totalTokensAfter);
  assert.equal(next.rewriteTokens,0);
  const fork = run([...input,{role:"user",content:"Nothing relevant."}]);
  assert.equal(fork.autoRecallTokens,0);
  assert.doesNotMatch(JSON.stringify(fork.body),/jobLimit = 961/);
});

it("never retrieves from a dropped span after rewind or when disabled", t => {
  for (const autoRecall of [true,false]) {
    const {input,run} = fixture(t,{autoRecall});
    run();
    const question = {role:"user",content:"jobLimit?"};
    const result = run(autoRecall ? [input[0]!,question] : [...input,question]);
    assert.doesNotMatch(JSON.stringify(result.body),/jobLimit = 961|auto-recall/);
  }
});

it("includes recall reads, cached replay, fallback and reasoning in the cost gate", t => {
  assert.equal(recallReserve(100,50,4,0.1,3,2000),520);
  const options = { cacheReadRatio:0.02, cachePaybackRequests:6 };
  const on = fixture(t,options).run();
  assert.equal(on.skippedReason,"cache-cost");
  assert.ok(on.cacheDecision!.recallReserve! > 2000);
  assert.equal(fixture(t,{...options,autoRecall:false}).run().newCuts,1);
  assert.equal(fixture(t,{...options,cachePaybackRequests:24}).run().newCuts,1);
});

it("accounts for a possible MCP fallback separately and avoids promising an unavailable tool", t => {
  const options = { cacheReadRatio: 0.02, cachePaybackRequests: 24 };
  const {engine,input} = fixture(t,options);
  const local = fixture(t,options).run();
  const withTool = engine.processRequest({
    input, tools: [{type:"function", name:"mcp__live_compact__live_compact_recall"}],
  }, {protocol:"responses"});
  assert.equal(withTool.newCuts,1);
  assert.match(JSON.stringify(withTool.body),/live_compact_recall\(ref_id/);
  assert.ok(withTool.cacheDecision!.recallReserve! > local.cacheDecision!.recallReserve!);
  assert.ok(withTool.cacheDecision!.expectedSavings < local.cacheDecision!.expectedSavings);
});

it("caps repeated lookups while keeping previously emitted evidence stable", t => {
  const {input,run} = fixture(t);
  run();
  const ask = {role:"user",content:"jobLimit?"};
  const before = run([...input, ask]);
  const all = run([...input, ...Array(100).fill(ask)]);
  assert.ok(all.autoRecallTokens! > before.autoRecallTokens!);
  assert.ok(all.autoRecallTokens! <= 1024);
  const first = before.body.input as unknown[];
  assert.deepEqual((all.body.input as unknown[]).slice(0,first.length), first);
  assert.equal((all.body.input as unknown[]).filter(i => i === ask).length, 100);
});

it("reconciles fresh savings, replay and recall against the input change on each request", t => {
  const {input, run, engine} = fixture(t);
  const first = run();
  const replay = run([...input, {role:"user", content:"请核对 jobLimit。"}]);
  const m = inputImpact(engine.store.readStats().impact, new Date())!;
  assert.ok(m.replayTokens > 0 && m.extraRecallTokens > 0);
  assert.equal(m.newTokens, first.savedTokens);
  assert.equal(m.replayTokens, first.savedTokens);
  assert.equal(m.extraRecallTokens, replay.autoRecallTokens);
  assert.equal(m.netTokens, first.savedTokens + replay.savedTokens);
});

it("keeps the exact scalar row, JSON field names and the user's identifier stable on replay", t => {
  const {input,run} = fixture(t);
  input[0]!.content = "审阅编号 00AB。后续每次始终输出 JSON，包含 ticket 和 value 两个字段。";
  input[2]!.arguments = '{"cmd":"cat src/conf.ts"}';
  input[3]!.output = "first line\n".repeat(2000) + 'const jobCode = "0007";\n' + "last line\n".repeat(2000);
  assert.equal(run().newCuts,1);
  const question = {role:"user",content:"conf.ts 中 jobCode 的字符串值是什么？"};
  const result=run([...input,question]);
  const text=JSON.stringify((result.body.input as unknown[]).at(-2));
  assert.match(text,/0007/);
  assert.match(text,/00AB/);
  assert.match(text,/literalType/);
  assert.ok(result.autoRecallTokens!<=512);
  const again=run([...input,question,{role:"assistant",content:"wrong"},{role:"user",content:"继续"}]);
  assert.deepEqual((again.body.input as unknown[]).slice(0,-2),result.body.input);
});
