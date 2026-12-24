import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveConfig } from "../core/config.js";
import { ShadowStore } from "../core/shadow.js";
import type { Period } from "../core/history.js";
import { formatCount, formatRate, summarizeStats } from "../core/statistics.js";

export function compressionStatus(period?: Period) {
  const cfg = resolveConfig();
  const dsh = resolve(process.env.DSH_HOME || join(homedir(), ".dsh"), "dsh-live-compact-pro");
  const local = resolve(cfg.shadowDir);
  const sources = { dsh, default: local };
  return (["dsh", "default"] as const).flatMap(source => {
    const dir = sources[source];
    if (source === "default" && dir === dsh) return [];
    if (!existsSync(join(dir, "stats.json"))) return [];
    let stats;
    try {
      stats = summarizeStats(new ShadowStore(dir, cfg.shadowMaxBytes).readStats(true), source, new Date(), period);
      if (period) stats.periods = stats.periods.filter(item => item.period === period);
    } catch {
      stats = null;
    }
    return [{ source, dir, stats }];
  });
}

function sparkline(values: number[]) {
  const peak = Math.max(...values);
  const levels = "▁▂▃▄▅▆▇█";
  return values.map(n => n ? levels[Math.ceil(n * levels.length / peak) - 1] : "·").join("");
}

function printTrends(stats: ReturnType<typeof summarizeStats>, detail: boolean) {
  if (!stats.trackingSince) {
    console.log("  Trends          : No dated statistics yet. Tracking starts with the updated plugin or CLI.");
    return;
  }
  const labels = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };
  const row = (label: string, batches: number, tokens: number) =>
    `    ${label.padEnd(13)} ${formatCount(batches).padStart(6)} ${batches === 1 ? "batch  " : "batches"}  ${formatCount(tokens).padStart(12)} saved tokens`;
  console.log(`  Trends          : Local time, tracking since ${stats.trackingSince.replace("T", " ")}`);
  for (const { period, batches, savedTokens, points } of stats.periods) {
    console.log(row(labels[period], batches, savedTokens));
    if (!detail && period !== "30d") continue;
    if (points.length > 1) {
      console.log(`    Batches       ${sparkline(points.map(p => p.batches))}  (${period === "today" ? "hourly" : "daily"})`);
      console.log(`    Saved tokens  ${sparkline(points.map(p => p.savedTokens))}`);
    }
    if (detail) for (const p of points) {
      const time = period === "today" ? p.time.slice(11) + ":00" : p.time;
      console.log(row(time, p.batches, p.savedTokens));
    }
  }
}

function printModels(rows: ReturnType<typeof summarizeStats>["models"], period = "all time") {
  if (!rows.length) return;
  console.log(`  By model (${period})`);
  for (const { model, batches, savedTokens } of rows) {
    console.log(`    ${model ?? "Unattributed"}  ${formatCount(batches)} ${batches === 1 ? "batch" : "batches"}  ${formatCount(savedTokens)} saved tokens`);
  }
}

function printImpact(stats: ReturnType<typeof summarizeStats>) {
  const m = stats.impact;
  if (!m) return;
  if (m.netTokens !== null) {
    console.log(`  Net input (${m.period}) : ${formatCount(Math.abs(m.netTokens))} tokens ${m.netTokens < 0 ? "added" : "avoided"} (estimated, ${formatCount(m.steps)} steps)`);
    console.log(`    New cards ${formatCount(m.newTokens)}${m.replayTokens ? " + replay " + formatCount(m.replayTokens) : ""} - extra recall ${formatCount(m.extraRecallTokens)}`);
    if (m.embeddedRecallTokens) console.log("    Evidence already in cards:", formatCount(m.embeddedRecallTokens));
  }
  if (m.observations) console.log(`  Usage (${m.period})     : ${formatCount(m.inputTokens)} input incl. ${formatCount(m.cacheReadTokens)} reported cached | ${formatCount(m.outputTokens)} output reported`);
  if (m.reportedSpendUSD !== null) console.log(`  Reported spend  : $${m.reportedSpendUSD.toFixed(9)} for ${m.reported}/${m.observations} usage records`);
  if (m.estimatedSpendUSD !== null) console.log(`  Estimated spend : $${m.estimatedSpendUSD.toFixed(9)} for ${m.priced}/${m.observations} usage records with pricing`);
  console.log("  Cost savings require a comparable run with compaction off.");
}

function printReasons({ period, skipped, failures }: ReturnType<typeof summarizeStats>["diagnostics"]) {
  for (const [label, counts] of [["No new cuts", skipped], ["Inspection failed", failures]] as const) {
    const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (rows.length) console.log(`  ${label} (${period}):`, rows.map(([key, n]) => key + "=" + formatCount(n)).join(", "));
  }
  if (Object.keys(failures).length) console.log("  Proxy attempted passthrough. Check client encoding, JSON and proxy compatibility.");
  if (Object.keys(skipped).some(k => k.startsWith("backup-") || k === "ledger-write-failed"))
    console.log("  Check storage permissions and quota with live-compact stats.");
}

export function printCompression(reports: ReturnType<typeof compressionStatus>) {
  if (!reports.length) console.log("Live Compact · No local or DSH statistics recorded yet.\n");
  for (const { source, dir, stats } of reports) {
    console.log(`Live Compact · ${source === "dsh" ? "DSH" : "Default"} (${dir})`);
    if (!stats) {
      console.log("  Unable to read stats.json.\n");
      continue;
    }
    const m = stats.measured;
    const sample = m.batches
      ? `${formatCount(m.originalTokens)} → ${formatCount(m.cardTokens)} tokens across ${formatCount(m.batches)} measured batches`
      : "requires a batch measured by the updated plugin or CLI";
    const scope = source === "dsh" ? "batches" : "tracked batches";
    console.log(`  Compactions     : ${formatCount(stats.batches)} ${scope} | ${formatCount(stats.cards)} cards`);
    console.log(`  Saved tokens    : ${formatCount(stats.savedTokens)} (estimated, new cards only)`);
    console.log(`  Compression rate: ${formatRate(stats.compressionRate)} (${sample})`);
    console.log(`  Trigger rate    : ${formatRate(stats.triggerRate)} (${formatCount(stats.triggered)}/${formatCount(stats.tracked)} tracked steps)`);
    console.log(`  Cache read      : ${formatRate(stats.cacheReadRate)}`);
    printImpact(stats);
    printReasons(stats.diagnostics);
    const selected = stats.periods.length === 1 ? stats.periods[0] : undefined;
    printTrends(stats, !!selected);
    printModels(selected?.models ?? stats.models, selected?.period);
    if (stats.updatedAt) console.log(`  Last updated    : ${stats.updatedAt}`);
    console.log();
  }
}

export function cmdStats(flags: Record<string, string | boolean>): void {
  const cfg = resolveConfig();
  const store = new ShadowStore(cfg.shadowDir, cfg.shadowMaxBytes);
  const stats = store.readStats();
  const storage = store.cleanup();

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ stats, sessions: storage.activeLedgers + storage.expiredLedgers, storage }, null, 2)}\n`);
    return;
  }

  const summary = summarizeStats(stats, "default");
  const a = stats.activity;
  const frequency = (n: number, rate: number | null) =>
    rate === null ? "N/A" : `${formatCount(n)}/${formatCount(a.requests)} (${(rate * 100).toFixed(1)}%)`;
  const hitRate =
    stats.totalInputTokens > 0
      ? `${((stats.totalCacheReadTokens / stats.totalInputTokens) * 100).toFixed(1)}%`
      : "N/A";

  process.stdout.write(
    `Live Compact Stats (${cfg.shadowDir})\n` +
      `  Requests       : ${formatCount(stats.totalRequests)} (${formatCount(stats.modifiedRequests)} modified)\n` +
      `  New compaction : ${frequency(a.compactedRequests, a.triggerRate)} tracked requests\n` +
      `  Auto recall    : ${frequency(a.recallRequests, a.recallRate)} tracked requests | Inserted tokens (est.): ${formatCount(a.recallTokens)}\n` +
      `  New cuts       : ${formatCount(stats.totalNewCuts)} | Replayed cuts: ${formatCount(stats.totalReplayedCuts)}\n` +
      `  Compression    : ${formatRate(summary.compressionRate)} (${formatCount(summary.measured.batches)} measured batches)\n` +
      `  Saved tokens   : ${formatCount(stats.totalSavedTokens)} (estimated, new cards only)\n` +
      `  Rewrite tokens : ${formatCount(stats.totalRewriteTokens)}\n` +
      `  Compact time   : ${stats.totalCompactMs.toFixed(2)} ms\n` +
      `  Upstream input : ${formatCount(stats.totalInputTokens)} | Cache read: ${formatCount(stats.totalCacheReadTokens)} (${hitRate})\n` +
      "  Active ledgers : " + formatCount(storage.activeLedgers) + " | Expired: " + formatCount(storage.expiredLedgers) + "\n" +
      "  Archive bytes  : " + formatCount(storage.bytes) + " / " + formatCount(storage.maxBytes) + " | Reclaimable: " + formatCount(storage.reclaimableBytes) + "\n",
  );

  if (storage.bytes >= storage.maxBytes * .8) console.log("Storage above 80%. Preview with live-compact cleanup.");
  printImpact(summary);
  printReasons(summary.diagnostics);
  const d = stats.lastDecision;
  if (d) {
    const tokens = (value?: number) => value === undefined ? "-" : formatCount(value);
    console.log("  Last decision  :", d.reason, "| Context:", tokens(d.total), "/", tokens(d.window), "| After:", tokens(d.after));
    if (d.projected !== undefined) console.log("  Growth/round   :", tokens(d.growth), "| Projected:", tokens(d.projected),
      "| Cooldown left:", d.cooldownRemaining, "| Prediction changed plan:", d.predictive);
    if (d.remainingSteps) console.log("  Payback        :", d.paybackSteps ?? "unreachable", "requests | forecast horizon:", d.remainingSteps);
    if (d.strategy) console.log("  Strategy       :", d.strategy);
    if (d.activeEdits !== undefined) console.log("  Task evidence  : edited files", d.activeEdits,
      "| constrained files", d.fileConstraints, "| failed checks", d.unresolvedChecks, "| passed retries", d.resolvedChecks);
    if (d.readsAfterCut) console.log("  Matching reads after compression (cause unknown):", d.readsAfterCut);
    if (d.keep !== undefined) console.log("  Keep rounds    :", d.keep, "| Protected tokens:", tokens(d.protectedTokens),
      "| Eligible:", tokens(d.eligibleTokens), "| Target:", tokens(d.target), "| Planned savings:", tokens(d.plannedSavings));
    if (d.cleanupPending) console.log("  Uncommitted archives remain. Preview with live-compact cleanup.");
    if (d.recallTokens) console.log("  Recall tokens  :", tokens(d.recallTokens));
  }
  printModels(summary.models);
  const agents = Object.entries(stats.byAgent);
  if (agents.length > 0) {
    process.stdout.write("\nBy Agent:\n");
    for (const [name, b] of agents) {
      const rate =
        b.inputTokens > 0 ? `${((b.cacheReadTokens / b.inputTokens) * 100).toFixed(1)}%` : "N/A";
      process.stdout.write(
        `  - ${name}: reqs=${formatCount(b.requests)}, cuts=${formatCount(b.cuts)}, saved=${formatCount(b.savedTokens)}, cache=${rate}\n`,
      );
    }
  }
}
