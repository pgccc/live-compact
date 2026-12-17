import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dshItems } from "../src/adapters/dsh.js";
import { resolveConfig } from "../src/core/config.js";
import { maySchedule, planBatch, pressure, schedule } from "../src/core/continuity.js";
import { LiveCompactEngine } from "../src/core/engine.js";

const cfg = resolveConfig({}, {});

// Use host-metered prices so the boundary cases don't depend on a tokenizer.
function history(...sizes: number[]) {
  const messages: Parameters<typeof dshItems>[0][number][] = [];
  const nodes: Parameters<typeof dshItems>[1][number][] = [];
  for (const [i, size] of sizes.entries()) {
    const id = String(i);
    messages.push({
      role: "assistant", id: "a" + id, source: { kind: "model" },
      content: [{ type: "tool-call", name: "read", id, arguments: JSON.stringify({ path: "file" + i }) }],
    }, {
      role: "tool", id: "t" + id, source: { kind: "tool" }, toolCallId: id,
      content: [{ type: "text", text: ("data " + i + "\n").repeat(40) }],
    });
    nodes.push({ seq: 2 * i, tokens: 50, heuristicTokens: 50 },
      { seq: 2 * i + 1, tokens: size - 50, heuristicTokens: size - 50 });
  }
  return dshItems(messages, nodes);
}

test("growth uses the median of complete rounds in this task and survives retries without learning twice", () => {
  const items = history(1000, 2000, 50000, 1800);
  const evaluate = () => schedule(cfg, 60000, 100000, 4, false, items);
  const first = evaluate();
  assert.deepEqual(evaluate(), first);
  assert.equal(first.diagnostics.growth, 2000);
  assert.equal(first.diagnostics.projected, 66000);
  assert.equal(first.diagnostics.reason, "cooldown");
  assert.equal(first.diagnostics.cooldownRemaining, 6);
  items[3]!.isGenuineUserBoundary = true;
  assert.equal(evaluate().diagnostics.growth, 0);
  items[3]!.isGenuineUserBoundary = false;
  items[3]!.isCheckpoint = true;
  assert.equal(evaluate().diagnostics.growth, 0);
  items[3]!.isCheckpoint = false;
  items.pop(); // Last call is still awaiting a result.
  assert.equal(evaluate().diagnostics.growth, 2000);
  items[5]!.balancedAfter = false;
  assert.equal(evaluate().diagnostics.growth, 0);
});

test("fast growth advances a batch while keeping real occupancy protections and all hard gates", () => {
  const items = history(30000, 31000, 30000);
  const at = (elapsed: number) => schedule(cfg, 153600, 256000, elapsed, false, items);
  assert.equal(at(1).diagnostics.reason, "cooldown");
  const { policy, diagnostics } = at(2);
  assert.ok(policy && diagnostics.predictive);
  assert.equal(policy.keep, 10);
  assert.equal(policy.minimum, cfg.batchMinSavings);
  assert.equal(policy.high, true);
  assert.equal(diagnostics.projected, 243600);
  assert.equal(policy.target, 102800);
  assert.equal(schedule({ ...cfg, keepRounds: 18 }, 153600, 256000, 2, false, items).policy?.keep, 18);
  assert.equal(schedule(cfg, 153600, 256000, 2, false, history(29000, 29000, 29000)).policy, undefined);
  for (const [total, reason] of [[100, "below-min-tokens"], [60000, "below-pressure"],
    [200000, "above-stop-line"], [NaN, "invalid-total"]] as const) {
    const limited = { ...cfg, contextWindow: 256000, stopTokens: 200000 };
    assert.equal(maySchedule(limited, total, 100000), false);
    assert.equal(schedule(limited, total, 100000, 10, false, items).diagnostics.reason, reason);
  }
});

test("sustained high pressure only shortens cooldown for an impending overflow", () => {
  const at = (total: number, elapsed: number) =>
    schedule(cfg, total, 100000, elapsed, true, history(8000, 7900, 8100));
  assert.equal(at(74000, 10).diagnostics.reason, "high-water-wait");
  assert.equal(at(75000, 5).diagnostics.reason, "cooldown");
  assert.equal(at(76000, 4).diagnostics.reason, "cooldown");
  assert.equal(at(76000, 5).policy?.keep, 8);
  assert.equal(at(85000, 5).policy?.keep, 5);
  assert.equal(at(100000, 5).diagnostics.reason, "cooldown");
  assert.equal(at(100000, 10).policy?.keep, 5);
});

test("missing samples and explicit opt-out preserve the static policy", () => {
  const disabled = resolveConfig({}, { LIVE_COMPACT_PREDICTIVE: "false" });
  assert.equal(disabled.predictive, false);
  assert.equal(resolveConfig({ predictive: true }, { LIVE_COMPACT_PREDICTIVE: "false" }).predictive, true);
  for (const total of [40000, 60000, 75000, 85000]) {
    for (const elapsed of [2, 10]) {
      const expected = pressure(cfg, total, 100000, elapsed);
      assert.deepEqual(schedule(cfg, total, 100000, elapsed, false, history(12000, 12000)).policy, expected);
      assert.deepEqual(schedule(disabled, total, 100000, elapsed, false, history(12000, 12000, 12000)).policy, expected);
    }
  }
});

test("larger target adjusts batch size while evidence, tail and the explicit card cap survive", () => {
  const items = history(13000, 13000, 13000, 13000, ...Array(7).fill(1000), 13000, 13000, 13000);
  items[3]!.isError = true;
  const run = (predictive: boolean, maxCutsPerTurn: number) => {
    const options = { ...cfg, predictive, maxCutsPerTurn, chunkMax: 15000 };
    const { policy, diagnostics } = schedule(options, 100000, 160000, Infinity, false, items);
    assert.ok(policy);
    const cuts = planBatch(items, options, policy, () => 300, "dsh", false, undefined, diagnostics);
    return { ranges: cuts.map(c => [c.start, c.end]), diagnostics };
  };
  assert.deepEqual(run(false, 3).ranges, [[0, 1]]);
  assert.deepEqual(run(true, 3).ranges, [[0, 1], [4, 5], [6, 7]]);
  const capped = run(true, 2);
  assert.deepEqual(capped.ranges, [[0, 1], [4, 5]]);
  assert.equal(capped.diagnostics.protectedTokens, 59000);
  assert.equal(capped.diagnostics.eligibleTokens, 39000);
  assert.equal(capped.diagnostics.plannedSavings, 25400);
  assert.equal(capped.diagnostics.reason, undefined);
});

test("selection explains empty plans without exposing evidence", () => {
  const inspect = (size: number, total = 60000, error = false) => {
    const items = history(...(size ? [size] : []), ...Array(total < 60000 ? 15 : 10).fill(1000));
    if (error) items[1]!.isError = true;
    const { policy, diagnostics } = schedule(cfg, total, 100000, Infinity, false, items);
    assert.ok(policy);
    assert.deepEqual(planBatch(items, cfg, policy, () => 300, "dsh", false, undefined, diagnostics), []);
    assert.doesNotMatch(JSON.stringify(diagnostics), /file0|data 0/);
    return diagnostics;
  };
  assert.equal(inspect(0).reason, "recent-rounds");
  assert.equal(inspect(12000, 60000, true).reason, "protected-evidence");
  assert.equal(inspect(8000).reason, "insufficient-savings");
  assert.equal(inspect(8000).plannedSavings, 7700);
  assert.equal(inspect(32001).reason, "chunk-limit");
  assert.equal(inspect(9000, 50000).reason, "large-only");
  const { policy, diagnostics } = schedule(cfg, 60000, 100000);
  assert.ok(policy);
  assert.deepEqual(planBatch([], cfg, policy, () => 300, "cut", false, undefined, diagnostics), []);
  assert.equal(diagnostics.reason, "no-complete-rounds");
});

test("Responses derives the forecast after replay and cannot break cooldown twice on identical history", t => {
  const shadowDir = mkdtempSync(join(tmpdir(), "predictive-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  const engine = (predictive = true) => new LiveCompactEngine({ shadowDir, predictive, engine: "local" }, {});
  const meta = { protocol: "responses" as const, contextWindow: 160000, sessionHint: "growing" };
  const input: Record<string, unknown>[] = [{ role: "user", content: "Inspect logs" }];
  const append = (id: number, chars: number) => input.push(
    { type: "function_call", name: "read", arguments: JSON.stringify({ path: "source" + id }), call_id: String(id) },
    { type: "function_call_output", call_id: String(id), output: "x".repeat(chars) },
  );
  for (let i = 0; i < 16; i++) append(i, 26800);
  const first = engine().processRequest({ input }, meta);
  assert.ok(first.newCuts > 0);
  append(16, 68000);
  append(17, 68000);
  const fixed = engine(false).processRequest({ input }, meta);
  assert.equal(fixed.newCuts, 0);
  assert.equal(fixed.decision?.reason, "cooldown");
  const forecast = engine().processRequest({ input }, meta);
  assert.equal(forecast.replayedCuts, first.newCuts);
  assert.equal(forecast.decision?.total, fixed.totalTokensAfter);
  assert.equal(forecast.decision?.predictive, true);
  assert.ok(forecast.newCuts > 0);
  const retry = engine().processRequest({ input }, meta);
  assert.equal(retry.newCuts, 0);
  assert.deepEqual(retry.body, forecast.body);
});

test("high pressure repacks a full batch by net savings, preserving the oldest range and protected tail", () => {
  const opts = {...cfg,chunkMax:10000, maxCutsPerTurn:3};
  const items = history(6000,6000,6000,10000,9900,9700,...Array(8).fill(9500));
  items[7]!.isError = true;
  const {policy, diagnostics} = schedule(opts,83000,100000,Infinity,false,items);
  assert.ok(policy?.high);
  const cuts = planBatch(items,opts,policy,() => 300,"dsh",false,undefined,diagnostics);
  assert.deepEqual(cuts.map(c=>c.start),[0,8,10]);
  assert.equal(diagnostics.plannedSavings,6000+9900+9700-900);
  assert.ok(diagnostics.total-diagnostics.plannedSavings < 75000);
  const expensive = planBatch(items,opts,policy,text=>text.includes("file4")?5500:300,"dsh");
  assert.ok(!expensive.some(c=>c.start===8));
  const capped = planBatch(items,{...opts,maxCutsPerTurn:1},policy,()=>300,"dsh");
  assert.deepEqual(capped.map(c=>c.start),[8]);
});

test("an already sufficient high-pressure batch does not skip later checkpoints for marginal gains", () => {
  const opts = {...cfg,chunkMax:10000,predictive:false};
  const items = history(6000,6000,6000,9900,9500,...Array(8).fill(1100));
  const {policy} = schedule(opts,79000,100000,Infinity,false,items);
  assert.ok(policy?.high);
  const cuts = planBatch(items,opts,policy,()=>300,"dsh");
  assert.deepEqual(cuts.map(c=>c.start),[0,2,4]);
});
