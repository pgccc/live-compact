import { exitCodeOf, isToolFailure } from "./cards.js";
import type { CanonicalItem, CutRecord } from "./types.js";
import type { ToolRound } from "./plan.js";

// Recompute from the visible branch. No persistent path or command index.
const filePattern = /(?:[\w@.-]+\/)*[\w-]+(?:\.[\w-]+)+/gu;
const edit = /^(?:edit|write|write_file|apply_patch|multiedit|replace|update_file)$/i;
const reader = /^(?:read|read_file|view_file|cat|get_file|view_code_item)$/i;
const verify = /\b(?:test|tests|pytest|jest|vitest|check|build|tsc|typecheck|lint)\b/i;
const failed = /(?:^\s*FAIL\b|\b[1-9]\d* failed\b|\bTS\d{4}:|Traceback|AssertionError|测试失败|编译失败)/im;
const passed = /(?:^\s*PASS\b|\b[1-9]\d* passed\b|tests? passed|build succeeded|全部通过)/im;

function files(text: string) {
  return [...text.slice(0, 8192).matchAll(filePattern)].map(m => m[0].replace(/^\.\//,""));
}

export function isRead(it: CanonicalItem) {
  return reader.test(it.toolName ?? "") || /^(?:cat|head|tail|sed\s+-n|less)\s/.test(it.command?.trim() ?? "");
}

function readKey(it: CanonicalItem) {
  if (it.role !== "tool" || !it.command || !isRead(it)) return;
  return JSON.stringify([it.toolName, it.command.trim()]);
}

// A read that already existed when the card was committed isn't evidence of
// a subsequent re-read. Even a later match cannot prove causality.
export function postCutReads(items: CanonicalItem[], rounds: ToolRound[], cuts: CutRecord[],
                             ranges: {origStart:number; origEnd:number}[]) {
  const removed = new Map<string, number>();
  for (const [i, range] of ranges.entries()) {
    const committed = cuts[i]?.committedRounds;
    if (committed === undefined) continue;
    for (let j = range.origStart; j <= range.origEnd; j++) {
      const key = readKey(items[j]!);
      if (key && !removed.has(key)) removed.set(key, committed);
    }
  }
  const later = new Set<CanonicalItem>();
  if (removed.size) for (const [index, round] of rounds.entries()) {
    for (let i = round.start; i <= round.end; i++) {
      const item = items[i]!;
      const key = readKey(item);
      if (key && index >= (removed.get(key) ?? Infinity)) later.add(item);
    }
  }
  return later;
}

export function taskState(items: CanonicalItem[], pending?: string) {
  const edited = new Set<string>(), constraints = new Set<string>(), current = new Set<string>();
  const unresolved = new Set<string>();
  const resolved = new Set<CanonicalItem>();
  const verificationLogs = new Set<CanonicalItem>();
  function user(text: string) {
    current.clear();
    for (const part of text.slice(0, 8192).split(/[。！\n;]/)) {
      const uncertain = /[?？]|是否|没有|尚未|不允许|不可以|不要取消|不能|\b(?:not|never|if)\b/i.test(part);
      const release = /取消限制|解除限制|允许修改|可以修改|\b(?:may now edit|lift the restriction)\b/i.test(part);
      const keep = /不得|禁止|不要修改|必须保留|保留原文|不可修改|\b(?:must keep|do not (?:edit|change)|never (?:edit|modify))\b/i.test(part);
      const finished = /已经完成|已解决|不再处理|\b(?:work complete|issue resolved|done with)\b/i.test(part);
      for (const path of files(part)) {
        if (finished && !uncertain) edited.delete(path);
        else current.add(path);
        if (keep) constraints.add(path);
        else if (release && !uncertain) constraints.delete(path);
      }
    }
  }
  for (const item of items) {
    if (item.isGenuineUserBoundary) user(item.text);
    for (const call of item.toolCalls) {
      if (edit.test(call.name) || /(?:\bsed -i\b|\btee\s|(?:^|\s)>>?\s|\*\*\* (?:Update|Add|Delete) File:)/.test(call.command))
        for (const path of files(call.command)) edited.add(path);
    }
    if (item.role !== "tool" || !item.command || isRead(item) || !verify.test(item.command)) continue;
    const key = JSON.stringify([item.toolName, item.command.trim()]);
    const error = isToolFailure(item.text, item.isError) || failed.test(item.text);
    if (error) {
      unresolved.add(key);
      continue;
    }
    if (exitCodeOf(item.text) !== 0 && !passed.test(item.text)) continue;
    verificationLogs.add(item);
    if (unresolved.delete(key)) resolved.add(item);
  }
  if (pending) user(pending);
  function activeRead(it: CanonicalItem, includeCurrent=true) {
    if (!isRead(it)) return false;
    return files(it.command ?? "").some(path => {
      const name = path.split("/").at(-1)!;
      return (includeCurrent?[edited, constraints, current]:[edited,constraints]).some(set => set.has(path) || set.has(name));
    });
  }
  return { activeRead, resolved, verificationLogs, unresolved: unresolved.size, edited: edited.size, constraints: constraints.size };
}
