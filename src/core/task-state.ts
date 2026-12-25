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
const anchorFileRe =
  /(?:^|\/)(?:types?\.[^/]+|[^/]+\.d\.ts|schemas?\.[^/]+|interfaces?\.[^/]+|protocols?\.[^/]+|contracts?\.[^/]+|package\.json|tsconfig(?:\.[^/]+)?\.json|pyproject\.toml|Cargo\.toml|go\.mod|AGENTS\.md|CLAUDE\.md|README\.md)$/i;
const ANCHOR_MAX_TOKENS = 3500;
const symbolTokenRe = /`([A-Za-z_$][\w$]{2,64})`|\b([a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+|[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\b/g;

function extractQuerySymbols(text: string): Set<string> {
  const out = new Set<string>();
  const cleaned = text.slice(0, 4096).replace(filePattern, " ");
  for (const m of cleaned.matchAll(symbolTokenRe)) {
    const sym = m[1] ?? m[2];
    if (sym && sym.length >= 3 && sym.length <= 64) out.add(sym);
    if (out.size >= 16) break;
  }
  return out;
}

function definesAnySymbol(text: string, symbols: ReadonlySet<string>): boolean {
  if (!symbols.size || !text) return false;
  // Fast pre-check before line scan.
  const present: string[] = [];
  for (const sym of symbols) {
    if (text.includes(sym)) present.push(sym);
  }
  if (!present.length) return false;
  for (const raw of text.slice(0, 64_000).split("\n")) {
    const line = raw.replace(/^\s*\d+(?:: ?|\t|\| ?)/, "").trim();
    if (!line || line.length > 260) continue;
    const def =
      /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:pub(?:\([^)]+\))?\s+)?(?:function\s*\*?|class|interface|type|enum|const|let|var|def|fn|func|struct|trait)\s+([A-Za-z_$][\w$]*)/.exec(line) ??
      /^(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][\w$]*)\s*\([^)\n]{0,120}\)\s*(?::\s*[^={\n]{1,60})?\s*\{/.exec(line);
    if (def?.[1] && symbols.has(def[1])) return true;
  }
  return false;
}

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
  const mentionCounts = new Map<string, number>();
  let latestTaskText = "";
  function user(text: string) {
    latestTaskText = text;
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
    if (item.role === "assistant" && item.text) {
      for (const path of new Set(files(item.text))) {
        const base = path.split("/").at(-1)!;
        mentionCounts.set(path, (mentionCounts.get(path) ?? 0) + 1);
        if (base !== path) mentionCounts.set(base, (mentionCounts.get(base) ?? 0) + 1);
      }
    }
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
  const currentSymbols = extractQuerySymbols(latestTaskText);
  if (currentSymbols.size > 0) {
    for (const item of items) {
      if (item.role !== "tool" || item.isSlimmed || !isRead(item) || !item.command) continue;
      if (definesAnySymbol(item.text, currentSymbols)) {
        for (const path of files(item.command)) current.add(path);
      }
    }
  }
  function activeRead(it: CanonicalItem, includeCurrent=true) {
    if (!isRead(it)) return false;
    return files(it.command ?? "").some(path => {
      const name = path.split("/").at(-1)!;
      return (includeCurrent?[edited, constraints, current]:[edited,constraints]).some(set => set.has(path) || set.has(name));
    });
  }
  /** Protect compact architectural/contract anchor files and frequently referenced read-only specs. */
  function anchorRead(it: CanonicalItem) {
    if (!isRead(it) || it.tokens > ANCHOR_MAX_TOKENS) return false;
    return files(it.command ?? "").some(path => {
      const name = path.split("/").at(-1)!;
      return anchorFileRe.test(path) || (mentionCounts.get(path) ?? 0) >= 2 || (mentionCounts.get(name) ?? 0) >= 2;
    });
  }
  return { activeRead, anchorRead, resolved, verificationLogs, unresolved: unresolved.size, edited: edited.size, constraints: constraints.size };
}
