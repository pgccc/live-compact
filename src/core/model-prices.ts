import type { ModelPrices } from "./types.js";

/** Configuration and reference table use USD per million text tokens. */
export type PriceTable = Readonly<Record<string, { input: number; cached: number; output: number }>>;
export type Quote = ModelPrices & { source: "upstream" | "custom" | "builtin" };
export const PRICE_DATE = "2026-12-23";

// Public standard text tiers only. Source links and limitations in docs/PRICING.md.
const standard = new Map<string, readonly [number, number, number]>([
  ["gpt-5.4", [2.50, 0.25, 15]],
  ["gpt-5.4-mini", [0.75, 0.075, 4.50]],
  ["gpt-5-mini", [0.25, 0.025, 2]],
  ["claude-sonnet-4-6", [3, 0.30, 15]],
  ["claude-sonnet-4-5", [3, 0.30, 15]],
  ["claude-haiku-4-5", [1, 0.10, 5]],
  ["gemini-3.5-flash-lite", [0.30, 0.03, 2.50]],
  ["deepseek-flash", [0.15, 0.003, 0.60]],
  ["deepseek-v4.1-flash-1214", [0.15, 0.003, 0.60]],
  ["deepseek-v4.1-flash", [0.15, 0.003, 0.60]],
  ["deepseek-v4-pro", [0.66, 0.022, 1.98]],
]);

export function parseModelPrices(value: unknown): PriceTable {
  if (value === undefined) return {};
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { throw Error("modelPrices requires a JSON object"); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid modelPrices");
  const entries = Object.entries(value).map(([id, row]) => {
    const { input, cached, output } = row ?? {};
    if (!id || id.trim() !== id || ![input, cached, output].every(n => Number.isFinite(n) && n >= 0) ||
        !(input / 1e6 > 0) || cached > input || !Number.isFinite(output / input)) {
      throw Error("Invalid modelPrices entry. Expected USD per million: input > 0, 0 <= cached <= input, output >= 0");
    }
    return [id, { input, cached, output }];
  });
  return Object.fromEntries(entries);
}

/** An exact routed key takes precedence over the user's generic model key. */
export function resolvePrice(id: string, custom: PriceTable, upstream?: ModelPrices | null,
                             now = new Date(), provider?: string): Quote | null {
  if (upstream) return { ...upstream, source: "upstream" };
  const name = id.slice(id.lastIndexOf("/") + 1);
  const keys = provider ? [provider + "/" + id, id, name] : [id, name];
  for (const key of keys) {
    if (!Object.hasOwn(custom, key)) continue;
    const p = custom[key]!;
    return { source: "custom", input:p.input / 1e6, cached:p.cached / 1e6, output:p.output / 1e6 };
  }
  const rates = standard.get(name);
  if (!rates) return null;
  const day = now.getUTCDay(), hour = now.getUTCHours();
  // Peak weekday reference. No holiday service or device locale lookup.
  const peak = name.startsWith("deepseek-") && day >= 1 && day <= 5 &&
    ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  const unit = (peak ? 2 : 1) / 1e6;
  return {source:"builtin", input:rates[0]*unit, cached:rates[1]*unit, output:rates[2]*unit};
}

export function estimateCharge(quote: ModelPrices, input: number, cached: number, output: number, model?: string) {
  if (cached > input || ![input,cached,output].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  const long = (quote as Partial<Quote>).source === "builtin" && model?.split("/").at(-1) === "gpt-5.4" && input > 272000;
  const amount = ((input - cached) * quote.input + cached * quote.cached) * (long ? 2 : 1)
    + output * quote.output * (long ? 1.5 : 1);
  if (Number.isFinite(amount) && amount >= 0) return amount;
}
