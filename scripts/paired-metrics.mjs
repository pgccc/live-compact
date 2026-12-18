// Compare the same project, round and turn. Unmatched requests (including
// successful counterparts of failed calls) contribute neither scores nor cost.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { probeTypes, reviewTurns } from "./paired-fixture.mjs";

const factTypes = new Set(["sourceCN", "sourceEN", "sourceBare", "logShort", "logSimilar", "logEN", "crossLog", "recent"]);
const missingTypes = new Set(["absentSymbol", "absentLog"]);
const structuredTypes = new Set(["function", "followup", "handoff"]);
const sessionTypes = [...Array(reviewTurns).fill("review"), ...probeTypes];
const nonnegative = n => Number.isSafeInteger(n) && n >= 0;

function identity(row, arms) {
  // Older captures only encoded the round in the session id.
  const match = /^final([1-9]\d*)-(.+)-([ABC])$/.exec(row.sid ?? "");
  const round = row.round ?? Number(match?.[1]);
  assert.ok(Number.isSafeInteger(round) && round > 0 && typeof row.p === "string" && row.p, "Invalid round or project");
  assert.ok(arms.includes(row.arm), "Invalid arm");
  assert.ok(Number.isSafeInteger(row.turn) && row.turn >= 1 && row.turn <= sessionTypes.length, "Invalid turn");
  if (row.sid != null) assert.equal(row.sid, `final${round}-${row.p}-${row.arm}`, "Invalid session id");
  return { round, project: row.p, turn: row.turn };
}

function validate(row, key) {
  assert.equal(row.type, sessionTypes[row.turn - 1], `Unexpected type at ${key}`);
  assert.ok(row.key && typeof row.answer === "string", `Missing key or answer at ${key}`);
  assert.ok(Array.isArray(row.events) && row.events.length &&
    row.events.every(e => nonnegative(e.cuts) && nonnegative(e.notice)), `Invalid events at ${key}`);
  if (row.type === "review") return;
  assert.ok(row.query && row.expected !== undefined && typeof row.score?.done === "boolean", `Invalid question at ${key}`);
  const { seen, hit } = row;
  assert.ok(Array.isArray(seen) && Array.isArray(hit) && seen.length === hit.length &&
    [...seen, ...hit].every(v => typeof v === "boolean"), `Invalid evidence flags at ${key}`);
  if (factTypes.has(row.type)) {
    assert.equal(hit.length, Array.isArray(row.expected) ? row.expected.length : 1, `Missing evidence flag at ${key}`);
  }
  assert.equal(row.visible, seen.length ? seen.every(Boolean) : null, `Inconsistent visibility at ${key}`);
  if (row.original !== undefined) {
    const { original, removedTools, early } = row;
    assert.ok(Array.isArray(original) && original.length === seen.length &&
      original.every(ids => Array.isArray(ids) && ids.every(i => nonnegative(i) && i > 0)) &&
      Array.isArray(early) && early.length === original.length && early.every(Array.isArray) &&
      Array.isArray(removedTools) && removedTools.every(i => nonnegative(i) && i > 0) &&
      new Set(removedTools).size === removedTools.length, "Invalid tool provenance");
    const archived = original.length > 0 && original.every(ids => ids.length && ids.every(i => removedTools.includes(i)));
    assert.equal(row.archived, archived, "Inconsistent archived sources");
    assert.ok(!archived || early.every(messages => !messages.includes("tool")), "Original tool is still visible");
    assert.ok(row.arm !== "A" || removedTools.length === 0, "Disabled arm removed history");
  }
}

function pairRows(rows, arms) {
  const groups = new Map();
  let model;
  const excluded = { failedRequests: 0, failedByStatus: {}, unpaired: 0 };
  for (const row of rows) {
    const status = row.status ?? (row.error != null ? 0 : 200);
    assert.ok(nonnegative(status), "Invalid request status");
    if (status !== 200 || row.error != null) {
      excluded.failedRequests++;
      excluded.failedByStatus[status] = (excluded.failedByStatus[status] ?? 0) + 1;
      continue;
    }
    const id = identity(row, arms);
    const key = JSON.stringify(id);
    assert.ok(typeof row.model === "string" && row.model, `Missing model at ${key}`);
    model ??= row.model;
    assert.equal(row.model, model, "Mixed models");
    validate(row, key);
    if (arms.includes("C") && row.arm === "A") {
      assert.ok(row.events.every(e => !e.cuts && !e.notice && !e.embedded), "ABC baseline must be off");
    }
    const pair = groups.get(key) ?? id;
    assert.ok(!pair[row.arm], `Duplicate successful arm ${row.arm} at ${key}`);
    pair[row.arm] = row;
    groups.set(key, pair);
  }
  const pairs = [];
  for (const pair of groups.values()) {
    const present = arms.filter(arm => pair[arm]);
    if (present.length !== arms.length) { excluded.unpaired += present.length; continue; }
    for (const arm of arms.slice(1)) {
      for (const field of ["type", "key", "query", "expected", "original"]) {
        assert.ok(isDeepStrictEqual(pair.A[field], pair[arm][field]),
          `Mismatched ${field} at ${pair.project} round ${pair.round} turn ${pair.turn}`);
      }
    }
    pairs.push(pair);
  }
  return { pairs, excluded };
}

// Both the C engine and the report must use the exact same frozen catalog.
export function catalogPrices(pricing) {
  if (pricing == null) return null;
  const prices = [pricing.prompt, pricing.input_cache_read, pricing.completion].map(p =>
    typeof p === "string" && p.trim() ? Number(p) : p);
  const [input, cached, output] = prices;
  assert.ok(prices.every(p => Number.isFinite(p) && p >= 0) && input > 0 && cached <= input &&
    Number.isFinite(output / input), "Invalid per-token prices");
  return { input, cached, output };
}

function usage(rows, prices) {
  let input = 0, cached = 0, output = 0, measured = 0;
  for (const {usage: u} of rows) {
    if (!u) continue;
    const i = u.prompt_tokens, c = u.prompt_tokens_details?.cached_tokens, o = u.completion_tokens;
    if (c === undefined) continue; // Missing telemetry is not a measured cache miss.
    assert.ok([i, c, o].every(nonnegative) && c <= i, "Invalid token usage");
    assert.equal(u.prompt_tokens_details.cache_write_tokens ?? 0, 0, "Unsupported cache write pricing");
    measured++;
    input += i;
    cached += c;
    output += o;
  }
  const uncached = input - cached;
  let estimatedUSD = null;
  if (measured && measured === rows.length && prices) {
    estimatedUSD = uncached * prices.input + cached * prices.cached + output * prices.output;
  }
  return { measured, input, cached, uncached, output, estimatedUSD };
}

const rate = (rows, predicate) => {
  const count = rows.filter(predicate).length;
  return { count, total: rows.length, rate: rows.length ? count / rows.length : null };
};
const correct = r => r.score.done;
const hasNotice = e => e.notice > 0;
const hasCuts = e => e.cuts > 0;
const noticeText = row => row.events.filter(hasNotice).map(e =>
  e.evidence?.replace(/压缩卡 dsh_[a-z0-9]+_[0-9a-f]{8}\b/g, "压缩卡 REF")
);

function armMetrics(pairs, arm, prices, window) {
  const rows = pairs.map(pair => pair[arm]);
  const questions = rows.filter(r => r.type !== "review");
  const facts = questions.filter(r => factTypes.has(r.type));
  const visible = facts.filter(r => r.visible === true);
  const notices = visible.filter(r => r.events.some(hasNotice) && r.hit?.length && r.hit.every(Boolean));
  const refused = r => r.answer.trim() === "UNKNOWN";
  const steps = rows.flatMap(r => r.events);
  const sessions = Object.values(Object.groupBy(pairs, p => p.round + "/" + p.project))
    .filter(session => session.length === sessionTypes.length);
  return {
    accuracy: rate(questions, correct),
    overWindow: rate(rows.filter(r => Number.isSafeInteger(window) && window > 0 &&
      nonnegative(r.usage?.prompt_tokens) && nonnegative(r.usage?.completion_tokens)),
      r => r.usage.prompt_tokens + r.usage.completion_tokens > window),
    structuredAccuracy: rate(questions.filter(r => structuredTypes.has(r.type)), correct),
    correctRefusal: rate(questions.filter(r => missingTypes.has(r.type)), correct),
    falseRefusal: rate(visible, refused),
    noticeFalseRefusal: rate(notices, refused),
    verifiedNoticeFalseRefusal: rate(notices.filter(r => r.events.some(e => hasNotice(e) && e.verified === true)), refused),
    visibleAccuracy: rate(visible, correct),
    noticeAccuracy: rate(notices, correct),
    visibility: rate(facts, r => r.visible === true),
    notices: steps.filter(hasNotice).length,
    noticeCoverage: rate(questions, r => r.events.some(hasNotice)),
    sessionTrigger: rate(sessions, session => session.some(pair => pair[arm].events.some(hasCuts))),
    // Keep the same denominator across prefixes. No incomplete sessions.
    triggeredByTurn: Object.fromEntries([2, 4, reviewTurns].map(turn => [turn,
      rate(sessions, session => session.some(pair => pair.turn <= turn && pair[arm].events.some(hasCuts)))])),
    stepTrigger: rate(steps, hasCuts),
    candidateSteps: steps.filter(e => e.savings > 0 || hasCuts(e)).length,
    cacheDeferredSteps: steps.filter(e => e.reason === "cache-prefix").length,
    cuts: steps.reduce((sum, e) => sum + e.cuts, 0),
    usage: usage(rows, prices),
  };
}

function outcomes(questions, left, right) {
  const onlyLeft = "only" + left, onlyRight = "only" + right;
  const counts = { bothCorrect: 0, [onlyLeft]: 0, [onlyRight]: 0, bothWrong: 0, changedNotices: 0 };
  for (const pair of questions) {
    const a = pair[left], b = pair[right];
    const result = correct(a) ? (correct(b) ? "bothCorrect" : onlyLeft) : (correct(b) ? onlyRight : "bothWrong");
    counts[result]++;
    if (!isDeepStrictEqual(noticeText(a), noticeText(b))) counts.changedNotices++;
  }
  return counts;
}

function postCutMetrics(questions) {
  const common = questions.filter(({ B, C }) => B.archived && C.archived);
  const facts = common.filter(({ A }) => factTypes.has(A.type));
  const onlyNotice = facts.filter(({ B, C }) => [B, C].every(row =>
    row.early.every(messages => messages.length === 0) && row.hit.every(Boolean) && row.events.some(hasNotice)));
  const subset = pairs => ({
    ...Object.fromEntries(["A", "B", "C"].map(arm => [arm, rate(pairs, pair => correct(pair[arm]))])),
    BC: outcomes(pairs, "B", "C"),
  });
  const local = questions.map(pair => pair.C).filter(row => row.events.some(e => e.local));
  return {
    archived: subset(common), archivedFacts: subset(facts), noticeOnlyFacts: subset(onlyNotice),
    localLookup: {
      coverage: rate(questions, pair => pair.C.events.some(e => e.local)),
      accuracy: rate(local, row => !missingTypes.has(row.type) &&
        row.events.find(e => e.local).local.value?.trim() === row.expected),
    },
  };
}

/** All ABC comparisons use the same complete triples, even for AB and BC.
 * Prices are per token. No request bodies, answers or identifiers are returned. */
export function summarize(rows, pricing, window, abc = rows.some(r => r.arm === "C" || r.sid?.endsWith("-C"))) {
  const prices = catalogPrices(pricing);
  const arms = abc ? ["A", "B", "C"] : ["A", "B"];
  const {pairs, excluded} = pairRows(rows, arms);
  function compare(group) {
    const questions = group.filter(pair => pair.A.type !== "review");
    const ab = outcomes(questions, "A", "B");
    return {
      pairedRequests: group.length, pairedQuestions: questions.length,
      ...(abc && questions.some(q => q.C.original) && { postCut: postCutMetrics(questions) }),
      ...(abc ? { comparisons: { AB: ab, AC: outcomes(questions, "A", "C"), BC: outcomes(questions, "B", "C") } } : ab),
      ...Object.fromEntries(arms.map(arm => [arm, armMetrics(group, arm, prices, window)])),
    };
  }
  const breakdown = key => Object.fromEntries(
    Object.entries(Object.groupBy(pairs, key)).map(([label, group]) => [label, compare(group)])
  );
  return {
    totalRows: rows.length, excluded, overall: compare(pairs),
    byProject: breakdown(p => p.project),
    byRound: breakdown(p => p.round),
    byType: breakdown(p => p.A.type),
    byStage: breakdown(p => p.turn <= 2 ? "short" : p.turn <= 4 ? "medium" : p.turn <= reviewTurns ? "long" : "questions"),
  };
}
