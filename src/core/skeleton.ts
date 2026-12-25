/**
 * Unified structure-preserving tool output skeletonizer (Tier 1 & Tier 2).
 *
 * Replaces mechanical head(2)+tail(6) truncation with language/format-aware
 * structural outlines (imports, exported symbols, class/function signatures
 * with true line ranges, directory/file search summaries, and log metrics).
 *
 * Design invariants:
 * - Zero heavy dependencies, pure deterministic linear scans.
 * - Zero cryptic decoding syntax (no ¤/§/@0 indirection that taxes LLM reasoning).
 * - True 1-based source line numbers so `live_compact_recall(ref_id, start_line)`
 *   can fetch exact implementation details in a single call.
 * - Neutral, low-noise framing that avoids triggering overly defensive model behavior.
 */

import { numberedRead } from "./evidence-check.js";
import type { CanonicalItem } from "./types.js";

export const SLIM_MARK = "[live-compact:slim]";
export const SLIM_BODY_BUDGET = 3200;

export function isSlimmedText(text: string): boolean {
  return String(text || "").includes(SLIM_MARK);
}

const CODE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|cs|c|h|cc|cpp|hpp|swift|rb|php|sh|bash|zsh|vue|svelte|sql)$/i;
const DOC_EXT_RE = /\.(?:md|mdx|rst|txt)$/i;
const DATA_EXT_RE = /\.(?:json|jsonc|ya?ml|toml)$/i;
const SEARCH_TOOL_RE = /^(?:grep|glob|search|list_files|ls|find|search_files|list_dir|rg)$/i;
const SEARCH_CMD_RE = /^(?:rg|grep|find|ls|tree|git\s+(?:ls-files|log|status|grep))\b/i;

const CODE_SIG_PATTERNS: RegExp[] = [
  // TS/JS/JSX/TSX classes, interfaces, types, enums, functions, exported const fns
  /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|interface|type|enum|function\s*\*?|namespace)\s+[A-Za-z_$][\w$]*/,
  /^\s*export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b|\{|\[|new\b|[A-Za-z_$])/,
  // Class methods (indented 2-4 spaces) in TS/JS/Java/C#/Kotlin/Swift
  /^(?:  |\t)(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|abstract\s+|async\s+|get\s+|set\s+)*[A-Za-z_$][\w$]*\s*(?:<[^>\n]{1,60}>)?\s*\([^)\n]{0,120}\)\s*(?::\s*[^={\n]{1,60})?\s*\{/,
  // Python classes and defs (top-level or 1-level indented method)
  /^(?:    |\t)?(?:async\s+)?(?:def|class)\s+[A-Za-z_]\w*\s*[:(]/,
  // Go funcs, types, const blocks
  /^\s*(?:func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\(|type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b)/,
  // Rust fn, struct, enum, trait, impl, mod, type
  /^\s*(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|impl|mod|type)\s+[A-Za-z_]\w*/,
  // Java/C#/C++/Swift/Ruby/PHP/Shell top-level declarations
  /^\s*(?:public|private|protected|internal|final|static|open|func|module|def|sub|function)\s+[A-Za-z_][\w.:<>-]*\s*[\({:]/,
];

const IMPORT_RE =
  /^\s*(?:import\s|from\s+\S+\s+import\s|export\s+\{[^}]*\}\s+from\s|export\s+\*\s+from\s|use\s+[\w:]+|package\s+\S+|#include\s|require\s*\()/;

const SUMMARY_LINE_RE =
  /(?:Tests?:|Test Suites?:|\d+\s+(?:passed|failed|skipped|errors?|warnings?)|built in\s|Done in\s|Finished\s|Compiling\s|PASS\b|FAIL(?:ED)?\b|ERROR\b|WARN(?:ING)?\b|\[exit code:)/i;

const CONTROL_KEYWORD_RE =
  /^\s*(?:if|for|while|switch|catch|else|return|throw|new|case|default|await|yield|try)\b/;

function clip(line: string, maxLen = 140): string {
  const s = line.replace(/\t/g, "  ").trimEnd();
  return s.length > maxLen ? `${s.slice(0, maxLen)} …` : s;
}

interface UnwrappedLines {
  file?: string;
  firstLine: number;
  totalLines: number;
  lines: string[];
}

function extractFileName(command?: string, text?: string): string | undefined {
  if (command) {
    const trimmed = command.trim();
    const pathMatch = trimmed.match(/(?:^|\s)([~./\w@-]+(?:\/[\w.@-]+)*\.[A-Za-z0-9]{1,12})(?::\d+)?(?:\s|$)/);
    if (pathMatch?.[1]) return pathMatch[1].replace(/^\.\//, "");
  }
  if (text?.startsWith("<path>")) {
    const m = /^<path>([^\n<]+)<\/path>/.exec(text);
    if (m?.[1]) return m[1].trim().replace(/^\.\//, "");
  }
  return undefined;
}

/**
 * Unwrap DSH `<path>...<content>` envelopes and strip sequential `N: ` / `N:` / `N\t` / `N| `
 * line-number prefixes while retaining true 1-based source line numbers.
 */
function unwrapToolLines(text: string, command?: string): UnwrappedLines {
  const raw = String(text || "").replace(/\n+$/, "");
  const all = raw ? raw.split("\n") : [];
  const file = extractFileName(command, raw);

  // Step 1: unwrap DSH <path>...<content>...</content> envelope regardless of relative vs absolute path match.
  let body = all;
  if (raw.startsWith("<path>") && all.length >= 6) {
    const start = numberedRead(command, all);
    if (start) {
      const stripped = all.slice(3, -3).map((line, i) => line.slice(String(start + i).length + 2));
      return { file, firstLine: start, totalLines: stripped.length, lines: stripped };
    }
    const contentIdx = all.indexOf("<content>");
    const endIdx = all.lastIndexOf("</content>");
    if (contentIdx >= 0 && endIdx > contentIdx) {
      body = all.slice(contentIdx + 1, endIdx).filter((l) => !/^\(End of file\b/.test(l.trim()));
      while (body.length > 0 && body.at(-1) === "") body.pop();
    }
  }

  // Step 2: strip sequential line numbers ("12: code", "12:" for blank lines, "12| code", "12\tcode").
  const lineNumRe = /^\s*(\d+)(?:: ?|\t|\| ?)(.*)$/;
  if (body.length >= 4) {
    const sample = body.slice(0, Math.min(12, body.length));
    const parsed = sample.map((l) => lineNumRe.exec(l));
    if (parsed.every((m, idx) => m && Number(m[1]) === Number(parsed[0]![1]) + idx)) {
      const firstLine = Number(parsed[0]![1]);
      const stripped: string[] = [];
      let sequential = true;
      for (let i = 0; i < body.length; i += 1) {
        const m = lineNumRe.exec(body[i]!);
        if (!m || Number(m[1]) !== firstLine + i) {
          sequential = false;
          break;
        }
        stripped.push(m[2]!);
      }
      if (sequential) {
        return { file, firstLine, totalLines: stripped.length, lines: stripped };
      }
    }
  }

  return { file, firstLine: 1, totalLines: body.length, lines: body };
}

function isCodeSignature(line: string): boolean {
  if (!line || line.length > 260) return false;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) return false;
  if (CONTROL_KEYWORD_RE.test(trimmed)) return false;
  return CODE_SIG_PATTERNS.some((re) => re.test(line));
}

function extractCodeSkeleton(unwrapped: UnwrappedLines, budget: number): string[] {
  const { lines, firstLine } = unwrapped;
  const imports: string[] = [];
  const symbols: Array<{ start: number; end: number; header: string }> = [];
  const testSummaries: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (imports.length < 16 && IMPORT_RE.test(line)) {
      imports.push(`L${firstLine + i}: ${clip(line, 110)}`);
      continue;
    }
    if (isCodeSignature(line)) {
      symbols.push({ start: i, end: i, header: clip(line, 128) });
      continue;
    }
    if (testSummaries.length < 2 && /^\s*(?:Tests?:|Test Suites?:|\d+\s+passed\b)/i.test(line)) {
      testSummaries.push(`L${firstLine + i}: ${clip(line, 120)}`);
    }
  }

  // Estimate end line of each symbol using next sibling/top-level boundary.
  for (let s = 0; s < symbols.length; s += 1) {
    const cur = symbols[s]!;
    const curIndent = lines[cur.start]!.length - lines[cur.start]!.trimStart().length;
    let end = s + 1 < symbols.length ? symbols[s + 1]!.start - 1 : lines.length - 1;
    for (let next = s + 1; next < symbols.length; next += 1) {
      const nextIndent = lines[symbols[next]!.start]!.length - lines[symbols[next]!.start]!.trimStart().length;
      if (nextIndent <= curIndent) {
        end = symbols[next]!.start - 1;
        break;
      }
    }
    while (end > cur.start) {
      const t = lines[end]!.trim();
      if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("#")) {
        end -= 1;
      } else {
        break;
      }
    }
    cur.end = end;
  }

  const out: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    if (used + line.length + 1 > budget) return false;
    out.push(line);
    used += line.length + 1;
    return true;
  };

  if (imports.length > 0) {
    const shownImports = imports.slice(0, 6);
    push(`Imports (${imports.length}):`);
    for (const imp of shownImports) {
      if (!push(`  ${imp}`)) break;
    }
    if (imports.length > shownImports.length) {
      push(`  … (+${imports.length - shownImports.length} more imports)`);
    }
  }

  if (symbols.length > 0) {
    push(`Outline (${symbols.length} symbols; numbered "N: ..." blocks below are exact verbatim source ready for direct reference/patching; single-line "Lx-Ly:" entries are collapsed):`);
    let omitted = 0;
    let inlineBudget = Math.floor(budget * 0.72);
    for (const sym of symbols) {
      const spanLen = sym.end - sym.start + 1;
      const range = sym.end > sym.start
        ? `L${firstLine + sym.start}-L${firstLine + sym.end}`
        : `L${firstLine + sym.start}`;
      // Inline compact/core declarations (constants, enums, interfaces, short-to-medium functions <= 24 lines)
      // verbatim with native "N: code" lines (no extra indentation) so models can reason and patch directly.
      const isInlineable = spanLen >= 2 && spanLen <= 24;
      if (isInlineable && inlineBudget > 0) {
        const bodyLines = lines.slice(sym.start, sym.end + 1).map((l, off) =>
          `${firstLine + sym.start + off}: ${clip(l, 128)}`,
        );
        const blockCost = bodyLines.reduce((sum, l) => sum + l.length + 1, 0);
        if (blockCost <= 1050 && blockCost <= inlineBudget && used + blockCost <= budget) {
          for (const bl of bodyLines) push(bl);
          inlineBudget -= blockCost;
          continue;
        }
      }
      if (!push(`  ${range}: ${sym.header}`)) {
        omitted += 1;
      }
    }
    if (omitted > 0) {
      push(`  … (+${omitted} more symbols archived)`);
    }
  } else {
    // Low-symbol source (config / script / data table): show clear head + middle landmark + tail
    push("Preview (no top-level symbols detected):");
    const head = lines.slice(0, 6);
    for (let i = 0; i < head.length; i += 1) {
      if (!push(`  L${firstLine + i}: ${clip(head[i]!, 120)}`)) break;
    }
    if (lines.length > 14) {
      push(`  … (${lines.length - 12} middle lines archived) …`);
    }
    const tailStart = Math.max(head.length, lines.length - 6);
    for (let i = tailStart; i < lines.length; i += 1) {
      if (!push(`  L${firstLine + i}: ${clip(lines[i]!, 120)}`)) break;
    }
  }

  if (testSummaries.length > 0) {
    push("Summary:");
    for (const s of testSummaries) {
      if (!push(`  ${s}`)) break;
    }
  }

  return out;
}

function extractMarkdownSkeleton(unwrapped: UnwrappedLines, budget: number): string[] {
  const { lines, firstLine } = unwrapped;
  const out: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    if (used + line.length + 1 > budget) return false;
    out.push(line);
    used += line.length + 1;
    return true;
  };

  const headings: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (/^#{1,4}\s+\S/.test(trimmed)) {
      headings.push({ line: firstLine + i, text: clip(trimmed, 120) });
    }
  }

  if (headings.length > 0) {
    push(`Headings (${headings.length}):`);
    let omitted = 0;
    for (const h of headings) {
      if (!push(`  L${h.line}: ${h.text}`)) omitted += 1;
    }
    if (omitted > 0) push(`  … (+${omitted} more headings)`);
  } else {
    for (let i = 0; i < Math.min(6, lines.length); i += 1) {
      if (!push(`  L${firstLine + i}: ${clip(lines[i]!, 120)}`)) break;
    }
    if (lines.length > 12) push(`  … (${lines.length - 10} lines archived) …`);
    for (let i = Math.max(6, lines.length - 4); i < lines.length; i += 1) {
      if (!push(`  L${firstLine + i}: ${clip(lines[i]!, 120)}`)) break;
    }
  }
  return out;
}

function extractDataSkeleton(unwrapped: UnwrappedLines, budget: number): string[] {
  const { lines, firstLine } = unwrapped;
  const out: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    if (used + line.length + 1 > budget) return false;
    out.push(line);
    used += line.length + 1;
    return true;
  };

  const keys: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (
      /^(?:  )?"[^"\n]{1,64}"\s*:/.test(line) ||
      /^(?:  )?[A-Za-z0-9_.-]{1,64}\s*:/.test(line) ||
      /^\[[^\]]{1,80}\]\s*$/.test(line.trim())
    ) {
      keys.push(`  L${firstLine + i}: ${clip(line, 110)}`);
    }
  }

  if (keys.length > 0) {
    push(`Keys (${keys.length}):`);
    let omitted = 0;
    for (const k of keys) {
      if (!push(k)) omitted += 1;
    }
    if (omitted > 0) push(`  … (+${omitted} more keys archived)`);
  } else {
    for (let i = 0; i < Math.min(6, lines.length); i += 1) {
      if (!push(`  L${firstLine + i}: ${clip(lines[i]!, 120)}`)) break;
    }
    if (lines.length > 10) push(`  … (${lines.length - 10} lines archived) …`);
    for (let i = Math.max(6, lines.length - 4); i < lines.length; i += 1) {
      if (!push(`  L${firstLine + i}: ${clip(lines[i]!, 120)}`)) break;
    }
  }
  return out;
}

function extractSearchSkeleton(lines: string[], budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    if (used + line.length + 1 > budget) return false;
    out.push(line);
    used += line.length + 1;
    return true;
  };

  // Group grep/rg lines ("path:line:match") or file paths by file/directory.
  const byFile = new Map<string, { count: number; sample: string }>();
  let structuredHits = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const grepMatch = /^([^\s:][^:\n]{0,140}):(\d+):(.*)$/.exec(line);
    if (grepMatch) {
      structuredHits += 1;
      const file = grepMatch[1]!;
      const existing = byFile.get(file);
      if (existing) existing.count += 1;
      else byFile.set(file, { count: 1, sample: `L${grepMatch[2]}: ${clip(grepMatch[3]!.trim(), 90)}` });
      continue;
    }
    if (/^[~./\w@-]+(?:\/[\w.@-]+)+$/.test(line)) {
      structuredHits += 1;
      const slash = line.lastIndexOf("/");
      const dir = slash > 0 ? line.slice(0, slash) : ".";
      const existing = byFile.get(dir);
      if (existing) existing.count += 1;
      else byFile.set(dir, { count: 1, sample: line.slice(slash + 1) });
    }
  }

  if (structuredHits >= Math.max(4, Math.floor(lines.length * 0.4)) && byFile.size > 0) {
    const ranked = [...byFile.entries()].sort((a, b) => b[1].count - a[1].count);
    push(`Grouped matches (${lines.length} lines across ${byFile.size} paths):`);
    let omitted = 0;
    for (const [path, info] of ranked) {
      if (!push(`  ${path} (${info.count}) — ${info.sample}`)) omitted += 1;
    }
    if (omitted > 0) push(`  … (+${omitted} more paths archived)`);
    return out;
  }

  // Fallback for unstructured search output
  for (const l of lines.slice(0, 6)) {
    if (!push(`  ${clip(l, 120)}`)) break;
  }
  if (lines.length > 12) push(`  … (${lines.length - 12} middle lines archived) …`);
  for (const l of lines.slice(-6)) {
    if (!push(`  ${clip(l, 120)}`)) break;
  }
  return out;
}

function extractLogSkeleton(unwrapped: UnwrappedLines, budget: number): string[] {
  const { lines, firstLine } = unwrapped;
  const out: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    if (used + line.length + 1 > budget) return false;
    out.push(line);
    used += line.length + 1;
    return true;
  };

  // Detect high-repetition status/heartbeat logs for clean readable collapse (no ¤/§ codes)
  const statusLineRe = /^(?:\d[\d:.TZ+ -]{4,40}\s+)?\[?(?:INFO|DEBUG|TRACE|HEALTH|HEARTBEAT|OK)\b/i;
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const uniqueCount = new Set(nonEmpty).size;
  if (
    nonEmpty.length >= 20 &&
    uniqueCount <= Math.max(8, Math.floor(nonEmpty.length * 0.15)) &&
    nonEmpty.every((l) => statusLineRe.test(l.trim()))
  ) {
    const runs: Array<{ start: number; end: number; text: string }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i]!;
      const prev = runs.at(-1);
      if (prev && prev.text === text) prev.end = firstLine + i;
      else runs.push({ start: firstLine + i, end: firstLine + i, text });
    }
    if (runs.length <= 24) {
      push(`Collapsed runs (${lines.length} lines):`);
      for (const r of runs) {
        const label = r.end > r.start
          ? `L${r.start}-L${r.end} (×${r.end - r.start + 1})`
          : `L${r.start}`;
        if (!push(`  ${label}: ${clip(r.text, 120)}`)) break;
      }
      return out;
    }
  }

  // Extract notable summary/status/declaration lines from middle
  const highlights: string[] = [];
  for (let i = 2; i < lines.length - 6; i += 1) {
    const line = lines[i]!;
    if (line.length <= 220 && (SUMMARY_LINE_RE.test(line) || isCodeSignature(line))) {
      highlights.push(`  L${firstLine + i}: ${clip(line, 120)}`);
      if (highlights.length >= 8) break;
    }
  }

  for (let i = 0; i < Math.min(2, lines.length); i += 1) {
    if (!push(`  L${firstLine + i}: ${clip(lines[i]!, 120)}`)) break;
  }
  if (highlights.length > 0) {
    push("Key lines:");
    for (const h of highlights) {
      if (!push(h)) break;
    }
  }
  if (lines.length > 9) {
    push(`  … (${Math.max(0, lines.length - 8 - highlights.length)} lines archived) …`);
  }
  for (let i = Math.max(2, lines.length - 6); i < lines.length; i += 1) {
    if (!push(`  L${firstLine + i}: ${clip(lines[i]!, 120)}`)) break;
  }
  return out;
}

export interface SkeletonResult {
  kind: "code" | "doc" | "data" | "search" | "log";
  file?: string;
  totalLines: number;
  lines: string[];
}

/**
 * Extract a concise, structure-preserving skeleton for a non-error tool output.
 */
export function buildToolSkeleton(
  item: Pick<CanonicalItem, "toolName" | "command" | "text">,
  budget = 2200,
): SkeletonResult {
  const unwrapped = unwrapToolLines(item.text, item.command);
  const file = unwrapped.file;
  const isSearch =
    SEARCH_TOOL_RE.test(item.toolName ?? "") ||
    SEARCH_CMD_RE.test((item.command ?? "").trim());

  if (isSearch) {
    return {
      kind: "search",
      file,
      totalLines: unwrapped.totalLines,
      lines: extractSearchSkeleton(unwrapped.lines, budget),
    };
  }

  if (file && CODE_EXT_RE.test(file)) {
    return {
      kind: "code",
      file,
      totalLines: unwrapped.totalLines,
      lines: extractCodeSkeleton(unwrapped, budget),
    };
  }

  if (file && DOC_EXT_RE.test(file)) {
    return {
      kind: "doc",
      file,
      totalLines: unwrapped.totalLines,
      lines: extractMarkdownSkeleton(unwrapped, budget),
    };
  }

  if (file && DATA_EXT_RE.test(file)) {
    return {
      kind: "data",
      file,
      totalLines: unwrapped.totalLines,
      lines: extractDataSkeleton(unwrapped, budget),
    };
  }

  // Heuristic code detection when command lacks a clear extension
  const codeHits = unwrapped.lines.slice(0, 80).filter((l) => isCodeSignature(l) || IMPORT_RE.test(l)).length;
  if (codeHits >= 3) {
    return {
      kind: "code",
      file,
      totalLines: unwrapped.totalLines,
      lines: extractCodeSkeleton(unwrapped, budget),
    };
  }

  return {
    kind: "log",
    file,
    totalLines: unwrapped.totalLines,
    lines: extractLogSkeleton(unwrapped, budget),
  };
}

/**
 * Build an in-place slimmed replacement for a single non-error `tool_result` item (Tier 1).
 * Keeps the surrounding assistant reasoning and tool_call untouched.
 */
export function buildSlimToolResult(
  item: CanonicalItem,
  opts: {
    refId: string;
    localRecallOnly?: boolean;
    requiredEvidence?: string;
    budget?: number;
  },
): string {
  const budget = opts.budget ?? SLIM_BODY_BUDGET;
  const headerLines: string[] = [
    `${SLIM_MARK} 引用编号: ${opts.refId} (${item.toolName || "tool"}, ~${item.tokens} tokens)`,
  ];
  const skeleton = buildToolSkeleton(item, Math.max(800, budget - 420));
  if (skeleton.file) {
    headerLines.push(`文件: ${skeleton.file} (${skeleton.totalLines} 行，完整原文已归档)`);
  } else if (item.command) {
    headerLines.push(`命令: ${clip(item.command.split("\n")[0]!, 100)} (${skeleton.totalLines} 行，完整原文已归档)`);
  } else {
    headerLines.push(`工具输出 (${skeleton.totalLines} 行，完整原文已归档)`);
  }

  const footer = opts.localRecallOnly
    ? `完整原文在本地备份 ${opts.refId}；上方展开的代码行即原始源码，仅需查看被折叠区间时再核实。`
    : `上方逐行展开的代码块为原始源码，可直接引用或修改；仅需查看被折叠（Lx-Ly）区间时，再调用 live_compact_recall(ref_id="${opts.refId}", start_line=..., limit=...)。`;

  const parts = [
    headerLines.join("\n"),
    skeleton.lines.join("\n"),
    opts.requiredEvidence ? opts.requiredEvidence.trim() : "",
    footer,
  ].filter(Boolean);

  return parts.join("\n\n");
}
