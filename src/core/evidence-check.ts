import { sha256Hex } from "./tokens.js";

/** Only for a single literal answer backed by a complete, verified search.
 * This object can contain private tool data. Never serialize it to stats. */
export interface ExactEvidence {
  kind: "log" | "line" | "setting";
  key: string;
  field?: string;
  value: string;
  refId: string;
  file?: string;
  index: number;
  line: number;
  fileLine?: number;
}

/** Keep only a short-lived comparison key between host events. */
export function evidenceDigest(evidence: ExactEvidence) {
  return { digest: sha256Hex(evidence.value.trim()) };
}

/** This classifies an answer only. It never rewrites a response or retries a
 * request. A refusal on a missing or competing source is not an error. */
export function checkEvidenceAnswer(evidence: ExactEvidence | { digest: string } | "ambiguous" | undefined, answer: string) {
  if (!evidence || evidence === "ambiguous" || !answer.trim()) return "unchecked";
  const expected = "digest" in evidence ? evidence : evidenceDigest(evidence);
  if (sha256Hex(answer.trim()) === expected.digest) return "match";
  return answer.trim() === "UNKNOWN" ? "refusal" : "mismatch";
}

// A filename mentioned by an arbitrary shell expression is not its source.
// Accept a single plain file argument or a simple non-transforming read only.
export function readSourcePath(command: string | undefined) {
  if (!command || command.length > 4096 || /[\r\n]/.test(command)) return;
  const read = /^(?:(?:cat|read)\s+(?:--\s+)?|sed\s+-n\s+'\d+,\d+p'\s+)?(?!-)([\w./-]+\.[a-zA-Z]\w{0,11})$/.exec(command.trim());
  const path = read?.[1]?.replace(/^\.\//, "");
  if (path && !path.split("/").includes("..")) return path;
}

/** One explicitly named event followed by exactly one field/value pair.
 * Multi-record lines, prose, malformed identifiers and substitutions are not
 * a safe basis for checking an answer. They can still be shown as raw text. */
export function logValue(text: string, key: string, field: RegExp) {
  const start = text.indexOf(key);
  if (start < 0 || !/^(?:任务\s+|(?:worker|event|name)\s*[:=]\s*)?$/i.test(text.slice(0, start))) return;
  const tail = text.slice(start + key.length);
  const match = field.exec(tail);
  if (!match || !/^\s+$/.test(tail.slice(0, match.index))) return;
  const value = /^(?:\s*[:=：]\s*|\s+)([a-zA-Z0-9][\w.:-]{0,127})$/.exec(tail.slice(match.index + match[0].length))?.[1];
  if (!value || /^(?:unknown|null|none|undefined|missing|redacted)$/i.test(value) || /[.:-]$/.test(value)) return;
  return { field: match[0], value };
}

// DSH can return the canonical macOS system root while the request uses
// its public alias. Compare the entire path without accessing historical files.
function systemPath(path: string) {
  return process.platform === "darwin" ? path.replace(/^\/private(?=\/(?:var|tmp|etc)\/)/, "") : path;
}

// DSH read() wraps file data and prefixes every row with its file line.
// Require the expected path, complete envelope, consecutive numbering and
// EOF count before stripping anything. A shell result can contain lookalikes.
export function numberedRead(command: string | undefined, lines: string[]) {
  const path = readSourcePath(command);
  const reported = /^<path>([^<>]+)<\/path>$/.exec(lines[0] ?? "")?.[1];
  if (!path || command?.trim().replace(/^\.\//, "") !== path ||
      !reported || systemPath(reported) !== systemPath(path) || lines[1] !== "<type>file</type>" ||
      lines[2] !== "<content>" || lines.at(-1) !== "</content>" || lines.at(-3) !== "") return;
  const total = Number(/^\(End of file - total (\d+) lines\)$/.exec(lines.at(-2) ?? "")?.[1]);
  const first = total - (lines.length - 6) + 1;
  if (!Number.isSafeInteger(total) || first < 1 || lines.length <= 6) return;
  for (let i = 3; i < lines.length - 3; i++) {
    if (!lines[i]!.startsWith((first + i - 3) + ": ")) return;
  }
  return first;
}

// Only literal top-level numeric and boolean settings are safe to verify.
// No interpolation, nested tables, escaped keys, object merging or expressions.
export function settingValue(text: string, key: string, file: string) {
  const match = /\.json$/i.test(file)
    ? /^\{?\s*"([\w-]+)"\s*:\s*(true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?)\s*[,}]?$/.exec(text)
    : /^([\w-]+)\s*=\s*(true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?)$/.exec(text);
  if (match?.[1] === key) return match[2];
}

export function flatSettings(lines: string[], file: string) {
  if (/\.toml$/i.test(file)) {
    return lines.every(line => !line.trim() || line.trim().startsWith("#") ||
      /^[\w-]+\s*=\s*(?:true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?)$/.test(line.trim()));
  }
  if (!/\.json$/i.test(file)) return false;
  const text = lines.join("\n").trim();
  if (!text.startsWith("{") || !text.endsWith("}") || /[{}[\]\\]/.test(text.slice(1, -1))) return false;
  try {
    JSON.parse(text);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}
