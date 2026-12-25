/**
 * Deterministic cut-span planner.
 * Ported from Tranquillitatis-Lab/dsh-live-compact (plan.js) with host-agnostic CanonicalItem IR.
 *
 * Zero disk I/O, zero LLM calls. Pure functions enforcing core invariants:
 * 1. Left checkpoint floor: never cut to the left of an existing checkpoint (preserves KV prefix cache).
 * 2. Keep recent completed tool rounds intact (default 3).
 * 3. Never cross the latest genuine user message.
 * 4. Keep tool call/result pairs strictly balanced.
 * 5. Never drop failure diagnostics silently: if a failed tool's full diagnostics cannot fit, refuse the cut.
 * 6. Untrusted tool evidence framing: extracted lines carry speaker attribution and never upgrade to user instructions.
 */

import type { CanonicalItem, CutSpan, EngineMode } from "./types.js";

import { isToolFailure } from "./cards.js";
// Keep existing imports stable for protocol adapters and external consumers.
export * from "./cards.js";
export * from "./skeleton.js";

const READ_TOOL_RE = /^(?:read|read_file|view_file|view_file_outline|view_code_item|cat|get_file|Read)$/i;

export interface ToolRound {
  start: number;
  end: number;
  toolNames: string[];
  tokens: number;
}

/**
 * Identify completed tool rounds: a burst of assistant items emitting calls,
 * followed by results for every call in the burst.
 */
export function finishedToolRounds(items: CanonicalItem[]): ToolRound[] {
  const rounds: ToolRound[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i]!;
    if (item.role === "assistant" && item.toolCalls.length > 0 && !item.isCheckpoint) {
      let start = i;
      // Include any assistant prefix that the protocol glued to the first call.
      while (start > 0 && !items[start]!.balancedBefore) {
        const prev = items[start - 1]!;
        if (prev.role !== "assistant" || prev.isCheckpoint || prev.toolCalls.length > 0) break;
        start -= 1;
      }

      const pending = new Set<string>();
      const names: string[] = [];
      let j = i;
      while (j < items.length) {
        const next = items[j]!;
        if (next.role !== "assistant" || next.isCheckpoint) break;
        for (const call of next.toolCalls) {
          pending.add(call.id);
          names.push(call.name);
        }
        j += 1;
      }

      while (j < items.length && pending.size > 0) {
        const next = items[j]!;
        if (next.role === "tool") {
          for (const id of next.toolResultIds) pending.delete(id);
        } else if (next.role !== "assistant" || next.toolCalls.length > 0 || next.isCheckpoint) {
          // Assistant status/reasoning can appear between results.
          break;
        }
        j += 1;
      }
      if (pending.size === 0) {
        rounds.push({ start, end: j - 1, toolNames: names, tokens: spanTokens(items, start, j - 1) });
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return rounds;
}

/**
 * Return the latest `limit` completed tool rounds strictly after `afterIndex`.
 */
export function keptToolRounds(
  items: CanonicalItem[],
  limit = 3,
  afterIndex = -1,
): ToolRound[] {
  const all = finishedToolRounds(items).filter((r) => r.start > afterIndex);
  if (limit <= 0) return [];
  return all.slice(-limit);
}

export function roundHasLongRead(
  items: CanonicalItem[],
  round: ToolRound,
  minReadTokens = 1000,
): boolean {
  const hasReadName = round.toolNames.some((name) => READ_TOOL_RE.test(name));
  if (!hasReadName) return false;
  for (let idx = round.start; idx <= round.end; idx += 1) {
    const it = items[idx];
    if (it && it.role === "tool" && it.tokens >= minReadTokens) {
      return true;
    }
  }
  return false;
}

export function lastCheckpointIndex(items: CanonicalItem[]): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]!.isCheckpoint || items[i]!.isSlimmed) return i;
  }
  return -1;
}

export function cutCrossesNewerCheckpoint(items: CanonicalItem[], end: number): boolean {
  for (let i = end + 1; i < items.length; i += 1) {
    if (items[i]!.isCheckpoint || items[i]!.isSlimmed) return true;
  }
  return false;
}

function isUserBoundary(item: CanonicalItem | undefined): boolean {
  return Boolean(item && item.role === "user" && item.isGenuineUserBoundary);
}

// These items have no representation in a card. Never silently consume a
// developer/system instruction or a host notice during ordinary batching.
export function isPinnedMessage(item: CanonicalItem): boolean {
  return !!item.hasAttachment || item.role === "system" || (item.role === "user" && !item.isGenuineUserBoundary);
}

function spanTokens(items: CanonicalItem[], start: number, end: number): number {
  let sum = 0;
  for (let i = start; i <= end; i += 1) sum += items[i]?.tokens ?? 0;
  return sum;
}

function nonUserGain(items: CanonicalItem[], start: number, end: number): number {
  let gain = 0;
  for (let i = start; i <= end; i += 1) {
    const it = items[i];
    if (it && it.role !== "user" && it.role !== "system") {
      gain += it.tokens;
    }
  }
  return gain;
}

export function isBalanced(items: CanonicalItem[], start: number, end: number): boolean {
  if (start < 0 || end < start || end >= items.length) return false;
  if (!items[start]!.balancedBefore) return false;
  if (!items[end]!.balancedAfter) return false;
  // Double-check internal tool call/result closure within [start..end]
  const emitted = new Set<string>();
  const answered = new Set<string>();
  for (let i = start; i <= end; i += 1) {
    const it = items[i]!;
    for (const tc of it.toolCalls) emitted.add(tc.id);
    for (const rid of it.toolResultIds) answered.add(rid);
  }
  for (const id of emitted) {
    if (!answered.has(id)) return false;
  }
  for (const id of answered) {
    if (!emitted.has(id)) return false;
  }
  return true;
}

function walkOffTail(items: CanonicalItem[], end: number): number {
  let cur = end;
  while (cur >= 0) {
    const item = items[cur]!;
    if (item.isCheckpoint) return -1;
    const shortUser = isUserBoundary(item) && item.tokens < 400;
    if (item.role !== "assistant" && !shortUser) break;
    cur -= 1;
  }
  while (cur >= 0 && isUserBoundary(items[cur])) cur -= 1;
  if (cur >= 0 && items[cur]!.isCheckpoint) return -1;
  return cur;
}

function expandBack(
  items: CanonicalItem[],
  end: number,
  stopAt: number,
  opts: { crossUser: boolean; chunkMax: number },
): CutSpan {
  if (isPinnedMessage(items[end]!)) return { start: end, end, tokens: 0, gain: 0 };
  let start = end;
  let tokens = items[end]!.tokens;
  while (start > stopAt) {
    const prev = start - 1;
    const prevItem = items[prev]!;
    if (prevItem.isCheckpoint || isPinnedMessage(prevItem)) break;
    if (!opts.crossUser && isUserBoundary(prevItem)) break;
    // Allow extending past chunkMax ONLY if needed to close an open tool call pair
    const nextTokens = tokens + prevItem.tokens;
    const mustExtendForBalance = !items[start]!.balancedBefore;
    if (nextTokens > opts.chunkMax && !mustExtendForBalance) break;
    start = prev;
    tokens = nextTokens;
  }
  // If we stopped in an unbalanced middle, try shrinking start rightward to a balanced point
  while (start <= end && !isBalanced(items, start, end)) {
    start += 1;
  }
  if (start > end) {
    return { start: end, end, tokens: 0, gain: 0 };
  }
  return {
    start,
    end,
    tokens: spanTokens(items, start, end),
    gain: nonUserGain(items, start, end),
  };
}

export interface SelectCutOptions {
  engine: EngineMode;
  totalTokens: number;
  minTokens: number;
  chunkMin: number;
  chunkMax: number;
  pointerTokens: number;
  keepRounds: number;
  stopTokens: number;
  urgentTokens: number;
}

/**
 * Select the next single legal cut span strictly to the right of the latest checkpoint,
 * leaving the latest `keepRounds` completed tool rounds untouched.
 */
export function selectNextCut(
  items: CanonicalItem[],
  opts: SelectCutOptions,
): CutSpan | null {
  if (items.length === 0) return null;
  if (opts.totalTokens < opts.minTokens) return null;
  if (opts.totalTokens >= opts.stopTokens) return null;

  const lastCkpt = lastCheckpointIndex(items);
  const lowerBound = lastCkpt + 1;

  // Reserve the latest `keepRounds` completed tool rounds at the tail.
  const rounds = finishedToolRounds(items).filter((r) => r.start > lastCkpt);
  const kept = opts.keepRounds > 0 ? rounds.slice(-opts.keepRounds) : [];
  let maxEnd = items.length - 1;
  if (kept.length > 0) {
    maxEnd = kept[0]!.start - 1;
  }

  // First user message stays untouched as task anchor whenever possible.
  const firstUser = items.findIndex((it) => isUserBoundary(it));
  const lastUser = (() => {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (isUserBoundary(items[i])) return i;
    }
    return -1;
  })();

  const floor = Math.max(lowerBound, firstUser >= 0 ? firstUser + 1 : 0);
  if (maxEnd < floor) return null;

  const isCloud = opts.engine === "cloud";
  const canCutBatch = !isCloud || opts.totalTokens >= opts.urgentTokens ||
    spanTokens(items, floor, maxEnd) >= Math.max(opts.chunkMin * 8, 8000);

  // Oversized results bypass batching. Long reads share the ordinary cloud threshold.
  // Advance from the oldest eligible read. Once a card is committed, earlier
  // reads can never be compacted without invalidating that checkpoint.
  for (const round of rounds) {
    if (round.start < floor || round.end > maxEnd) continue;
    if (lastUser >= round.start && lastUser <= round.end) continue;
    if (!isBalanced(items, round.start, round.end)) continue;

    // Check oversized single successful tool result -> pointer-only cut of this round
    const hasOversizedNonError = (() => {
      for (let k = round.start; k <= round.end; k += 1) {
        const it = items[k]!;
        if (it.role === "tool" && it.tokens > opts.pointerTokens && !isToolFailure(it.text, it.isError)) {
          return true;
        }
      }
      return false;
    })();

    if (hasOversizedNonError) {
      return {
        start: round.start,
        end: round.end,
        tokens: round.tokens,
        gain: nonUserGain(items, round.start, round.end),
        pointerOnly: true,
      };
    }

    if (canCutBatch && round.tokens <= opts.chunkMax && roundHasLongRead(items, round, opts.chunkMin)) {
      return {
        start: round.start,
        end: round.end,
        tokens: round.tokens,
        gain: nonUserGain(items, round.start, round.end),
        longRead: true,
      };
    }
  }

  if (!canCutBatch) return null;

  let end = walkOffTail(items, maxEnd);
  if (end < floor) return null;
  if (cutCrossesNewerCheckpoint(items, end)) return null;

  // Prefer newest phase after latest user boundary
  const phaseStop = isCloud ? floor : Math.max(floor, lastUser + 1);
  if (end >= phaseStop) {
    const phase = expandBack(items, end, phaseStop, {
      crossUser: false,
      chunkMax: opts.chunkMax,
    });
    if (
      phase.gain >= opts.chunkMin &&
      phase.tokens <= opts.chunkMax &&
      !(lastUser >= phase.start && lastUser <= phase.end) &&
      isBalanced(items, phase.start, phase.end)
    ) {
      return phase;
    }
  }

  // Cloud fallback: retreat strictly before lastUser (keep older user messages as JSON in card)
  if (isCloud && lastUser > floor) {
    let beforeUser = Math.min(end, lastUser - 1);
    while (beforeUser >= floor && (isUserBoundary(items[beforeUser]) || items[beforeUser]!.isCheckpoint)) {
      beforeUser -= 1;
    }
    if (beforeUser >= floor && !cutCrossesNewerCheckpoint(items, beforeUser)) {
      const extended = expandBack(items, beforeUser, floor, {
        crossUser: true,
        chunkMax: opts.chunkMax,
      });
      if (
        extended.gain >= opts.chunkMin &&
        extended.tokens <= opts.chunkMax &&
        !(lastUser >= extended.start && lastUser <= extended.end) &&
        isBalanced(items, extended.start, extended.end)
      ) {
        return extended;
      }
    }
  }

  return null;
}
