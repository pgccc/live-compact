import { localDay, type Period } from "./history.js";

export type InspectionStage = "decode" | "parse" | "prices" | "engine" | "serialize";
export type Diagnostics = Record<string, Record<string, number>>;

// Fixed vocabulary prevents user data and unbounded keys from entering the histogram.
const codes = new Set([
  "other", "agent-filtered", "too-short", "stateful-previous-response-id", "non-array-input",
  "above-stop-line", "adaptive-warming", "adaptive-unpriced", "backup-failed", "backup-quota",
  "backup-unavailable", "backup-write-failed", "below-min-tokens", "below-pressure", "cache-cost",
  "cache-prefix", "chunk-limit", "cooldown", "high-water-wait", "incomplete-batch",
  "insufficient-savings", "invalid-total", "ledger-write-failed", "no-complete-rounds",
  "no-eligible-span", "protected-evidence", "recent-rounds", "unknown-window",
  "inspection-decode", "inspection-parse", "inspection-prices", "inspection-engine", "inspection-serialize",
]);

export function readDiagnostics(raw: unknown, now: Date): Diagnostics {
  const result: Diagnostics = {};
  if (!raw || typeof raw !== "object") return result;
  const start = localDay(now, -29), end = localDay(now);
  for (const [day, counts] of Object.entries(raw)) {
    if (day < start || day > end || !/^\d{4}-\d\d-\d\d$/.test(day) || !counts || typeof counts !== "object") continue;
    for (const [code, n] of Object.entries(counts)) {
      if (codes.has(code) && typeof n === "number" && Number.isSafeInteger(n) && n > 0) (result[day] ??= {})[code] = n;
    }
  }
  return result;
}

export function countReason(days: Diagnostics, now: Date, reason?: string) {
  const counts = days[localDay(now)] ??= {};
  const key = reason && codes.has(reason) ? reason : "other";
  counts[key] = (counts[key] ?? 0) + 1;
}

export function reasonSummary(days: Diagnostics = {}, now: Date, period: Period = "7d") {
  const end = localDay(now);
  const start = localDay(now, period === "today" ? 0 : period === "7d" ? -6 : -29);
  const skipped: Record<string, number> = {}, failures: Record<string, number> = {};
  for (const [day, counts] of Object.entries(days)) {
    if (day < start || day > end) continue;
    for (const [code, n] of Object.entries(counts)) {
      const target = code.startsWith("inspection-") ? failures : skipped;
      target[code] = (target[code] ?? 0) + n;
    }
  }
  return { period, skipped, failures };
}
