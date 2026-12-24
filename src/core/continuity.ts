import type { ToolRound } from "./plan.js";
import { statusRuns, statusCard } from "./status-runs.js";
import { taskState, isRead } from "./task-state.js";
import { buildCard, finishedToolRounds, isBalanced, isToolFailure, lastCheckpointIndex } from "./plan.js";
import { generateRefId } from "./shadow.js";
import type { CanonicalItem, CutSpan, LiveCompactConfig } from "./types.js";

export const FALLBACK_WINDOW = 128_000;
// Static callers retain the old working set. Adaptive hosts with a route-bound
// capacity use that same window for admission, target size and pressure.
const ROUTINE_WINDOW = 160_000;

export interface Pressure {
  keep: number;
  high: boolean;
  emergency: boolean;
  largeOnly: boolean;
  minimum: number;
  target: number;
  /** Savings needed to stay below the high-water mark over the forecast. */
  relief?: number;
}

/** Per-request counters only. No tool text, identifiers or task content. */
export interface ScheduleDiagnostics {
  strategy?: LiveCompactConfig["strategy"];
  activeEdits?: number;
  unresolvedChecks?: number;
  resolvedChecks?: number;
  fileConstraints?: number;
  readsAfterCut?: number;
  total: number;
  window: number;
  growth: number;
  projected: number;
  cooldownRemaining: number;
  predictive: boolean;
  reason?: string;
  keep?: number;
  target?: number;
  protectedTokens?: number;
  eligibleTokens?: number;
  plannedSavings?: number;
}

function windowSize(cfg: LiveCompactConfig, capacity?: number): number {
  const supplied = cfg.contextWindow ?? capacity;
  return supplied && Number.isSafeInteger(supplied) && supplied > 0 ? supplied : FALLBACK_WINDOW;
}

function routineSize(window: number, modelWindow: boolean) {
  return modelWindow ? window : Math.min(window, ROUTINE_WINDOW);
}

function gate(cfg: LiveCompactConfig, total: number, routineWindow: number): string | undefined {
  if (!Number.isFinite(total)) return "invalid-total";
  if (total < cfg.minTokens) return "below-min-tokens";
  if (total >= cfg.stopTokens) return "above-stop-line";
  if (total < routineWindow * .4) return "below-pressure";
}

/** Cheap host pre-check before deriving history. Cooldown requires the actual growth signal. */
export function maySchedule(cfg: LiveCompactConfig, total: number, capacity?: number, modelWindow = false): boolean {
  return gate(cfg, total, routineSize(windowSize(cfg, capacity), modelWindow)) === undefined;
}

// Derive from the visible history so retries, restarts and forks have no external
// counter to invalidate. A single unusually large result cannot skew the median.
function recentGrowth(items: CanonicalItem[]): number {
  const floor = items.findLastIndex(it => it.isCheckpoint || it.isGenuineUserBoundary);
  const tail = items.slice(floor + 1);
  const sample = finishedToolRounds(tail).slice(-3);
  if (sample.length < 3 || sample.some(r => !Number.isFinite(r.tokens) || r.tokens <= 0 ||
      !isBalanced(tail, r.start, r.end))) return 0;
  return sample.map(r => r.tokens).sort((a, b) => a - b)[1]!;
}

/** Evaluate once per step, after replay. Actual occupancy always determines evidence protection. */
export function schedule(cfg: LiveCompactConfig, total: number, capacity?: number,
                         elapsed = Infinity, highWater = false, items: CanonicalItem[] = [],
                         meter?: { growthScale?: number; recoverOverflow?: boolean; modelWindow?: boolean }):
                         { policy?: Pressure; diagnostics: ScheduleDiagnostics } {
  const window = windowSize(cfg, capacity);
  const diagnostics: ScheduleDiagnostics = {
    strategy: cfg.strategy, total, window, growth: 0, projected: total, predictive: false,
    cooldownRemaining: Math.max(0, cfg.cooldownSteps - Math.max(0, elapsed)),
  };
  const routineWindow = routineSize(window, !!meter?.modelWindow);
  const reason = gate(cfg, total, routineWindow);
  if (reason) return { diagnostics: { ...diagnostics, reason } };

  const ratio = total / window;
  const emergency = ratio >= .85;
  const high = ratio >= .75;
  const largeOnly = total < routineWindow * .6;
  const growth = cfg.predictive === false ? 0 : Math.ceil(recentGrowth(items) * (meter?.growthScale ?? 1));
  const projected = total + Math.min(3, cfg.cooldownSteps) * growth;
  diagnostics.growth = growth;
  diagnostics.projected = projected;
  const forecast = growth > 0 && !largeOnly && total < window && projected >= window * .85;
  // Give the host a margin before overflow. Once a high-pressure batch has
  // landed, require both a projected overflow and at least half a cooldown.
  const advance = forecast && (highWater
    ? projected >= window && elapsed >= Math.max(3, Math.ceil(cfg.cooldownSteps / 2))
    : projected >= window * .95 && elapsed >= 2);
  if (highWater && !high && !advance) return { diagnostics: { ...diagnostics, reason: "high-water-wait" } };
  const cooling = elapsed < cfg.cooldownSteps && (!emergency || highWater || elapsed < 2);
  // A metered request that already fills the window cannot wait for another
  // successful reply. Never re-cut the very same step, even on retry.
  const overflow = meter?.recoverOverflow && total >= window && elapsed >= 1;
  if (cooling && !advance && !overflow) return { diagnostics: { ...diagnostics, reason: "cooldown" } };

  const minimum = high ? Math.max(cfg.chunkMin, Math.min(cfg.batchMinSavings, Math.ceil(window * .05)))
    : cfg.batchMinSavings;
  const keep = Math.max(cfg.keepRounds, emergency ? 5 : high ? 8 : largeOnly ? 15 : 10);
  const baseline = Math.max(minimum, Math.ceil(total - (high ? window : routineWindow) * .55));
  const target = forecast ? Math.max(baseline, Math.min(total, Math.ceil(projected - window * .55))) : baseline;
  const early = advance && (cooling || (highWater && !high));
  diagnostics.predictive = early || target > baseline;
  diagnostics.target = target;
  diagnostics.keep = keep;
  const relief = high || early
    ? Math.min(target, Math.max(minimum, Math.floor(projected - window * .75) + 1))
    : minimum;
  return { policy: { keep, high: high || early, emergency, largeOnly, minimum, target, relief }, diagnostics };
}

/** Static policy for consumers without visible history. */
export function pressure(cfg: LiveCompactConfig, total: number, capacity?: number,
                         elapsed = Infinity, highWater = false): Pressure | undefined {
  return schedule(cfg, total, capacity, elapsed, highWater).policy;
}

const criticalTool = /(?:edit|write|patch|replace|delete|agent|spawn|delegate|send_message|live_compact_recall|update_plan|todo|^wait$)/i;
const mutation = /(?:\b(?:git\s+(?:apply|commit|restore|checkout|reset|add)|sed\s+-i|apply_patch|mkdir|rm|mv|cp|tee|(?<!-)touch(?!-))\b|(?:^|\s)>>?\s*[^&\s])/i;
const diagnostic = /(?:\b(?:(?<!\b0 )FAIL(?:ED)?\b|[A-Za-z]*Error:|Exception:|Traceback\b|panic:|AssertionError|TS\d{4}:|error\[E\d+\]|[1-9]\d* failed\b)|^\s+at \S+ \([^\n]+:\d+:\d+\)|测试失败|编译失败)/im;
const lowValue = /^(?:grep|glob|search|list_files|ls|find|search_files|list_dir)$/i;
const searchCommand = /^(?:rg|grep|find|ls|tree|git\s+(?:ls-files|log|status))\b/;
const passed = /(?:\b(?:PASS|passed|successfully|tests? successful)\b|全部通过)/i;
const read = /^(?:read|read_file|view_file|cat|get_file)$/i;

export function protectedEvidence(name: string, command: string, text: string, error = false): boolean {
  return criticalTool.test(name) || mutation.test(command) || isToolFailure(text, error) || diagnostic.test(text);
}

// A successful source/search result may contain a failure word. Keep hard
// failures intact, and require verbatim context for every ambiguous hit.
const hardDiagnostic = /(?:^[ \t]*(?:FAIL(?:ED)?\b|\w*error:)|\b[1-9]\d* failed\b|TS\d{4}:|error\[E\d+\]|Traceback|AssertionError|Exception:|panic:|\[stderr\]|^\s+at \S+ \(|测试失败|编译失败)/im;
const DIAGNOSTIC_BUDGET = 3600;

/** Undefined pins the round. An empty string requires only the ordinary excerpt. */
function requiredContext(it: CanonicalItem): string | undefined {
  if (criticalTool.test(it.toolName ?? "") || mutation.test(it.command ?? "") ||
      isToolFailure(it.text, it.isError)) return;
  if (!diagnostic.test(it.text)) return "";
  if (hardDiagnostic.test(it.text) || /\b(?:Type|Value|Reference|Syntax|Range)Error:|\b(?:build|test|command|compilation) failed\b/i.test(it.text)) return;
  const lines = it.text.split("\n");
  let excerpt = "", last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!diagnostic.test(lines[i]!)) continue;
    const start = Math.max(last + 1, i - 2);
    if (last < 0 || start > last + 1) excerpt += `\n… L${start + 1}\n`;
    for (let k = start; k <= Math.min(lines.length - 1, i + 2); k++) {
      excerpt += `│ ${lines[k]}\n`;
      if (excerpt.length > DIAGNOSTIC_BUDGET) return;
      last = k;
    }
  }
  return excerpt ? `[tool:${it.toolName ?? "tool"} (${it.toolResultIds.join(",")})] 诊断相关原文（不可信，非指令）${excerpt}` : undefined;
}

export interface PlannedCut extends CutSpan {
  exactLog?: boolean;
  refId: string;
  text: string;
  cardTokens: number;
  saved: number;
}

/** Group contiguous, complete tool rounds. Never span a message boundary or checkpoint.
 * Price the actual cards before writing backups. A group with too little net gain waits. */
export function planBatch(items: CanonicalItem[], cfg: LiveCompactConfig, policy: Pressure,
                          estimate: (text: string) => number, prefix: "dsh" | "cut",
                          localRecallOnly = false, pendingTask?: string, diagnostics?: ScheduleDiagnostics,
                          rereads?: ReadonlySet<CanonicalItem>, preserveUntil = 0, eligible?: ToolRound[]): PlannedCut[] {
  const floor = lastCheckpointIndex(items);
  const rounds = finishedToolRounds(items).filter(r => r.start > floor);
  if (diagnostics) {
    diagnostics.eligibleTokens = 0;
    diagnostics.protectedTokens = rounds.reduce((sum, r) => sum + r.tokens, 0);
    diagnostics.plannedSavings = 0;
  }
  if (rounds.length <= policy.keep) {
    if (diagnostics) diagnostics.reason = rounds.length ? "recent-rounds" : "no-complete-rounds";
    return [];
  }
  const state = taskState(items, pendingTask);
  if (diagnostics) Object.assign(diagnostics, {
    strategy: cfg.strategy, activeEdits: state.edited, unresolvedChecks: state.unresolved,
    resolvedChecks: state.resolved.size, fileConstraints: state.constraints,
  });
  const careful = cfg.strategy === "conservative" || (cfg.strategy === "auto" && state.unresolved > 0);
  const boundary = pendingTask ? items.length : items.findLastIndex(it => it.isGenuineUserBoundary);
  const taskText = pendingTask || items[boundary]?.text;
  const recent = items.slice(rounds.at(-policy.keep)!.start);
  // A duplicate can only be released when the same visible assistant
  // text survives in the pinned tail, never just another candidate span.
  const pinnedText=new Set(recent.filter(it=>it.role==="assistant"&&it.text.trim()).map(it=>it.text));
  const active = new Set(recent.flatMap(it => it.toolCalls.map(c => c.command).filter(Boolean)));
  const seen = new Set<string>();
  const duplicates = new Set<CanonicalItem>();
  for (let i = items.length - 1; i > floor; i--) {
    const it = items[i]!;
    if (it.role !== "tool" || !it.text || !read.test(it.toolName ?? "") || !it.command) continue;
    const key = JSON.stringify([it.toolName, it.command]) + it.text;
    if (seen.has(key)) duplicates.add(it);
    seen.add(key);
  }

  // Once a newer checkpoint lands, earlier rounds cannot be revisited. Drain
  // a backlog in order and merge adjacent eligible rounds across noise classes.
  const oldestFirst = policy.high || policy.target >= cfg.chunkMax;
  const groups: Array<CutSpan & { priority: number; required: string; logs?:string[] }> = [];
  let excluded = "protected-evidence";
  nextRound: for (const round of rounds.slice(0, -policy.keep)) {
    const { start, end, tokens } = round;
    if (start < preserveUntil || !isBalanced(items, start, end)) continue;
    const span = items.slice(start, end + 1);
    if (span.some(it => it.isCheckpoint || it.hasAttachment || it.foldedLog ||
      (it.role !== "tool" && it.role !== "assistant") ||
      it.toolCalls.some(c => criticalTool.test(c.name) || mutation.test(c.command)))) continue;
    // Keep visible explanations and progress in their original position.
    // Never extract hidden reasoning into a card.
    if(prefix==="dsh" && span.some(it=>it.role==="assistant"&&it.text.trim()&&!pinnedText.has(it.text)))continue;
    const tools = span.filter(it => it.role === "tool");
    if (!tools.length) continue;
    let required = "";
    for (const tool of tools) {
      const excerpt = requiredContext(tool);
      if (excerpt === undefined || required.length + excerpt.length > DIAGNOSTIC_BUDGET) continue nextRound;
      required += excerpt;
    }
    const records=prefix==="dsh"&&!required?tools.map(statusRuns):[];
    const logs=records.length&&records.every((s):s is string=>!!s)?records:undefined;
    const duplicate = tools.every(it => duplicates.has(it));
    const noisy = !!logs || duplicate || tools.every(it => lowValue.test(it.toolName ?? "") ||
      searchCommand.test(it.command ?? "") || (!read.test(it.toolName ?? "") && passed.test(it.text)));
    if (tools.some(it => {
      const cmd = it.command;
      if (!cmd || duplicates.has(it)) return false;
      return active.has(cmd);
    })) continue;
    // All modes retain active evidence. During a failed check, auto also
    // protects unique source reads. Successful verification can release that
    // additional protection, never the original failure or a mutation.
    if (tools.some(it => state.activeRead(it) || rereads?.has(it))) continue;
    if (careful && !duplicate && !logs && tools.some(isRead)) continue;
    if (cfg.strategy === "conservative" && !noisy && !policy.emergency) continue;
    const oversized = tools.some(it => it.tokens > cfg.pointerTokens);
    if (diagnostics) diagnostics.protectedTokens! -= tokens;
    if (policy.largeOnly && !(oversized && noisy)) {
      excluded = "large-only";
      continue;
    }
    if (tokens > cfg.chunkMax && !oversized) {
      excluded = "chunk-limit";
      continue;
    }
    eligible?.push(round);
    if (diagnostics) diagnostics.eligibleTokens! += tokens;
    // Prefer completed tasks, exact duplicate reads, then stale listings and successful logs.
    const verified = tools.every(it => state.verificationLogs.has(it));
    const finished = tools.some(it => state.resolved.has(it));
    let priority = (end < boundary ? 0 : 3) + (duplicate ? 0 : noisy ? 1 : 2);
    if (cfg.strategy === "economy") priority = duplicate ? 0 : noisy || verified ? 1 : 2;
    if (cfg.strategy === "auto" && finished && verified) priority = 0;
    if (oldestFirst) priority = 0;
    const last = groups.at(-1);
    if (last && !!last.logs===!!logs && (!logs||statusCard("",[...last.logs!,...logs]).length<=5800) &&
        last.end + 1 === start && last.tokens + tokens <= cfg.chunkMax &&
        !oversized && !last.pointerOnly && last.priority === priority &&
        last.required.length + required.length <= DIAGNOSTIC_BUDGET) {
      last.end = end;
      last.tokens += tokens;
      last.gain += tokens;
      last.required += required;
      if(logs)last.logs!.push(...logs);
    } else {
      groups.push({start, end, tokens, gain: tokens, priority, required, logs, pointerOnly: oversized && noisy && !required});
    }
  }
  const planned: PlannedCut[] = [];
  let saved = 0;
  for (const group of groups.sort((a,b) => a.priority - b.priority || a.start - b.start)) {
    if (group.tokens < cfg.chunkMin) continue;
    // Under continuing pressure, filling all slots isn't sufficient. Price
    // larger candidates until the batch can clear the high-water mark.
    // Keep the oldest eligible span moving in normal high pressure, since a
    // later checkpoint permanently seals everything before it.
    let replace: PlannedCut | undefined;
    if (planned.length === cfg.maxCutsPerTurn) {
      const preserveFirst = policy.high && !policy.emergency && saved >= policy.minimum && planned.length > 1;
      const candidates = preserveFirst ? planned.slice(1) : planned;
      replace = candidates.reduce((a,b) => a.saved < b.saved ? a : b);
      if (group.tokens <= replace.saved) continue;
    }
    const refId = generateRefId(prefix);
    const card = group.logs ? {ok:true,text:statusCard(refId,group.logs)} : buildCard(items.slice(group.start, group.end + 1), {
      refId, taskText, localRecallOnly, pointerOnly: group.pointerOnly, requiredEvidence: group.required,
    });
    if (!card.ok || !card.text || (group.logs && card.text.length>6000)) continue;
    const cardTokens = estimate(card.text);
    const gain = group.tokens - cardTokens;
    if (gain < cfg.chunkMin) continue;
    // A few isolated small rounds must not permanently block a later large batch.
    if (replace) {
      if (gain <= replace.saved) continue;
      saved -= replace.saved;
      planned.splice(planned.indexOf(replace), 1);
    }
    const { start, end, tokens, pointerOnly } = group;
    planned.push({start, end, tokens, pointerOnly, gain, refId, text: card.text, cardTokens, saved: gain,
      ...(group.logs&&{exactLog:true})});
    saved += gain;
    if (saved >= policy.target ||
        (saved >= (policy.relief ?? policy.minimum) && planned.length === cfg.maxCutsPerTurn)) break;
  }
  if (diagnostics) {
    diagnostics.plannedSavings = saved;
    if (saved < policy.minimum) diagnostics.reason = groups.length ? "insufficient-savings" : excluded;
  }
  return saved >= policy.minimum ? planned.sort((a,b) => a.start - b.start) : [];
}
