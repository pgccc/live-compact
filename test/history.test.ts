import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readHistory, recordStep, trendPeriods } from "../src/core/history.js";
import { ShadowStore } from "../src/core/shadow.js";
import { formatCount, summarizeStats } from "../src/core/statistics.js";

test("large display counts use compact units without rounding exact values", () => {
  assert.deepEqual([0, 1080, 9999, 10000, 252703, 999994, 999995, 6739001, 1e9, 1e12].map(n => formatCount(n)),
    ["0", "1,080", "9,999", "10K", "252.7K", "999.99K", "1M", "6.74M", "1B", "1T"]);
  assert.equal(formatCount(6739001, true), "6,739,001");
});

test("local rolling periods include today, expire old buckets, and never attribute legacy totals", t => {
  const root = mkdtempSync(join(tmpdir(), "lc-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new ShadowStore(root, 1048576);
  writeFileSync(join(root, "stats.json"), JSON.stringify({ totalRequests: 50, modifiedRequests: 20, totalSavedTokens: 9999 }));
  const report = () => summarizeStats(store.readStats(), "dsh");
  assert.deepEqual(report().periods, []);
  assert.equal(report().trackingSince, null);
  const date = (offset: number, hour: number) => new Date(2027, 0, 3 + offset, hour, 15).getTime();
  t.mock.timers.enable({ apis: ["Date"], now: date(-30, 23) });
  const add = (offset: number, hour: number, savedTokens: number, newCuts = 1) => {
    t.mock.timers.setTime(date(offset, hour));
    store.recordRequestStats({ modified: true, newCuts, replayedCuts: 2, savedTokens });
  };
  add(-30, 23, 10000);
  add(-29, 0, 1000);
  add(-7, 23, 100);
  add(-6, 0, 10);
  add(-1, 23, 1);
  add(0, 0, 23, 3);
  add(0, 0, 7);
  add(0, 1, 0, 0);
  add(0, 2, 50);
  store.recordUsage({ protocol: "chat", sessionKey: "private", inputTokens: 50 });
  const { periods, trackingSince, savedTokens } = report();
  assert.equal(trackingSince, "2026-12-04T23:15");
  assert.equal(savedTokens, 9999 + 11191);
  assert.deepEqual(periods.map(p => [p.period, p.batches, p.savedTokens, p.points.length]), [
    ["today", 3, 80, 3], ["7d", 5, 91, 7], ["30d", 7, 1191, 30],
  ]);
  assert.deepEqual(periods[0]!.points, [
    { time: "2027-01-03T00", batches: 2, savedTokens: 30 },
    { time: "2027-01-03T01", batches: 0, savedTokens: 0 },
    { time: "2027-01-03T02", batches: 1, savedTokens: 50 },
  ]);
  assert.equal(periods[1]!.points[0]!.time, "2026-12-28");
  assert.equal(periods[1]!.points[1]!.savedTokens, 0);
  const h = store.readStats().history!;
  assert.equal(Object.keys(h.days).length, 5);
  assert.equal(Object.keys(h.hours).length, 2);
  t.mock.timers.setTime(date(1, 0));
  assert.equal(report().periods[0]!.batches, 0);
  assert.equal(report().periods[2]!.savedTokens, 191);
});

test("partial history starts at the first observed hour and does not echo unknown fields", () => {
  const start = new Date(2028, 1, 29, 22, 30);
  const history = recordStep(undefined, start, 0, 0);
  const now = new Date(2028, 2, 1, 0, 15);
  const periods = trendPeriods(history, start);
  assert.deepEqual(periods[0]!.points, [{ time: "2028-02-29T22", batches: 0, savedTokens: 0 }]);
  assert.equal(periods[2]!.points.length, 1);
  const contaminated = { ...history, days: {
    "2028-02-29": { batches: 1, savedTokens: 30, prompt: "private" },
    "2028-03-01": { batches: -1, savedTokens: 100 },
    private: { batches: 4, savedTokens: 20 },
  } };
  const safe = readHistory(contaminated, now);
  assert.deepEqual(safe?.days, { "2028-02-29": { batches: 1, savedTokens: 30 } });
  assert.equal(trendPeriods(safe, now)[1]!.points.length, 2);
  assert.equal(readHistory({ since: "private" }, now), undefined);
});

test("calendar windows remain seven unique local days across DST changes", () => {
  const module = new URL("../src/core/history.js", import.meta.url).href;
  const script = `
    import { trendPeriods } from "${module}";
    const dates = [new Date(2026, 2, 10, 0, 10), new Date(2026, 10, 3, 23, 50)];
    console.log(JSON.stringify(dates.map(now => trendPeriods({
      since: "2025-01-01T00:00", days: {}, hours: {},
    }, now)[1].points.map(p => p.time))));
  `;
  const rows = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TZ: "America/New_York" }, encoding: "utf8",
  }));
  assert.deepEqual(rows.map((dates: string[]) => [dates[0], dates.at(-1), new Set(dates).size]),
    [["2026-03-04", "2026-03-10", 7], ["2026-10-28", "2026-11-03", 7]]);
});

test("status selects a period in both JSON and human output", t => {
  const root = mkdtempSync(join(tmpdir(), "lc-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new ShadowStore(join(root, "dsh-live-compact-pro"), 1048576);
  store.recordRequestStats({ model: "private-route/test-model", modified: true, newCuts: 2, replayedCuts: 0, savedTokens: 1234 });
  const run = (...args: string[]) => execFileSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), "status", ...args,
  ], { env: { ...process.env, DSH_HOME: root, LIVE_COMPACT_DIR: root }, encoding: "utf8", stdio: "pipe" });
  assert.match(run(), /Today.*1,234[\s\S]*Last 7 days.*1,234[\s\S]*Last 30 days.*1,234/);
  store.recordRequestStats({ modified: false, newCuts: 0, replayedCuts: 0, savedTokens: 0, decision: {reason: "cooldown"} });
  const week = run("--period", "7d");
  assert.match(week, /No new cuts \(7d\): cooldown=1/);
  assert.match(week, /Last 7 days\s+1 batch\s+1,234 saved tokens/);
  assert.doesNotMatch(week, /Last 30 days|private-route/);
  assert.match(week, /By model \(7d\)\s+test-model\s+1 batch\s+1,234 saved tokens/);
  const periods = JSON.parse(run("--period=today", "--json")).compression[0].stats.periods;
  assert.equal(periods.length, 1);
  assert.equal(periods[0].period, "today");
  assert.equal(periods[0].points[0].savedTokens, 1234);
  assert.deepEqual(periods[0].models, [{ model: "test-model", batches: 1, savedTokens: 1234 }]);
  store.recordRequestStats({ modified: true, newCuts: 1, replayedCuts: 0, savedTokens: 6737767 });
  assert.match(run("--period", "7d"), /Last 7 days\s+2 batches\s+6\.74M saved tokens/);
  const exact = JSON.parse(run("--json")).compression[0].stats;
  assert.equal(exact.savedTokens, 6739001);
  assert.deepEqual(exact.diagnostics, {period: "7d", skipped: {cooldown: 1}, failures: {}});
  assert.equal(exact.periods[1].savedTokens, 6739001);
  assert.throws(() => run("--period", "14d"), /Expected --period/);
});

test("model totals reconcile old data, switches, partial history and rolling periods without replay", t => {
  const root = mkdtempSync(join(tmpdir(), "lc-models-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "stats.json");
  writeFileSync(file, JSON.stringify({
    totalRequests: 10, modifiedRequests: 5, totalBatches: 4, totalSavedTokens: 400,
    history: { since: "2026-11-01T00:00", days: { "2026-12-10": { batches: 2, savedTokens: 120 } } },
  }));
  const store = new ShadowStore(root, 1048576);
  const day = (offset: number) => new Date(2026, 11, 18 + offset, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now: day(-8) });
  const add = (model: string | undefined, savedTokens: number, newCuts = 1) =>
    store.recordRequestStats({ model, modified: true, newCuts, replayedCuts: 2, savedTokens });
  add("route-a/alpha", 50);
  t.mock.timers.setTime(day(-1));
  add("route-b/alpha", 100);
  t.mock.timers.setTime(day(0));
  add("alpha", 200, 3);
  add("beta:7b", 500);
  add(undefined, 60);
  add("bad\nname", 10);
  add("replay-only", 999, 0);
  store.recordUsage({ protocol: "chat", sessionKey: "private", model: "usage-only", inputTokens: 99 });
  assert.doesNotMatch(readFileSync(file, "utf8"), /route-[ab]|private|replay-only|usage-only|bad/);
  const s = summarizeStats(new ShadowStore(root, 1048576).readStats(), "default");
  const beta = { model: "beta:7b", batches: 1, savedTokens: 500 };
  assert.deepEqual(s.models, [
    beta, { model: "alpha", batches: 3, savedTokens: 350 }, { model: null, batches: 6, savedTokens: 470 },
  ]);
  assert.deepEqual(s.periods[0]!.models, [
    beta, { model: "alpha", batches: 1, savedTokens: 200 }, { model: null, batches: 2, savedTokens: 70 },
  ]);
  assert.deepEqual(s.periods[1]!.models, [
    beta, { model: "alpha", batches: 2, savedTokens: 300 }, { model: null, batches: 2, savedTokens: 70 },
  ]);
  assert.deepEqual(s.periods[2]!.models, [
    beta, { model: "alpha", batches: 3, savedTokens: 350 }, { model: null, batches: 4, savedTokens: 190 },
  ]);
  for (const view of [s, ...s.periods]) {
    assert.equal(view.models.reduce((n, m) => n + m.savedTokens, 0), view.savedTokens);
    assert.equal(view.models.reduce((n, m) => n + m.batches, 0), view.batches);
  }
});
