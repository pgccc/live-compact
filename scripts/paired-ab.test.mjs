import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkReplay, report, schedule } from "./paired-ab.mjs";
import { fixture, postCutFixture, projects, reviewTurns, probeTypes } from "./paired-fixture.mjs";
import { runSession } from "./paired-session.mjs";

function scratch(t) {
  mkdirSync(".build", { recursive: true });
  const dir = mkdtempSync(".build/paired-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the schedule counterbalances arm order both within and across rounds", () => {
  const plan = schedule(2);
  assert.equal(plan.length, projects.length * 4);
  for (const project of projects) {
    const order = plan.filter(s => s.p === project).map(s => s.arm).join("");
    assert.match(order, /^(ABBA|BAAB)$/);
  }
  for (const round of [1, 2]) {
    const leading = plan.filter(s => s.round === round).filter((_, i) => i % 2 === 0);
    assert.equal(leading.filter(s => s.arm === "A").length, projects.length / 2);
  }
  for (const n of [NaN, 0, 1.3]) assert.throws(() => schedule(n), /Invalid/);
});

test("replay refuses to continue a shifted, rescored or changed session", () => {
  const info = { sid: "final1-gin-A", turn: 8, historyHash: "abc", expected: "id" };
  const previous = { ...info, answer: "id", score: { done: true } };
  const evaluate = a => ({ done: a === info.expected });
  assert.equal(checkReplay(previous, info, evaluate), previous);
  for (const [key, value] of [["historyHash", "def"], ["turn", 9], ["expected", "other"]]) {
    assert.throws(() => checkReplay(previous, { ...info, [key]: value }, evaluate));
  }
  assert.throws(() => checkReplay(previous, info, () => ({ done: false })), /Scoring/);
});

test("offline report excludes failed calls and checks model metadata", t => {
  const dir = scratch(t);
  const write = (file, obj) => writeFileSync(join(dir, file), JSON.stringify(obj) + "\n");
  write("model.json", { id: "local/model" });
  write("requests.jsonl", { error: "Error", status: 429 });
  assert.equal(report(dir).excluded.failedRequests, 1);
  write("requests.jsonl", { model: "another/model" });
  assert.throws(() => report(dir), /Wrong model/);
});

const { LIVE_COMPACT_PAIRED_CORPUS: corpus, LIVE_COMPACT_PAIRED_ENGINE: bundle } = process.env;
test("two offline DSH sessions reproduce all messages and scores despite random card IDs",
  { skip: !(corpus && bundle) }, async t => {
    const { pathToFileURL } = await import("node:url");
    const engine = await import(pathToFileURL(bundle));
    const { estimateTextTokens } = await import("../src/core/tokens.ts");
    const data = fixture("lodash", 1, corpus);
    const rows = [];
    for (let i = 0; i < 2; i++) {
      let turns = 0;
      await runSession({
        p: "lodash", round: 1, arm: "A", engine, estimateTextTokens, shadowDir: scratch(t),
        model: { id: "offline/dry", context_length: 1048576 }, data, seed: "repeat",
      }, (info, history, evaluate) => {
        turns++;
        assert.equal(info.turn, turns);
        if (info.type !== "review") assert.equal(history.at(-1).content, info.query);
        if (i) return checkReplay(rows[turns - 1], info, evaluate);
        const row = { ...info, answer: "", score: evaluate("") };
        rows.push(row);
        return row;
      });
      assert.equal(turns, reviewTurns + probeTypes.length);
    }
    assert.ok(rows.some(r => r.events.some(e => e.cuts > 0)));
    assert.ok(rows.some(r => r.events.some(e => e.notice > 0)));
  });

test("ABC reverses each pair of rounds and rotates all six arm permutations per project", () => {
  const plan = schedule(6, true);
  assert.equal(plan.length, projects.length * 6 * 3);
  for (const project of projects) {
    const orders = Object.values(Object.groupBy(plan.filter(s => s.p === project), s => s.round))
      .map(group => group.map(s => s.arm));
    assert.equal(new Set(orders.map(group => group.join(""))).size, 6);
    for (let i = 0; i < orders.length; i += 2) {
      assert.equal(orders[i].toSorted().join(""), "ABC");
      assert.deepEqual(orders[i].toReversed(), orders[i + 1]);
    }
  }
});

test("ABC report honors its manifest even when interrupted before C", t => {
  const dir = scratch(t);
  const model = { id: "local/test" };
  writeFileSync(join(dir, "model.json"), JSON.stringify(model));
  writeFileSync(join(dir, "run.json"), JSON.stringify({ run: { A: "off", B: "b", C: "c", model } }));
  const review = arm => JSON.stringify({
    p: "gin", arm, sid: "final1-gin-" + arm, turn: 1, model: model.id, answer: "",
    type: "review", key: "batch0", events: [{ cuts: 0, notice: 0 }],
  });
  writeFileSync(join(dir, "requests.jsonl"), ["A", "B"].map(review).join("\n"));
  const incomplete = report(dir);
  assert.equal(incomplete.excluded.unpaired, 2);
  assert.equal(incomplete.overall.pairedRequests, 0);
  assert.equal(incomplete.overall.C.accuracy.rate, null);
  writeFileSync(join(dir, "requests.jsonl"), ["C", "A", "B"].map(review).join("\n"));
  assert.equal(report(dir).overall.pairedRequests, 1);
  writeFileSync(join(dir, "model.json"), JSON.stringify({ ...model, context_length: 9 }));
  assert.throws(() => report(dir), /Model metadata/);
});

test("ABC A never invokes the engine, B retains legacy inputs and C gets exact catalog prices or null",
  { skip: !(corpus && bundle) }, async t => {
    const { pathToFileURL } = await import("node:url");
    const real = await import(pathToFileURL(bundle));
    const { estimateTextTokens } = await import("../src/core/tokens.ts");
    const data = fixture("gin", 1, corpus);
    const pricing = { prompt: "0.1", input_cache_read: "0.002", completion: "0.4" };
    for (const [arm, catalog] of [["A", pricing], ["B", pricing], ["C", pricing], ["C", null]]) {
      let decisions = 0, requests = 0;
      class Inspect extends real.DshCompact {
        constructor(options) {
          assert.notEqual(arm, "A");
          super(options);
        }
        prepareBatch(...args) {
          decisions++;
          const state = args.at(-1);
          if (arm === "B") assert.ok(!Object.hasOwn(state, "prices"));
          else assert.deepEqual(state.prices, catalog ? { input: .1, cached: .002, output: .4 } : null);
          return super.prepareBatch(...args);
        }
      }
      await runSession({
        p: "gin", round: 1, arm, abc: true, engine: { ...real, DshCompact: Inspect },
        estimateTextTokens, shadowDir: scratch(t), data, seed: "abc",
        model: { id: "offline/dry", context_length: 1048576, pricing: catalog },
      }, (info, history) => {
        requests++;
        if (arm === "A") {
          assert.ok(info.events.every(e => e.reason === "disabled" && !e.notice && !e.cuts && !e.embedded));
          if (info.type !== "review") assert.equal(history.filter(m => m.role === "tool").length, data.tools.length);
        }
        return { answer: "" };
      });
      assert.equal(requests, reviewTurns + probeTypes.length);
      assert.equal(decisions, arm === "A" ? 0 : reviewTurns * 6 + probeTypes.length);
    }
  });

test("post-cut histories remove original tool results, bill both engines and isolate local answers",
  { skip: !(corpus && bundle) }, async t => {
    const { pathToFileURL } = await import("node:url");
    const real = await import(pathToFileURL(bundle));
    const { estimateTextTokens } = await import("../src/core/tokens.ts");
    const data = postCutFixture("lodash", 1, corpus);
    assert.equal(data.tools.length, 52);
    assert.deepEqual(data.batches.map(rows => rows.length), [4, 4, 11, 11, 11, 11]);
    const pricing = {prompt:"0.15", input_cache_read:"0.003", completion:"0.60"};
    for (const arm of ["B", "C"]) {
      class Inspect extends real.DshCompact {
        prepareBatch(...args) {
          assert.equal(args.at(-1).prices.cached, .003);
          return super.prepareBatch(...args);
        }
        localAnswer(...args) {
          assert.equal(arm, "C");
          const answer = super.localAnswer(...args);
          return answer && { ...answer, value: "LOCAL_RESULT_FOR_EXPORT" };
        }
      }
      let checked = false;
      await runSession({
        p: "lodash", round: 1, arm, abc: true, data, seed: "verify",
        engine: { ...real, DshCompact: Inspect }, estimateTextTokens, shadowDir: scratch(t),
        model: { id: "offline/dry", context_length: 860000, pricing },
      }, (info, history) => {
        if (info.type === "logEN") {
          assert.equal(info.archived, true);
          assert.deepEqual(info.original, [[2]]);
          assert.ok(info.removedTools.includes(2));
          assert.deepEqual(info.early, [[]]);
          assert.equal(info.events.at(-1).local?.value, arm === "C" ? "LOCAL_RESULT_FOR_EXPORT" : undefined);
          assert.equal(history.filter(m => m.role === "tool").length + info.removedTools.length, 52);
          assert.ok(!history.some(m => m.content?.includes("LOCAL_RESULT_FOR_EXPORT")));
          checked = true;
        }
        return { answer: "" };
      });
      assert.ok(checked);
    }
  });
