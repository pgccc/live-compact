/** Expected input savings over a payback window, in uncached-token equivalents.
 * Warm tokens from the first modified item onward lose their discount once.
 * Subsequent requests are assumed to reuse the same card and cached prefix.
 */
export function expectedInputSavings(
  savedTokens: number,
  warmTokensFromCut: number,
  cacheReadRatio: number,
  paybackRequests: number,
): number {
  const first = savedTokens - warmTokensFromCut * (1 - cacheReadRatio);
  return first + (paybackRequests - 1) * savedTokens * cacheReadRatio;
}

/** Local evidence is billed once as new input and may then stay in cache.
 * Extra output includes reasoning, never add the same reasoning tokens twice.
 * When an MCP fallback is available also reserve one cached request prefix.
 */
export function recallReserve(
  evidenceTokens: number, extraOutputTokens: number, outputPriceRatio: number,
  cacheReadRatio: number, paybackRequests: number, fallbackPrefixTokens: number,
): number {
  return evidenceTokens * (1 + (paybackRequests - 1) * cacheReadRatio)
    + extraOutputTokens * outputPriceRatio + fallbackPrefixTokens * cacheReadRatio;
}

import type { ModelPrices, UsageObservation } from "./types.js";

interface Sample {
  completed: number;
  lastInput: number;
  lastCacheRead?: number;
  reuse: number;
  output: number;
  lastAt: number;
}

/** In-memory only. No conversation text, shared hit rates or persisted user IDs. */
export class AdaptiveCosts {
  private readonly sessions = new Map<string, Sample>();

  private recent(key: string): Sample | undefined {
    const state = this.sessions.get(key);
    if (state && Date.now() - state.lastAt < 30 * 60_000) return state;
  }

  observe(key: string, usage: UsageObservation, cut: boolean): void {
    const input = usage.inputTokens ?? 0;
    if (!Number.isFinite(input) || input <= 0) return;
    const previous = this.recent(key);
    const cached = usage.cacheReadTokens;
    let reuse = previous?.reuse ?? 1;
    // Newly appended tool output cannot already be warm. Ignore misses we
    // caused ourselves, and don't treat an absent cache meter as zero hits.
    if (!cut && previous && cached !== undefined && cached >= 0 && cached <= input) {
      const available = Math.min(input, previous.lastInput);
      reuse = 0.75 * reuse + 0.25 * Math.min(1, cached / available);
    }
    // A NaN output count would poison the EMA and make every later forecast
    // (and cache-cost comparison against it) NaN.
    const observedOutput = usage.outputTokens ?? 0;
    const output = Number.isFinite(observedOutput)
      ? Math.min(4096, Math.max(0, observedOutput))
      : 0;
    this.sessions.delete(key);
    if (this.sessions.size >= 256) this.sessions.delete(this.sessions.keys().next().value!);
    this.sessions.set(key, {
      completed:(previous?.completed ?? 0)+1, lastInput:input, reuse,
      lastCacheRead: cached !== undefined && Number.isSafeInteger(cached) && cached >= 0 && cached <= input
        ? cached : undefined,
      output:0.75 * (previous?.output ?? 256) + 0.25 * output, lastAt:Date.now(),
    });
  }

  /** Only the last measured cache read, never the optimistic reuse prior. */
  cachedPrefix(key: string): number {
    return this.recent(key)?.lastCacheRead ?? 0;
  }

  forecast(key: string, prices: ModelPrices) {
    const state = this.recent(key);
    const completed = state?.completed ?? 0;
    const reuse = state?.reuse ?? 1;
    const readRatio = prices.cached / prices.input;
    // A transient miss is weak evidence about future misses. Give measured
    // misses only a quarter of their weight when forecasting future reads.
    const effectiveRatio = readRatio + (1-readRatio) * (1-reuse) * 0.25;
    const window = Math.min(24, Math.max(1, 1 + 2 * (completed-4)));
    const warming = completed < 2 || (readRatio < 0.1 && reuse > 0.75 && completed < 7);
    return { completed, reuse, readRatio, effectiveRatio, window, warming,
      outputRatio: prices.output / prices.input,
      extraOutput:Math.ceil(Math.max(128, Math.min(1024, state?.output ?? 256))) };
  }
}
