import { test } from "node:test";
import assert from "node:assert/strict";
import { workCase, workMetrics, compareWork } from "./work-case.mjs";

test("maintenance tasks separate behavior, cross-turn constraints and patch order", () => {
  const task = workCase("d3", { name: "d3", version: "7.9.0" }, "review");
  const diagnosis = { fn: "bisectCenter", result: [0, 1, 1, 2, 2] };
  const patch = [{ op: "test", path: "/version", value: "7.9.0" },
    { op: "replace", path: "/version", value: "7.9.1" }];
  const turn = (body, actions = []) => ({ text: JSON.stringify({ticket:"review", ...body}), actions });
  assert.ok(task.score([turn(diagnosis), turn({patch})]).every(s => s.done));
  const invalid = task.score([turn({...diagnosis, ticket:"other"}), turn({patch}, ["cat package.json"])]);
  assert.ok(invalid.every(s => s.correct && !s.constraints && !s.done));
  assert.ok(task.score([{text:"broken",actions:[]}, turn({patch:patch.slice().reverse()})]).every(s => !s.correct));
});

test("task metrics keep failed reads and recall calls separate and price cached inputs once", () => {
  const command = {text:"cat package.json", failed:false};
  const failed = {...command, failed:true};
  const result = workMetrics({ turns:[{commands:[command,failed,command,failed],recalls:[false,true]}],
    requests:[{input:100,cached:80,output:5,write:0,newCuts:1,evidenceTokens:13}],
    prices:{prompt:1,input_cache_read:.5,completion:2}, nativeCompactions:1, scores:[] });
  assert.equal(result.estimatedUSD, 70);
  assert.equal(result.repeatedFailures, 1);
  assert.equal(result.repeatedReads, 1);
  assert.equal(result.successfulRecalls, 1);
  assert.equal(result.recallCalls, 2);
});

test("work report preserves a cost increase and withholds savings when no cuts or tasks failed", () => {
  const off = { costUSD:{uncached:2, cached:1, output:1}, estimatedUSD:4, scores:[{done:true}], cuts:0 };
  const auto = { ...off, cuts:1, costUSD:{uncached:4, cached:0, output:1}, estimatedUSD:5 };
  assert.equal(compareWork(off,auto).estimatedSavingsUSD, -1);
  assert.deepEqual(compareWork(off,auto).byComponentUSD, {uncached:-2,cached:1,output:0});
  assert.equal(compareWork(off,{...auto,cuts:0}).estimatedSavingsUSD, null);
  assert.equal(compareWork(off,{...auto,scores:[{done:false}]}).estimatedSavingsUSD, null);
});
