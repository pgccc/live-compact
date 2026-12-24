/** Local wall-clock buckets. Retain day totals for 30 days and hourly detail for today. */
export interface Bucket {
  batches: number;
  savedTokens: number;
}

export type ModelCounts = Record<string, Bucket>;
type Day = Bucket & { byModel?: ModelCounts };

export interface History {
  since: string;
  days: Record<string, Day>;
  hours: Record<string, Bucket>;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function localDay(now: Date, offset = 0): string {
  // Calendar arithmetic keeps the local date stable across 23/25-hour days.
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function bucket(raw: unknown): Bucket | undefined {
  if (!raw || typeof raw !== "object") return;
  const { batches, savedTokens } = raw as Bucket;
  if (Number.isSafeInteger(batches) && batches > 0 && Number.isSafeInteger(savedTokens) && savedTokens >= 0) {
    return { batches, savedTokens };
  }
}

// Accept model identifiers, never arbitrary text, routing prefixes or URL parameters.
export function validModelName(name: string): boolean {
  return /^[\p{L}\p{N}][\p{L}\p{N}_.:@+-]{0,159}$/u.test(name);
}

export function readModelCounts(raw: unknown): ModelCounts {
  const result: ModelCounts = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      const counts = bucket(value);
      if (counts && validModelName(name)) result[name] = counts;
    }
  }
  return result;
}

export function addModelCounts(target: ModelCounts, name: string, counts: Bucket) {
  if (!Object.hasOwn(target, name)) target[name] = { batches: 0, savedTokens: 0 };
  const current = target[name]!;
  current.batches += counts.batches;
  current.savedTokens += counts.savedTokens;
}

/** The residual includes legacy batches and requests without a usable model ID. */
export function modelBreakdown(total: Bucket, groups: (ModelCounts | undefined)[]) {
  const merged: ModelCounts = {};
  for (const group of groups) {
    if (!group) continue;
    for (const [name, counts] of Object.entries(group)) addModelCounts(merged, name, counts);
  }
  const rows: (Bucket & { model: string | null })[] = [];
  let { batches, savedTokens } = total;
  for (const [model, counts] of Object.entries(merged)) {
    batches -= counts.batches;
    savedTokens -= counts.savedTokens;
    rows.push({ model, ...counts });
  }
  // A damaged breakdown must never imply savings above the authoritative totals.
  if (batches < 0 || savedTokens < 0) return [{ model: null, batches: total.batches, savedTokens: total.savedTokens }];
  rows.sort((a, b) => b.savedTokens - a.savedTokens || b.batches - a.batches);
  if (batches || savedTokens) rows.push({ model: null, batches, savedTokens });
  return rows;
}

/** Whitelist only clock keys, model labels and counts from the stats file. */
export function readHistory(raw: unknown, now: Date): History | undefined {
  if (!raw || typeof raw !== "object") return;
  const { since, days, hours } = raw as History;
  if (typeof since !== "string" || !/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d$/.test(since) ||
      !Number.isFinite(Date.parse(since))) return;
  const history: History = { since, days: {}, hours: {} };
  const today = localDay(now);
  const oldest = localDay(now, -29);
  for (const [date, value] of Object.entries(days ?? {})) {
    if (date < oldest || date > today || !/^\d{4}-\d\d-\d\d$/.test(date)) continue;
    const counts = bucket(value);
    if (!counts) continue;
    const byModel = readModelCounts(value.byModel);
    history.days[date] = Object.keys(byModel).length ? { ...counts, byModel } : counts;
  }
  for (let hour = 0; hour < 24; hour++) {
    const key = today + "T" + pad(hour);
    const counts = bucket(hours?.[key]);
    if (counts) history.hours[key] = counts;
  }
  return history;
}

export function recordStep(history: History | undefined, now: Date, newCuts: number, savedTokens: number, model?: string): History {
  const day = localDay(now);
  const hour = day + "T" + pad(now.getHours());
  const since = hour + ":" + pad(now.getMinutes());
  history ??= { since, days: {}, hours: {} };
  if (since < history.since) history.since = since;
  if (newCuts > 0) {
    const increment = (counts: Bucket) => {
      counts.batches++;
      counts.savedTokens += savedTokens;
    };
    const daily = history.days[day] ??= { batches: 0, savedTokens: 0 };
    increment(daily);
    if (model) addModelCounts(daily.byModel ??= {}, model, { batches: 1, savedTokens });
    increment(history.hours[hour] ??= { batches: 0, savedTokens: 0 });
  }
  return history;
}

export const periods = ["today", "7d", "30d"] as const;
export type Period = typeof periods[number];

export function trendPeriods(history: History | undefined, now: Date) {
  if (!history) return [];
  const today = localDay(now);
  const point = (time: string, counts?: Bucket) => ({
    time, batches: counts?.batches ?? 0, savedTokens: counts?.savedTokens ?? 0,
  });
  const daily = Array.from({ length: 30 }, (_, i) => localDay(now, i - 29))
    .filter(day => day >= history.since.slice(0, 10))
    .map(day => point(day, history.days[day]));
  const hourly = Array.from({ length: now.getHours() + 1 }, (_, i) => today + "T" + pad(i))
    .filter(hour => hour >= history.since.slice(0, 13))
    .map(hour => point(hour, history.hours[hour]));

  return periods.map(period => {
    const days = period === "today" ? 1 : period === "7d" ? 7 : 30;
    const samples = daily.slice(-days);
    const totals = {
      batches: samples.reduce((n, day) => n + day.batches, 0),
      savedTokens: samples.reduce((n, day) => n + day.savedTokens, 0),
    };
    return {
      period, ...totals,
      models: modelBreakdown(totals, samples.map(day => history.days[day.time]?.byModel)),
      points: period === "today" ? hourly : samples,
    };
  });
}
