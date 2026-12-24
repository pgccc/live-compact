// Offline unless --live is present. A run pins both bundles, meter, prompts,
// prices and route so a resumed session cannot silently switch experiments.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fixture, postCutFixture, projects, probeTypes, reviewTurns } from "./paired-fixture.mjs";
import { summarize } from "./paired-metrics.mjs";
import { runSession } from "./paired-session.mjs";

const read = file => readFileSync(file, "utf8");
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const load = file => import(pathToFileURL(resolve(file)).href);
const origin = process.env.LIVE_COMPACT_BENCH_UPSTREAM?.replace(/\/+$/, "");
const gateway = origin + "/v1";
const timeout = ms => ({ signal: AbortSignal.timeout(ms), redirect: "error" });
const jsonLines = file => read(file).split("\n").filter(Boolean).map(line => JSON.parse(line));

// Each adjacent round reverses all three pair orders. Rotate the first
// permutation in the next block of two rounds to balance the middle position.
const permutations = ["ABC", "BCA", "CAB", "ACB"];
export function schedule(rounds, abc = false) {
  assert.ok(Number.isSafeInteger(rounds) && rounds >= 1, "Invalid round count");
  const sessions = [];
  for (let round = 1; round <= rounds; round++) {
    for (const [i, p] of projects.entries()) {
      let order = (round + i + Math.floor(i / 2)) % 2 ? "AB" : "BA";
      if (abc) {
        const rotation = Math.floor((round - 1) / 2) % 3;
        const initial = permutations[i % permutations.length];
        order = initial.slice(rotation) + initial.slice(0, rotation);
        if (round % 2 === 0) order = [...order].reverse().join("");
      }
      for (const arm of order) sessions.push({ p, round, arm });
    }
  }
  return sessions;
}

export function report(dir, abc) {
  const model = JSON.parse(read(join(dir, "model.json")));
  // An interrupted ABC run might have A and B, but not yet a single C row.
  const manifest = join(dir, "run.json");
  if (existsSync(manifest)) {
    const run = JSON.parse(read(manifest)).run;
    assert.deepEqual(run.model, model, "Model metadata changed");
    if (abc) assert.ok(run.C, "Not an ABC run");
    abc = Boolean(run.C);
  }
  const rows = readdirSync(dir).filter(file => /^(?:requests\.jsonl|final\d+-[\w-]+\.(?:jsonl|errors))$/.test(file))
    .flatMap(file => jsonLines(join(dir, file)));
  for (const row of rows) if (row.model) assert.equal(row.model, model.id, "Wrong model catalog");
  return { model: model.id, ...summarize(rows, model.pricing, model.context_length, abc) };
}

async function catalog(id) {
  assert.ok(id?.trim(), "Supply the exact model ID from the test gateway");
  const res = await fetch(gateway + "/models", timeout(10000));
  if (!res.ok) throw Error("Test catalog HTTP " + res.status);
  const model = (await res.json()).data.find(m => m.id === id);
  assert.ok(model && Number.isSafeInteger(model.context_length) && model.context_length > 0, "Unknown model or window");
  return { id, context_length: model.context_length, pricing: model.pricing ?? null };
}

async function complete(info, messages, evaluate, save) {
  const time = Date.now();
  let status = 0;
  let row;
  try {
    const res = await fetch(gateway + "/chat/completions", {
      ...timeout(180000), method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: info.model, messages, temperature: 0, stream: false, max_tokens: 8192 }),
    });
    status = res.status;
    if (!res.ok) throw Error("Test gateway HTTP " + status);
    const { model, choices, id, usage } = await res.json();
    const choice = choices?.[0];
    assert.equal(model, info.model, "Gateway changed model");
    assert.ok(typeof choice?.message?.content === "string", "Missing text response");
    const answer = choice.message.content.trim();
    row = { ...info, time, ms: Date.now() - time, id, usage, answer, finish: choice.finish_reason, score: evaluate(answer) };
  } catch (error) {
    save({ sid: info.sid, turn: info.turn, time, status, error: error.name });
    throw error;
  }
  save(row);
  console.log(info.sid, info.turn, info.type, row.ms + "ms");
  return row;
}

export function checkReplay(previous, info, evaluate) {
  assert.equal(previous.historyHash, info.historyHash, "Session history changed");
  for (const field of ["sid", "turn", "model", "type", "key", "query", "expected", "seen", "hit", "original", "archived", "early", "removedTools"]) {
    assert.deepEqual(previous[field], info[field], "Replay mismatch in " + field);
  }
  if (info.original) {
    const comparable = events => events.map(({ removed, local, verified }) => ({ removed, local, verified }));
    assert.deepEqual(comparable(previous.events), comparable(info.events), "Post-cut evidence changed");
  }
  assert.deepEqual(previous.score, evaluate(previous.answer), "Scoring changed");
  return previous;
}

async function main() {
  const string = { type: "string" }, flag = { type: "boolean" };
  const { values: args } = parseArgs({ options: {
    a: string, b: string, c: string, abc: flag, "post-cut": flag, window: string,
    meter: { ...string, default: "dist/core/tokens.js" }, corpus: string, out: string,
    model: string, rounds: { ...string, default: "2" }, report: string, live: flag, resume: flag,
  } });
  if (args.live) assert.ok(origin && new URL(origin).origin === origin, "Set LIVE_COMPACT_BENCH_UPSTREAM to a dedicated benchmark origin");
  if (args.report) {
    assert.ok(!args.live && !args.resume, "Reports are offline");
    console.log(JSON.stringify(report(args.report, args.abc), null, 2));
    return;
  }
  const abc = !!args.abc, postCut = !!args["post-cut"];
  assert.ok(!postCut || abc, "--post-cut requires --abc");
  assert.ok(args.b && args.out && args.corpus, "Required: --b FILE --corpus DIR --out NEW_DIR");
  assert.ok(abc ? args.c && !args.a : args.a && !args.c,
    "Specify --a FILE for AB or --abc --c FILE for ABC with A disabled");
  assert.ok(!args.live || args.window === undefined, "--window is an offline pressure simulation only");
  assert.ok(!args.resume || args.live, "Resume requires explicit --live");
  const rounds = Number(args.rounds), plan = schedule(rounds, abc);
  for (const project of projects) fixture(project, 1, args.corpus);
  const engines = { B: await load(args.b) };
  if (abc) engines.A = engines.C = await load(args.c);
  else engines.A = await load(args.a);
  if (postCut) assert.equal(typeof engines.C.DshCompact.prototype.localAnswer, "function",
    "C must expose the independent DSH localAnswer lookup");
  const { estimateTextTokens } = await load(args.meter);
  const model = args.live ? await catalog(args.model) : {
    id: "offline/dry", context_length: Number(args.window ?? 1048576),
  };
  assert.ok(Number.isSafeInteger(model.context_length) && model.context_length > 0, "Invalid window");
  const run = {
    rounds, model, postCut, A: abc ? "off" : hash(args.a), B: hash(args.b), ...(abc && { C: hash(args.c) }), meter: hash(args.meter),
    harness: ["paired-ab.mjs", "paired-session.mjs", "paired-fixture.mjs", "paired-corpus.json", "paired-metrics.mjs"]
      .map(file => hash(new URL(file, import.meta.url))),
  };
  const file = name => join(args.out, name);
  let seed = randomUUID();
  if (args.resume) {
    const prior = JSON.parse(read(file("run.json")));
    assert.deepEqual(prior.run, run, "Run parameters changed");
    assert.deepEqual(JSON.parse(read(file("model.json"))), model);
    seed = prior.seed;
  } else {
    mkdirSync(args.out, { mode: 0o700 });
    writeFileSync(file("run.json"), JSON.stringify({ run, seed }), { flag: "wx" });
    writeFileSync(file("model.json"), JSON.stringify(model), { flag: "wx" });
  }
  const log = file("requests.jsonl");
  const lock = file(".running");
  writeFileSync(lock, String(process.pid), { flag: "wx" });
  try {
    const rows = existsSync(log) ? jsonLines(log) : [];
    summarize(rows, model.pricing, model.context_length, abc);
    const previous = rows.filter(row => !row.error);
    const save = row => appendFileSync(log, JSON.stringify(row) + "\n", { mode: 0o600 });
    let index = 0;
    const activity = {};
    for (const session of plan) {
      const { p, round, arm } = session;
      const shadowDir = mkdtempSync(file("shadow-"));
      try {
        await runSession({
          ...session, abc, engine: engines[arm], estimateTextTokens, model, shadowDir, seed,
          data: (postCut ? postCutFixture : fixture)(p, round, args.corpus),
        }, (info, messages, evaluate) => {
          if (!args.live) {
            const stats = activity[arm] ??= { steps: 0, cuts: 0, notices: 0 };
            stats.steps += info.events.length;
            stats.cuts += info.events.reduce((sum, e) => sum + e.cuts, 0);
            stats.notices += info.events.filter(e => e.notice).length;
            return { answer: "" };
          }
          if (postCut && info.turn === reviewTurns && arm !== "A") {
            assert.ok(info.removedTools.length, info.sid + " did not compact before scoring");
          }
          const prior = previous[index++];
          if (prior) return checkReplay(prior, info, evaluate);
          return complete(info, messages, evaluate, save);
        });
      } finally {
        rmSync(shadowDir, { recursive: true, force: true });
      }
    }
    if (args.live) console.log(JSON.stringify(report(args.out).overall, null, 2));
    else console.log({ offline: true, window: model.context_length, plannedRequests: plan.length * (reviewTurns + probeTypes.length), activity });
  } finally {
    rmSync(lock);
  }
}

if (import.meta.main) await main();
