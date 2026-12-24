import { modelBreakdown, trendPeriods } from "./history.js";
import { inputImpact } from "./impact.js";
import { reasonSummary } from "./diagnostics.js";
import type { GlobalStats } from "./types.js";

type Compression = GlobalStats["compression"];

export function compressionTotals(value: unknown): Compression {
  const { batches, originalTokens, savedTokens } = (value ?? {}) as Partial<Compression>;
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (count(batches) && batches > 0 && count(originalTokens) && originalTokens >= batches &&
      count(savedTokens) && savedTokens <= originalTokens) {
    return { batches, originalTokens, savedTokens };
  }
  return { batches: 0, originalTokens: 0, savedTokens: 0 };
}

/** Counts and model labels only. No session IDs, prompts or tool outputs. */
export function summarizeStats(stats: GlobalStats, source: "dsh" | "default", now = new Date(), period?: import("./history.js").Period) {
  const c = stats.compression;
  // DSH writes durable replacements and never counts replay as a modification.
  // Proxy modifications can be replay-only, and AGY reports only successful cuts.
  const dsh = source === "dsh";
  const batches = dsh ? stats.modifiedRequests : stats.totalBatches;
  const tracked = dsh ? stats.totalRequests : stats.activity.requests;
  const triggered = dsh ? batches : stats.activity.compactedRequests;
  const updated = Date.parse(stats.updatedAt);
  return {
    impact: inputImpact(stats.impact, now, period),
    diagnostics: reasonSummary(stats.diagnostics, now, period),
    trackingSince: stats.history?.since ?? null,
    periods: trendPeriods(stats.history, now).map(p => ({ ...p, impact: inputImpact(stats.impact, now, p.period) })),
    models: modelBreakdown({ batches, savedTokens: stats.totalSavedTokens }, [stats.byModel]),
    batches, cards: stats.totalNewCuts, savedTokens: stats.totalSavedTokens,
    compressionRate: c.originalTokens ? c.savedTokens / c.originalTokens : null,
    measured: { ...c, cardTokens: c.originalTokens - c.savedTokens },
    requests: stats.totalRequests, tracked, triggered,
    triggerRate: tracked ? triggered / tracked : null,
    cacheReadRate: stats.totalInputTokens ? stats.totalCacheReadTokens / stats.totalInputTokens : null,
    updatedAt: stats.totalRequests && Number.isFinite(updated) ? new Date(updated).toISOString() : null,
  };
}

export function formatRate(rate: number | null, empty = "N/A"): string {
  return rate === null ? empty : (rate * 100).toFixed(1) + "%";
}

const grouped = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

/** Only shorten human-readable counters. Keep four-digit values and detail views exact. */
export function formatCount(value: number, exact = false): string {
  return (exact || Math.abs(value) < 10_000 ? grouped : compact).format(value);
}
