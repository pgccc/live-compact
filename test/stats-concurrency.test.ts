import { inputImpact } from "../src/core/impact.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { ShadowStore } from "../src/core/shadow.js";
import { countReason, readDiagnostics, reasonSummary } from "../src/core/diagnostics.js";
import { localDay } from "../src/core/history.js";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "lc-stats-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return new ShadowStore(root, 1048576);
}

test("shared stats preserve mixed usage, model and daily counters across processes", async t => {
  const store = setup(t);
  const worker = `
    import { ShadowStore } from "${new URL("../src/core/shadow.js", import.meta.url)}";
    const store = new ShadowStore(process.argv[1], 1048576);
    for (let i = 0; i < 100; i++) {
      store.recordRequestStats({ agent: "test", model: "example", modified: true, newCuts: 1,
        replayedCuts: 0, originalTokens: 10, savedTokens: 7, decision: {reason:"compacted"} });
      store.recordUsage({ agent: "test", protocol: "responses", sessionKey: "private",
        inputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 2 });
    }
  `;
  for (let round = 1; round <= Number(process.env.LC_STRESS_ROUNDS || 1); round++) {
    await Promise.all(Array.from({length: 4}, async () => {
      const {stderr} = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, store.rootDir]);
      assert.doesNotMatch(stderr, /Statistics write failed/);
    }));
    const s = store.readStats(true);
    const n = 400 * round;
    assert.equal(s.totalRequests, n);
    assert.equal(s.activity.compactedRequests, n);
    assert.equal(s.totalInputTokens, n * 10);
    assert.equal(s.totalCacheReadTokens, n * 4);
    assert.equal(s.totalCacheWriteTokens, n * 2);
    assert.deepEqual(s.byModel.example, { batches: n, savedTokens: 7 * n });
    assert.equal(Object.values(s.history!.days).reduce((a,d) => a + d.batches, 0), n);
  }
});

test("stats contention retries independently of backups and reports failed publication", async t => {
  const store = setup(t);
  const lock = join(store.rootDir, ".stats-lock");
  mkdirSync(join(lock, String(process.pid)), { recursive: true });
  const event = { modified: false, newCuts: 0, replayedCuts: 0, savedTokens: 0, decision: { reason: "cooldown" } };
  store.recordRequestStats(event);
  assert.equal(store.stats.health.pending, 1);
  assert.ok(store.writeBackup("demo", "a", "hello").ok);
  rmSync(lock, {recursive: true});
  for (let i = 0; i < 100 && store.stats.health.pending; i++) await delay(10);
  assert.equal(store.readStats().totalRequests, 1);
  const {stdout} = await promisify(execFile)(process.execPath, ["-p", "process.pid"]);
  mkdirSync(join(lock, stdout.trim()), {recursive: true});
  store.recordRequestStats(event);
  assert.equal(store.readStats().totalRequests, 2);
  writeFileSync(lock, "invalid lock");
  const warn = t.mock.method(console, "warn", () => {});
  store.recordRequestStats(event);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(store.stats.health, {pending: 0, dropped: 1});
  assert.equal(store.readStats().totalRequests, 2);
});

test("reason histograms separate failures, prune history and reject arbitrary content", () => {
  const now = new Date(2026, 11, 23, 12);
  const days = readDiagnostics({
    [localDay(now, -30)]: {cooldown: 10}, [localDay(now, -7)]: {cooldown: 3},
    [localDay(now, -6)]: {cooldown: 2, secret: 8, "too-short": -1},
  }, now);
  countReason(days, now, "inspection-parse");
  countReason(days, now, "arbitrary text");
  assert.deepEqual(reasonSummary(days, now), {
    period: "7d", skipped: {cooldown: 2, other: 1}, failures: {"inspection-parse": 1},
  });
  assert.equal(reasonSummary(days, now, "30d").skipped.cooldown, 5);
  assert.equal(reasonSummary(days, now, "today").skipped.cooldown, undefined);
});

test("net input separates embedded evidence, later recall and reported usage without backfilling legacy savings", t => {
  const store = setup(t);
  writeFileSync(join(store.rootDir, "stats.json"), JSON.stringify({ totalSavedTokens: 10000 }));
  const impact = () => inputImpact(store.readStats().impact, new Date(), "today");
  assert.equal(impact(), null);
  store.recordRequestStats({ agent:"dsh", modified:true, newCuts:1, replayedCuts:0, savedTokens:80,
    embeddedRecallTokens:20, decision:{ recallTokens:20 } });
  assert.equal(impact()?.netTokens, 80);
  store.recordRequestStats({ agent:"dsh", modified:false, newCuts:0, replayedCuts:0, savedTokens:0,
    decision:{ recallTokens:100 } });
  store.recordUsage({sessionKey:"s",protocol:"chat", inputTokens:200,cacheReadTokens:150,outputTokens:15});
  assert.deepEqual(impact(), { period:"today", steps:2, newTokens:80, replayTokens:0, extraRecallTokens:100,
    embeddedRecallTokens:20, netTokens:-20, reported:0, reportedSpendUSD:null, priced:0, estimatedSpendUSD:null, observations:1, inputTokens:200,cacheReadTokens:150,outputTokens:15 });
});

test("reported charges take priority and estimates remain a separate subtotal", t => {
  const store = setup(t);
  const usage = {sessionKey:"s", protocol:"responses" as const, inputTokens:100, outputTokens:10};
  store.recordUsage({...usage, reportedUSD:0.00001, estimatedUSD:0.000021});
  store.recordUsage({...usage, estimatedUSD:0.000042});
  store.recordUsage(usage);
  const totals = inputImpact(store.readStats().impact, new Date())!;
  assert.equal(totals.observations, 3);
  assert.equal(totals.reported, 1);
  assert.equal(totals.priced, 1);
  assert.equal(totals.estimatedSpendUSD, 0.000042);
  assert.equal(totals.reportedSpendUSD, 0.00001);
  assert.equal(totals.netTokens, null);
});
