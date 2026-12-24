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

/** Strictly positive savings, including this request. null means no finite payback. */
export function payback(saved: number, warm: number, ratio: number, reserve = 0, recurringEvidence = 0, futureRatio = ratio) {
  const first = saved - warm * (1 - ratio) - reserve;
  if (first > 0) return 1;
  const recurring = (saved - recurringEvidence) * futureRatio;
  if (!(recurring > 0)) return null;
  const n = 2 + Math.floor(-first / recurring);
  return Number.isSafeInteger(n) ? n : null;
}

// Limit the forecast to the runway before the next likely rewrite. A standalone
// final delivery cannot amortize a new card over hypothetical later turns.
export function remainingRequests(task: string | undefined, horizon: number, room: number, growth: number) {
  if (room <= 0) return 1;
  if (task && /(?:最后一问|最后一个问题|最终交付|到此为止|\bfinal (?:answer|question|deliverable)\b)/i.test(task)) return 1;
  return Math.max(1, Math.min(horizon, growth > 0 ? Math.floor(room / growth) : horizon));
}

/** Prefix and savings must use the same units. Scale down optimistic host
 * estimates. A cold request can still become the next warm prefix. */
export function rewriteBudget(prior: number, surface: number, prefix: number, saved: number,
                              ratio: number, horizon: number, reserve: number, futureRatio = ratio) {
  const scale = Math.min(1, prior / Math.max(1, surface));
  const retained = Math.floor(prefix * scale);
  const warm = Math.max(0, prior - retained);
  const net = Math.floor(saved * scale) - reserve;
  const steps = payback(net, warm, ratio, 0, 0, futureRatio);
  const benefit=expectedInputSavings(net,warm,ratio,1)+(horizon-1)*net*futureRatio;
  return {retained,warm,net,steps,benefit};
}

/** Rank eligible balanced cuts by forecast savings. For mandatory cuts
 * with no profitable option, minimize the uncached suffix first, assuming
 * the retained prefix hits. A cold prefix can still reverse that ranking. */
export function preferRewrite(candidate:ReturnType<typeof rewriteBudget>, current:ReturnType<typeof rewriteBudget>,
    mandatory=false) {
  // When neither plan pays for itself over the available horizon, avoid
  // buying speculative future savings with a larger immediate rewrite.
  if (mandatory && candidate.benefit<=0 && current.benefit<=0) {
    const extra=(candidate.warm-candidate.net)-(current.warm-current.net);
    if (extra!==0) return extra<0;
  }
  if(candidate.benefit!==current.benefit)return candidate.benefit>current.benefit;
  if(candidate.net!==current.net)return candidate.net>current.net;
  return candidate.retained>current.retained;
}

/** Reusable fraction of the preceding input, not the whole (growing) request.
 * Skip cold starts and the first request after a rewrite. Keep at most the
 * equivalent of 12 observations and shrink sparse evidence toward warm reuse. */
type PrefixSample = {input:number; cached?:number; model?:string; provider?:string};
export type PrefixHistory = {last:PrefixSample; misses:number; count:number; growth:readonly number[]; gaps:readonly number[]; recovered:boolean};
export function observePrefix(history:PrefixHistory|undefined, next:PrefixSample|undefined, rewritten=false):PrefixHistory|undefined {
  if(!next || !Number.isSafeInteger(next.input) || next.input<1)return;
  const prev=history?.last;
  if(!history || !prev || prev.provider!==next.provider || prev.model!==next.model)
    return {last:next,misses:0,count:0,growth:[],gaps:[],recovered:false};
  const {cached}=next;
  if(rewritten || cached===undefined || !Number.isSafeInteger(cached) || cached<0 || cached>next.input)
    return {...history,last:next,growth:[],gaps:[],recovered:false};
  const gap=1-Math.min(1,cached/Math.min(prev.input,next.input));
  const gaps=[...history.gaps.slice(-11),gap];
  const first=gaps.indexOf(1);
  // The pre-miss observations eventually leave the rolling window. Do
  // not revoke a recovery already proved by those samples while hits hold.
  const newlyRecovered=first>=2 && first===gaps.length-3 &&
    gaps.every((value,i)=>i===first||value<=.05);
  const continuing=history.recovered&&gap<=.05&&(first>=0||prefixRisk(history)>.05);
  return {last:next,gaps,recovered:newlyRecovered||continuing,growth:[...history.growth.slice(-7),Math.max(0,next.input-prev.input)],
    misses:history.misses*(history.count>=12?11/12:1)+gap,count:Math.min(12,history.count+1)};
}

/** One miss does not establish a cold route. Without a reusable pair, leave
 * the catalog ratio unchanged. Never change billed usage or listed prices. */
export function prefixRisk(history?:PrefixHistory){
  return history?.count ? history.misses/(history.count+3) : 0;
}

/** Headless DSH emits end-seed between ordinary turns. Only an actual
 * compaction or a change of route breaks the comparable input sequence. */
export function restorePrefix<T extends {type:string}>(events:readonly T[],usage:(event:T)=>PrefixSample|undefined,
    fullSample=false){
  let history:PrefixHistory|undefined;
  // At most 96 events without a reply. Bursty tool metadata between replies
  // should not erase mature reuse evidence as soon as a new turn starts.
  let start=Math.max(0,events.length-96);
  if(fullSample){
    let last=events.length, replies=0;
    for(let i=events.length-1;i>=Math.max(0,events.length-384);i--){
      const event=events[i]!;
      if(event.type==="compaction/end"||last-i>96)break;
      if(event.type!=="assistant/message")continue;
      last=i;
      start=i;
      if(++replies>=25)break;
    }
    if(!replies)return;
  }
  for(const event of events.slice(start)){
    if(event.type==="compaction/end")history=undefined;
    if(event.type==="assistant/message")history=observePrefix(history,usage(event));
  }
  return history;
}

/** Measure recent request growth without treating appended tool results as
 * cache misses. A route switch, an absent meter or a rewrite restarts the
 * sample window. Never extrapolate an unbounded conversation. */
export function warmForecast(history:PrefixHistory|undefined, prior:number, window:number,
                             currentGrowth:number, ratio:number, limit?:number){
  if(!history||history.last.input!==prior||history.growth.length<3||
     !(ratio>0&&ratio<1)||!Number.isSafeInteger(prior)||prior<=0)return;
  const cached=history.last.cached;
  if(cached===undefined||!Number.isSafeInteger(cached)||cached<0||cached>prior)return;
  const ordered=[...history.growth].sort((a,b)=>a-b);
  const p75=ordered[Math.ceil(ordered.length*.75)-1]!;
  const growth=Math.max(1,currentGrowth,p75,history.growth.at(-1)!);
  const risk=prefixRisk(history);
  // Distinguish a recovered isolated cold start from a flapping cache.
  // Do not delete it from the risk sample or change any billed counters.
  const gaps=history.gaps;
  const cold=gaps.filter(g=>g===1).length;
  const recovered=history.recovered;
  const hot=cached>=.9*prior&&(risk<=.05||recovered)&&ratio<=.1;
  // Lower only the generic 5% margin, never the growth or overflow guards.
  const reserve=Math.max(512,Math.ceil(.02*window),3*growth);
  const horizon=limit??Math.min(24,2*history.count);
  const adjusted=recovered?gaps.reduce((a,b)=>a+(b===1?0:b),0)/(gaps.length-cold+3):risk;
  return {hot,recovered:hot&&recovered,coldRate:cold/(gaps.length+3),
    growth,reserve,horizon,futureRatio:ratio+(1-ratio)*adjusted*.25};
}

/** Stress the first cut against a warm baseline. Reserve the expected cost
 * of one further full miss within the observation window, with the original
 * prefix still hot. Subsequent reuse is priced at the actual cached rate.
 * This is a scenario estimate, not a guarantee against repeated misses. */
export function sustainedBudget(net:number,prior:number,ratio:number,horizon:number,
                                growth:number,coldRate:number,window:number){
  const remaining=Math.max(0,horizon-1);
  const probability=1-(1-coldRate)**remaining;
  const exposed=Math.min(window,Math.max(0,prior-net)+remaining*growth);
  const reserve=Math.ceil(probability*exposed*(1-ratio));
  const steps=payback(net,prior,ratio,reserve);
  const benefit=expectedInputSavings(net,prior,ratio,horizon)-reserve;
  return {reserve,steps,benefit};
}

/** A recent severe miss is not evidence that the next rewrite is free.
 * Compare against the reusable part of the previous prompt, not the new
 * payload. Keep an extra observation after several misses in one window. */
export function recoveryWait(history:PrefixHistory|undefined, prior:number){
  if(!history||history.last.input!==prior)return 0;
  const gaps=history.gaps;
  const last=gaps.findLastIndex(g=>g>=.9);
  if(last<0)return 0;
  const needed=gaps.slice(0,last).some(g=>g>=.9)?3:2;
  if(gaps.length-last>needed+2)return 0;
  let hits=0;
  for(let i=gaps.length-1;i>last&&gaps[i]!<=.05;i--)hits++;
  return Math.max(0,needed-hits);
}
