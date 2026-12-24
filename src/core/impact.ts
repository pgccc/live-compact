import { localDay, type Period } from "./history.js";

// A signed delta is intentional. A recall-only step can increase input.
function empty() {
  return { steps: 0, newTokens: 0, replayTokens: 0, extraRecallTokens: 0, embeddedRecallTokens: 0,
    reported: 0, reportedNanoUSD: 0, priced: 0, nanoUSD: 0, observations: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
}
type Day = ReturnType<typeof empty>;
export type ImpactHistory = Record<string, Day>;
const fields = Object.keys(empty()) as (keyof Day)[];

export function readImpact(raw: unknown, now: Date): ImpactHistory {
  const days: ImpactHistory = {};
  if (!raw || typeof raw !== "object") return days;
  for (let i = 0; i < 30; i++) {
    const date = localDay(now, -i);
    const value = (raw as ImpactHistory)[date];
    if (!value || !fields.every(k => Number.isSafeInteger(value[k]) &&
        (k === "replayTokens" || value[k] >= 0)) || value.cacheReadTokens > value.inputTokens || value.priced + value.reported > value.observations) continue;
    const day = empty();
    for (const k of fields) day[k] = value[k];
    days[date] = day;
  }
  return days;
}

export function addImpact(days: ImpactHistory, at: Date, delta: Partial<Day>) {
  const day = days[localDay(at)] ??= empty();
  for (const k of fields) {
    const value = delta[k];
    if (value !== undefined && Number.isSafeInteger(value) && (k === "replayTokens" || value >= 0)) day[k] += value;
  }
}

export function inputImpact(days: ImpactHistory = {}, now: Date, period: Period = "7d") {
  const total = empty();
  const length = period === "today" ? 1 : period === "7d" ? 7 : 30;
  for (let i = 0; i < length; i++) {
    const day = days[localDay(now, -i)];
    if (day) for (const k of fields) total[k] += day[k];
  }
  if (!total.steps && !total.observations) return null;
  const { nanoUSD, reportedNanoUSD, ...counts } = total;
  return { period, ...counts,
    reportedSpendUSD: total.reported ? reportedNanoUSD / 1e9 : null,
    estimatedSpendUSD: total.priced ? nanoUSD / 1e9 : null,
    netTokens: total.steps
    ? total.newTokens + total.replayTokens - total.extraRecallTokens : null };
}
