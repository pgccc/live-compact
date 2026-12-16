// Summarize measured Codex usage. Optional first argument: local Magpie usage.jsonl
// for cross-checking response IDs. No raw project text, paths or IDs in the CSV.
import { createReadStream, globSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const adaptive = process.argv.includes("--adaptive");
const short = adaptive && process.argv.includes("--short");
const long = adaptive || process.argv.includes("--long");
const logPath = process.argv.slice(2).find(a => !a.startsWith("--"));
const files = globSync(adaptive ? ".build/adaptive-"+(short?"short":"long")+"/*/result.json" : long ? ".build/long/*/result.json" : ".build/ab/*/result.json").sort((a,b) => statSync(a).birthtimeMs - statSync(b).birthtimeMs);
const records = [];
const ids = new Map();
const counts = new Map();
const totals = {};
for (const file of files) {
  const { project, arm, model, prices, requests, turns } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(turns.length, short ? 2 : long ? 12 : 3, "Incomplete run: " + file);
  const [rollout] = globSync(join(dirname(file), "codex/sessions/**/*.jsonl"));
  const usage = readFileSync(rollout, "utf8").trim().split("\n").map(JSON.parse)
    .filter(r => r.type === "token_usage_record").map(r=>r.payload);
  assert.equal(usage.length, requests.length);
  const key = project + "-" + arm;
  const run = (counts.get(key) ?? 0) + 1;
  counts.set(key, run);
  const stages = short ? [5] : long ? [5,2,5,2,2,2,2,2,2,2] : [5,3];
  const quizzes = turns.slice(stages.length);
  if (long) {
    assert.equal(requests.length,short ? 7 : 38);
    assert.equal(turns.at(-1).usage.reasoning_output_tokens,
      requests.reduce((n,r)=>n+r.reasoning,0));
  }
  assert.deepEqual(turns.slice(0, stages.length).map(t => t.actions.length), stages);
  assert.ok(quizzes.every(t => t.actions.every(a => !long && a.tool==="live_compact_recall")), "Unexpected quiz tool");
  const recalls = quizzes.flatMap(t => t.actions.filter(a => a.tool==="live_compact_recall" && a.status==="completed"));
  let visible = 0, recovered = 0, answers = 0;
  for (const [n, t] of quizzes.entries()) {
    const quiz = requests.find(r => r.turn === t.turn);
    const subset = a => a.slice(3*n, 3*n+3);
    assert.ok(subset(quiz.before).every(Boolean), "Codex truncated source: " + file);
    const existing = subset(long ? quiz.withoutRecall : quiz.after);
    visible += existing.filter(Boolean).length;
    recovered += existing.filter((v,i) => !v && (long ? subset(quiz.fromRecall)[i] : recalls.some(a => a.hit[i]))).length;
    answers += subset(t.matches).filter(Boolean).length;
  }
  const sum = { input:0, cached:0, uncached:0, output:0, cuts:0, deferred:0,
    calls:requests.length, recalls:recalls.length, visible, recovered, answers, inputUSD:0, usd:0,
    ...(long ? {reasoning:0, evidenceTokens:0, reasoningUSD:0, outputUSD:0} : {}) };
  for (const [i,r] of requests.entries()) {
    const {input,cached,output,write} = r;
    assert.equal(write, 0);
    assert.ok(input >= cached && cached >= 0 && output >= 0);
    const uncached = input - cached;
    const inputUSD = uncached * prices.prompt + cached * prices.input_cache_read;
    const usd = inputUSD + output * prices.completion;
    const deferred = Number(r.decision?.deferred ?? false);
    const metrics = { input, cached, uncached, output, cuts:r.newCuts, deferred, inputUSD, usd,
      ...(long ? { reasoning:r.reasoning, evidenceTokens:r.evidenceTokens, reasoningUSD:r.reasoning*prices.completion,
        outputUSD:output*prices.completion } : {}) };
    for (const [k,v] of Object.entries(metrics)) sum[k] += v;
    const {response_id, model: actual} = usage[i];
    assert.ok(actual === model, "Unexpected model in usage record");
    if (long) {
      assert.equal(r.mcp, false);
      if (adaptive && arm === "auto") {
        assert.equal(r.adaptive.readRatio, Number(prices.input_cache_read)/Number(prices.prompt));
        assert.equal(r.adaptive.outputRatio, Number(prices.completion)/Number(prices.prompt));
        assert.equal(r.adaptive.completed, i);
      }
      assert.ok(r.reasoning >= 0 && r.reasoning <= output);
      assert.equal(r.reasoning,usage[i].usage.reasoning_output_tokens);
    }
    assert.ok(response_id && !ids.has(response_id));
    ids.set(response_id, {model, ...metrics});
    records.push({project,arm,run,turn:r.turn,request:i+1,...metrics,
      replay:r.replay,rewrite:r.rewrite,visible:r.after.filter(Boolean).length,
      ...(long ? {withoutRecall:r.withoutRecall.filter(Boolean).length, fromRecall:r.fromRecall.filter(Boolean).length,
        probeResults:r.turn > stages.length ? turns[r.turn-1].matches.slice((r.turn-stages.length-1)*3,(r.turn-stages.length)*3)
          .map(ok=>ok ? "Y" : "N").join("") : "",
        reserve:Math.round(r.decision?.recallReserve ?? 0)} : {}),
      ...(adaptive ? {status:r.adaptive?.status??"off", reuse:r.adaptive?.reuse??"", priceRatio:r.adaptive?.readRatio??"",
        effectiveRatio:r.adaptive?.effectiveRatio??"",window:r.adaptive?.window??"",forecast:r.decision?.expectedSavings??"",
        reason:r.reason??""} : {}),
      recovered:i===requests.length-1?recovered:"",correct:i===requests.length-1?answers:""});
  }
  for (const metric of ["input","output","cached"]) {
    assert.equal(sum[metric], turns.at(-1).usage[metric==="cached" ? "cached_input_tokens" : metric+"_tokens"]);
  }
  console.error(key,run,JSON.stringify(sum));
  const total = totals[arm] ??= {};
  for (const [k,v] of Object.entries(sum)) total[k] = (total[k] ?? 0) + v;
}
if (logPath) {
  for await (const line of createInterface({input:createReadStream(logPath)})) {
    if (!line.includes('"response_id"')) continue;
    const obs = JSON.parse(line);
    const row = ids.get(obs.response_id);
    if (!row) continue;
    const served = row.model.includes("/") ? `${obs.provider}/${obs.model}` : obs.model;
    assert.ok(served === row.model, "Gateway model does not match the recorded session");
    assert.deepEqual([obs.status, obs.in, obs.cache_read, obs.out, obs.cache_write],
      [200, row.uncached, row.cached, row.output, 0]);
    if (long) assert.equal(obs.reasoning ?? 0, row.reasoning);
    ids.delete(obs.response_id);
  }
  assert.equal(ids.size,0,"Not all usage records matched the gateway");
  console.error(records.length + " gateway records verified");
}
console.error(JSON.stringify(totals,null,2));
console.log(Object.keys(records[0]).join(","));
for (const r of records) console.log(Object.values(r).map(n=>typeof n==="number" && !Number.isInteger(n)?n.toFixed(9):n).join(","));
