#!/usr/bin/env node
/**
 * Antigravity (AGY) 1P Hook Adapter (`PostToolUse` with `overwriteResult`).
 *
 * When AGY runs on Magpie / Enterprise Gateway (`openai` or `gemini` wire protocol),
 * it automatically gets full Tier 1 delayed Live Compact via the gateway hook/proxy.
 *
 * When AGY runs on 1P Google Sign-In (no gateway), this official `hooks.json` PostToolUse
 * handler provides Tier 2 Ingress Compact:
 * 1. Receives PostToolUse payload on stdin (toolCall.id, toolCall.name, toolCall.args, error, transcriptPath, conversationId).
 * 2. If the tool failed (`error` present), immediately returns `{}` (never touch failures).
 * 3. Reads `transcript_full.jsonl` beside `transcriptPath` to locate the completed tool output for `toolCall.id`.
 * 4. If output is non-error and exceeds `agyIngressMinTokens` (default 8,000 tokens):
 *    - Writes fail-closed SHA-256 verified backup to ShadowStore.
 *    - Returns `{ "overwriteResult": "<deterministic ingress card + ref_id>" }` so model sees compact summary
 *      and can call `live_compact_recall(ref_id)` for exact lines.
 * 5. Because replacement occurs before entering history, prefix cache remains 100% stable across future turns.
 */

import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveConfig, type PartialConfigInput } from "../core/config.js";
import { protectedEvidence } from "../core/continuity.js";
import { buildSingleToolIngressCard } from "../core/plan.js";
import { generateRefId, ShadowStore } from "../core/shadow.js";
import { estimateTextTokens } from "../core/tokens.js";

export interface AgyPostToolUseInput {
  model?: string;
  conversationId?: string;
  transcriptPath?: string;
  stepIdx?: number;
  error?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

export interface AgyPostToolUseOutput {
  overwriteResult?: string;
}

const SKIP_TOOLS = new Set([
  "live_compact_recall",
  "live_compact_status",
  "live_compact_list",
  "update_focus",
  "update_steps",
  "ask_question",
]);
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

function extractCommandArg(args?: Record<string, unknown>): string {
  if (!args || typeof args !== "object") return "";
  for (const k of ["CommandLine", "Path", "command", "path", "query", "url"]) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function readTranscriptTail(path: string): string {
  const fd = openSync(path, "r");
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return "";
    const length = Math.min(stats.size, TRANSCRIPT_TAIL_BYTES);
    const offset = stats.size - length;
    const buffer = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    while (bytesRead < length) {
      const count = readSync(fd, buffer, bytesRead, length - bytesRead, offset + bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }

    const tail = buffer.subarray(0, bytesRead);
    // Discard the leading fragment before decoding, including any split UTF-8 sequence.
    const firstNewline = offset > 0 ? tail.indexOf(0x0a) : -1;
    if (offset > 0 && firstNewline === -1) return "";
    return tail.toString("utf8", firstNewline + 1);
  } finally {
    closeSync(fd);
  }
}

/**
 * Search `transcript_full.jsonl` (falling back to `transcriptPath`) from the tail
 * for the tool output matching `toolCallId` or `stepIdx`.
 */
export function findToolOutputInTranscript(
  transcriptPath: string | undefined,
  toolCallId: string,
  stepIdx?: number,
): string | null {
  if (!transcriptPath) return null;
  const fullCandidate = join(dirname(transcriptPath), "transcript_full.jsonl");
  const candidates = [fullCandidate, transcriptPath].filter(
    (p, idx, arr) => existsSync(p) && arr.indexOf(p) === idx,
  );
  if (candidates.length === 0) return null;

  for (const target of candidates) {
    let raw: string;
    try {
      raw = readTranscriptTail(target);
    } catch {
      continue;
    }

    const lines = raw.trim().split("\n");
    const windowStart = Math.max(0, lines.length - 60);

    // Pass 1: exact toolCallId match first (unambiguous)
    if (toolCallId) {
      for (let i = lines.length - 1; i >= windowStart; i -= 1) {
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(lines[i]!) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (entry.tool_call_id === toolCallId || entry.toolCallId === toolCallId) {
          if (typeof entry.content === "string" && entry.content.length > 0) return entry.content;
        }
        for (const field of ["tool_results", "tool_calls"]) {
          const val = entry[field];
          if (!Array.isArray(val)) continue;
          for (const item of val) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            if (rec.id === toolCallId || rec.tool_call_id === toolCallId || rec.toolCallId === toolCallId) {
              const text = rec.output ?? rec.result ?? rec.content;
              if (typeof text === "string" && text.length > 0) return text;
            }
          }
        }
      }
    }

    // Pass 2: fallback by stepIdx only when toolCallId was not provided
    if (!toolCallId && typeof stepIdx === "number") {
      for (let i = lines.length - 1; i >= windowStart; i -= 1) {
        try {
          const entry = JSON.parse(lines[i]!) as Record<string, unknown>;
          if (entry.step_index === stepIdx && typeof entry.content === "string" && entry.content.length > 0) {
            return entry.content;
          }
        } catch {}
      }
    }
  }

  return null;
}

export function processAgyPostToolUse(
  input: AgyPostToolUseInput,
  options: PartialConfigInput = {},
): AgyPostToolUseOutput {
  const cfg = resolveConfig(options);
  if (!cfg.enabled) return {};

  // Never alter errored tool outputs
  if (input.error && input.error.trim().length > 0) return {};

  const toolName = input.toolCall?.name || "";
  const toolCallId = input.toolCall?.id || "";
  if (!toolName || SKIP_TOOLS.has(toolName)) return {};

  const output = findToolOutputInTranscript(input.transcriptPath, toolCallId, input.stepIdx);
  if (!output) return {};

  const originalTokens = estimateTextTokens(output);
  if (originalTokens < cfg.agyIngressMinTokens) return {};

  const refId = generateRefId("agy");
  const command = extractCommandArg(input.toolCall?.args);
  if (cfg.continuity && protectedEvidence(toolName, command ?? "", output)) return {};
  const card = buildSingleToolIngressCard({
    toolName,
    command,
    toolCallId,
    text: output,
    refId,
    originalTokens,
  });

  if (!card.ok || !card.text) return {};
  if (estimateTextTokens(card.text) >= originalTokens) return {};

  const store = new ShadowStore(cfg.shadowDir, cfg.shadowMaxBytes);
  const sessionKey = `agy:${input.conversationId || "default"}`;
  const backup = store.writeBackup(sessionKey, refId, output, {
    protocol: "agy-hook",
    agent: "agy",
    toolName,
    toolCallId,
    command,
    originalTokens,
  });

  if (!backup.ok) {
    // Fail-closed: backup failed -> keep original output untouched
    return {};
  }

  const savedTokens = Math.max(0, originalTokens - estimateTextTokens(card.text));
  store.recordRequestStats({
    agent: "agy", model: input.model,
    modified: true,
    newCuts: 1,
    replayedCuts: 0,
    originalTokens, savedTokens,
  });
  store.appendCutLog({
    sessionKey,
    protocol: "agy-hook",
    agent: "agy",
    refId,
    toolName,
    toolCallId,
    originalTokens,
    savedTokens,
  });

  return { overwriteResult: card.text };
}

export async function runAgyHookFromStdin(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }
  try {
    const input = JSON.parse(raw) as AgyPostToolUseInput;
    const output = processAgyPostToolUse(input);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("agy-hook.js") || process.argv[1].endsWith("agy-hook.ts"));

if (isMain) {
  void runAgyHookFromStdin();
}
