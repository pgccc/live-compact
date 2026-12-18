import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewTurns, scenario } from "./paired-fixture.mjs";
import { summarize } from "./paired-metrics.mjs";

const idle = { cuts: 0, notice: 0 };
const prices = { prompt: "1", input_cache_read: "0.5", completion: "2" };

function session(p = "gin", round = 1) {
  const reviews = Array.from({ length: reviewTurns }, (_, i) => ({ type: "review", key: "batch" + i }));
  return [...reviews, ...scenario(p, round).probes].flatMap(({ type, key, q, expected, anchors = [] }, index) =>
    ["A", "B"].map(arm => ({
      // Frozen captures had no explicit round field.
      ...(arm === "A" ? {} : { round }), sid: `final${round}-${p}-${arm}`,
      arm, p, model: "test", turn: index + 1, type, key, query: q, expected,
      answer: typeof expected === "string" ? expected : JSON.stringify(expected ?? "ok"),
      score: type === "review" ? null : { done: true },
      seen: anchors.map(() => true), visible: anchors.length ? true : null, hit: anchors.map(() => false),
      events: [idle],
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 5 },
    }))
  );
}

const pair = type => session().filter(r => r.type === type);
const refused = { answer: "UNKNOWN", score: { done: false } };

test("pair by project, round and turn, excluding transport failures and unmatched rows", () => {
  const [a, b] = pair("sourceCN");
  const rows = [
    ...pair("review"), a, { ...b, ...refused },
    session("gin", 2).find(r => r.type === a.type && r.arm === "B"),
    session("zod").find(r => r.type === a.type),
    { status: 429, turn: 7, error: "limited" },
    { ...a, status: 502, score: { done: false } },
  ];
  const r = summarize(rows.reverse(), prices);
  assert.deepEqual(r.excluded, { failedRequests: 2, failedByStatus: { 429: 1, 502: 1 }, unpaired: 2 });
  assert.equal(r.overall.pairedRequests, reviewTurns + 1);
  assert.equal(r.overall.pairedQuestions, 1);
  assert.equal(r.byProject.gin.onlyA, 1);
  assert.equal(r.byRound[1].B.accuracy.rate, 0);
  assert.equal(r.byType.sourceCN.A.usage.estimatedUSD, 70);
  assert.equal(r.overall.B.usage.estimatedUSD, 70 * (reviewTurns + 1));
  assert.equal(r.byType.review.A.accuracy.rate, null);
  assert.equal(r.overall.B.sessionTrigger.rate, null);
  assert.deepEqual(summarize([]).overall.A.accuracy, { count: 0, total: 0, rate: null });
});

test("fact visibility, complete evidence in a notice, structured tasks and missing evidence use distinct denominators", () => {
  const [a, b] = pair("sourceCN");
  const notice = ref => [{ cuts: 0, notice: 21, evidence: "压缩卡 dsh_abc_" + ref }];
  const [crossA, crossB] = pair("crossLog");
  const [fnA, fnB] = pair("function");
  const { overall: g } = summarize([
    { ...a, hit: [true], events: notice("01234567") },
    { ...b, hit: [true], events: notice("89abcdef"), ...refused },
    { ...crossA, hit: [true, false], events: notice("01234567") },
    { ...crossB, seen: [false, true], visible: false, ...refused },
    ...pair("recent"),
    { ...fnA, hit: [true], events: notice("01234567"), ...refused }, fnB,
    ...pair("absentLog"),
  ]);
  assert.deepEqual(g.A.visibleAccuracy, { count: 3, total: 3, rate: 1 });
  assert.deepEqual(g.B.falseRefusal, { count: 1, total: 2, rate: 0.5 });
  assert.equal(g.A.noticeAccuracy.total, 1);
  assert.equal(g.B.noticeAccuracy.rate, 0);
  assert.equal(g.A.noticeCoverage.rate, 3 / 5);
  assert.equal(g.changedNotices, 2);
  assert.equal(g.A.structuredAccuracy.rate, 0);
  assert.equal(g.A.correctRefusal.rate, 1);
  assert.deepEqual([g.bothCorrect, g.onlyA, g.onlyB, g.bothWrong], [2, 2, 1, 0]);
});

test("only actual cuts on complete paired sessions count toward session trigger rate", () => {
  const complete = session(), other = session("zod"), partial = session("gin", 2).slice(0, -1);
  complete[0].events = [idle, { cuts: 3, notice: 0 }];
  complete[1].events = [{ ...idle, savings: 100, reason: "cache-prefix" }];
  partial[1].events = [{ cuts: 2, notice: 0 }];
  const r = summarize([...complete, ...other, ...partial]);
  assert.deepEqual(r.overall.A.sessionTrigger, { count: 1, total: 2, rate: 0.5 });
  assert.equal(r.overall.B.sessionTrigger.rate, 0);
  assert.equal(r.byRound[2].B.sessionTrigger.rate, null);
  assert.equal(r.overall.B.stepTrigger.count, 1);
  assert.equal(r.overall.A.stepTrigger.total, r.overall.pairedRequests + 1);
  assert.equal(r.overall.A.cuts, 3);
  assert.equal(r.overall.B.candidateSteps, 2);
  assert.equal(r.overall.B.cacheDeferredSteps, 1);
});

test("never assume a price or a cache miss when telemetry is absent", () => {
  const [a, b] = pair("logEN");
  assert.equal(summarize([a, b]).overall.A.usage.estimatedUSD, null);
  const r = summarize([a, { ...b, usage: { prompt_tokens: 100, completion_tokens: 5 } }], prices);
  assert.deepEqual(r.overall.A.usage, { measured: 1, input: 100, cached: 80, uncached: 20, output: 5, estimatedUSD: 70 });
  assert.equal(r.overall.B.usage.estimatedUSD, null);
  assert.throws(() => summarize([a, b], { ...prices, prompt: null }), /Invalid per-token prices/);
  b.usage.prompt_tokens = 60;
  assert.throws(() => summarize([a, b], prices), /Invalid token usage/);
});

test("reject duplicates, inconsistent sessions, malformed rows, mismatched probes and mixed models", () => {
  const [a, b] = pair("handoff");
  assert.throws(() => summarize([a, b, a]), /Duplicate/);
  for (const field of ["query", "expected", "key"]) {
    assert.throws(() => summarize([a, { ...b, [field]: "different" }]), /Mismatched/);
  }
  assert.throws(() => summarize([a, { ...b, round: 2 }]), /Invalid session id/);
  assert.throws(() => summarize([a, { ...b, score: null }]), /Invalid question/);
  assert.throws(() => summarize([a, { ...b, events: [{}] }]), /Invalid events/);
  assert.throws(() => summarize([a, { ...b, visible: false }]), /Inconsistent visibility/);
  const other = pair("logShort").map(row => ({ ...row, model: "different" }));
  assert.throws(() => summarize([a, b, ...other]), /Mixed models/);
});

test("window overflow uses measured input including cached tokens plus completion", () => {
  const [a, b] = pair("logEN");
  b.usage.completion_tokens++;
  const result = summarize([a, b], prices, 105).overall;
  assert.equal(result.A.overWindow.rate, 0);
  assert.equal(result.B.overWindow.rate, 1);
  assert.equal(summarize([a, b], prices).overall.A.overWindow.rate, null);
});

function triples() {
  return session().flatMap(row => row.arm === "A" ? [row] : [
    row, { ...row, arm: "C", sid: row.sid.replace(/-B$/, "-C") },
  ]);
}

test("ABC reports use complete triples for scores, prices and pairwise outcomes", () => {
  const [a,b,c] = triples().filter(r => r.type === "logEN");
  const [partialA,partialB,failedC] = triples().filter(r => r.type === "logSimilar");
  const r = summarize([partialA, partialB, { ...failedC, status: 502 }, c, { ...b, ...refused }, a], prices);
  assert.equal(r.excluded.unpaired, 2);
  assert.equal(r.excluded.failedRequests, 1);
  assert.equal(r.overall.pairedQuestions, 1);
  assert.equal(r.overall.comparisons.AB.onlyA, 1);
  assert.equal(r.overall.comparisons.BC.onlyC, 1);
  assert.equal(r.overall.comparisons.AC.bothCorrect, 1);
  for (const arm of ["A", "B", "C"]) assert.equal(r.overall[arm].usage.estimatedUSD, 70);
  assert.equal(summarize([a,b], prices, 100, true).overall.pairedQuestions, 0);
  assert.throws(() => summarize([a,b,{ ...c, query: "changed" }]), /Mismatched query/);
  assert.throws(() => summarize([a,b,c,c]), /Duplicate/);
  for (const bad of [{ cuts: 1 }, { notice: 1 }, { embedded: 1 }]) {
    assert.throws(() => summarize([{ ...a, events: [{ ...idle, ...bad }] },b,c]), /baseline must be off/);
  }
  for (const bad of [{ prompt: 0 }, { input_cache_read: "1.2" }]) {
    assert.throws(() => summarize([a,b,c], { ...prices, ...bad }), /Invalid per-token prices/);
  }
});

test("stages group disjoint requests and cumulative early triggers use complete sessions", () => {
  const rows = triples();
  rows.find(r => r.turn === 4 && r.arm === "B").events = [{ cuts: 2, notice: 0 }];
  rows.find(r => r.turn === 9 && r.arm === "C").events = [{ cuts: 1, notice: 0 }];
  const r = summarize(rows);
  assert.deepEqual(Object.values(r.byStage).map(stage => stage.pairedRequests), [2, 2, 2, 13]);
  assert.equal(r.byStage.medium.B.stepTrigger.rate, .5);
  assert.equal(r.overall.B.triggeredByTurn[2].rate, 0);
  assert.equal(r.overall.B.triggeredByTurn[4].rate, 1);
  assert.equal(r.overall.B.triggeredByTurn[6].rate, 1);
  assert.equal(r.overall.C.triggeredByTurn[6].rate, 0);
  assert.equal(r.overall.C.sessionTrigger.rate, 1);
  assert.equal(summarize(rows.slice(0, -1)).overall.B.triggeredByTurn[6].rate, null);
});

test("post-cut metrics require shared removed sources and never substitute a local result", () => {
  const rows = triples().filter(r => r.type === "logEN").map(r => ({
    ...r, original: [[2]], removedTools: r.arm === "A" ? [] : [2], archived: r.arm !== "A",
    early: r.arm === "A" ? [["tool"]] : [[]], hit: [r.arm !== "A"],
    events: r.arm === "A" ? [idle] : [{ cuts:0, notice:80, local: r.arm === "C" ? {value:r.expected} : undefined }],
    ...(r.arm === "C" && refused),
  }));
  const metrics = () => summarize(rows).overall.postCut;
  const results = () => summarize(rows).overall;
  assert.equal(results().A.noticeFalseRefusal.rate, null);
  assert.equal(results().B.noticeFalseRefusal.rate, 0);
  assert.equal(results().C.noticeFalseRefusal.rate, 1);
  assert.equal(results().C.verifiedNoticeFalseRefusal.rate, null);
  rows[2].events[0].verified = true;
  assert.equal(results().C.verifiedNoticeFalseRefusal.rate, 1);
  rows[2].hit = [false];
  assert.equal(results().C.verifiedNoticeFalseRefusal.rate, null);
  assert.equal(results().C.noticeFalseRefusal.rate, null);
  rows[2].hit = [true];
  assert.equal(metrics().archived.A.count, 1);
  assert.equal(metrics().archived.C.count, 0);
  assert.equal(metrics().noticeOnlyFacts.C.total, 1);
  assert.equal(metrics().localLookup.accuracy.count, 1);
  rows[2].early = [["compact-checkpoint"]];
  assert.equal(metrics().noticeOnlyFacts.C.total, 0);
  rows[1].removedTools = [];
  assert.throws(metrics, /archived sources/);
  rows[1].archived = false;
  assert.equal(metrics().archived.C.total, 0);
});
