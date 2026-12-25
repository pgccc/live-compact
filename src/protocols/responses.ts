/**
 * Protocol adapter for OpenAI Responses API (/v1/responses & /backend-api/codex/responses).
 * Covers: Codex CLI & Codex Desktop (ChatGPT.app bundled codex).
 *
 * Handles exact Codex item schemas observed in rollout logs:
 * - message (role: user | assistant | developer | system)
 * - reasoning (encrypted_content, summary)
 * - function_call / function_call_output
 * - custom_tool_call / custom_tool_call_output
 * - additional_tools / other passthrough items
 *
 * Guardrails:
 * - Stateful `previous_response_id` requests bypass cleanly (passthrough) so server state is never corrupted.
 * - `reasoning` items stay glued to their immediately following call/message item when computing cut boundaries.
 */

import { isCheckpointText, isSlimmedText } from "../core/plan.js";
import { estimateJsonTokens, estimateTextTokens, fingerprintObject } from "../core/tokens.js";
import type {
  CanonicalItem,
  CanonicalToolCall,
  CanonicalView,
  ProtocolAdapter,
} from "../core/types.js";

interface ResponsesItem {
  type?: string;
  role?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  input?: string | Record<string, unknown>;
  output?: unknown;
  content?: string | Array<{ type?: string; text?: string }>;
  summary?: Array<{ type?: string; text?: string }>;
  encrypted_content?: string;
  status?: string;
}

const CODEX_HOST_NOTICE_RE =
  /^<(?:environment_context|permissions instructions|AGENTS\.md|collaboration_mode|turn_aborted|INSTRUCTIONS)/i;

function extractResponsesContent(content: ResponsesItem["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractCallCommand(rawArgs: unknown): string {
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
      for (const k of ["cmd", "command", "CommandLine", "path", "file_path", "query", "pattern", "patch"]) {
        if (typeof parsed?.[k] === "string" && parsed[k]!.trim()) return parsed[k]!.trim();
      }
    } catch {
      return rawArgs.slice(0, 100);
    }
  } else if (rawArgs && typeof rawArgs === "object") {
    const obj = rawArgs as Record<string, unknown>;
    for (const k of ["cmd", "command", "path", "file_path", "patch"]) {
      if (typeof obj[k] === "string" && obj[k]!.trim()) return obj[k]!.trim();
    }
  }
  return "";
}

function stringifyOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
          return (part as Record<string, unknown>).text as string;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (output && typeof output === "object") {
    try {
      return JSON.stringify(output);
    } catch {
      return "";
    }
  }
  return "";
}

function markResponsesBalance(items: CanonicalItem[], rawItems: ResponsesItem[]): void {
  const openCalls = new Set<string>();
  let gluedToPrevReasoning = false;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    item.balancedBefore = openCalls.size === 0 && !gluedToPrevReasoning;

    for (const tc of item.toolCalls) openCalls.add(tc.id);
    for (const rid of item.toolResultIds) openCalls.delete(rid);

    gluedToPrevReasoning = rawItems[i]?.type === "reasoning" && items[i + 1]?.role === "assistant";
    item.balancedAfter = openCalls.size === 0 && !gluedToPrevReasoning;
  }
}

export const responsesAdapter: ProtocolAdapter = {
  protocol: "responses",

  parse(body: Record<string, unknown>): CanonicalView {
    const overheadTokens =
      estimateJsonTokens(body.instructions) + estimateJsonTokens(body.tools);

    // Stateful Responses API cannot have historical items rewritten by proxy/hook.
    if (typeof body.previous_response_id === "string" && body.previous_response_id.trim().length > 0) {
      return {
        protocol: "responses",
        sessionFingerprint: fingerprintObject({
          p: "responses",
          prev: body.previous_response_id,
        }),
        overheadTokens,
        items: [],
        bypassReason: "stateful-previous-response-id",
      };
    }

    if (!Array.isArray(body.input)) {
      return {
        protocol: "responses",
        sessionFingerprint: fingerprintObject({ p: "responses", input: body.input ?? null }),
        overheadTokens,
        items: [],
        bypassReason: "non-array-input",
      };
    }

    const rawItems = body.input as ResponsesItem[];
    const callIndex = new Map<string, CanonicalToolCall>();

    const items: CanonicalItem[] = rawItems.map((raw, idx) => {
      const type = raw?.type || (raw?.role ? "message" : "unknown");
      let role: CanonicalItem["role"] = "assistant";
      let text = "";
      let reasoningText = "";
      const toolCalls: CanonicalToolCall[] = [];
      const toolResultIds: string[] = [];
      let toolName: string | undefined;
      let command: string | undefined;
      let isError = false;
      let isCkpt = false;
      let isGenuineUserBoundary = false;

      if (type === "message") {
        text = extractResponsesContent(raw.content);
        isCkpt = isCheckpointText(text);
        if (isCkpt) {
          role = "checkpoint";
        } else if (raw.role === "system" || raw.role === "developer") {
          role = "system";
        } else if (raw.role === "user") {
          role = "user";
          isGenuineUserBoundary =
            text.trim().length > 0 && !CODEX_HOST_NOTICE_RE.test(text.trim());
        } else {
          role = "assistant";
        }
      } else if (type === "reasoning") {
        role = "assistant";
        if (Array.isArray(raw.summary)) {
          reasoningText = raw.summary
            .map((s) => (typeof s?.text === "string" ? s.text : ""))
            .filter(Boolean)
            .join("\n");
        }
      } else if (type === "function_call" || type === "custom_tool_call") {
        role = "assistant";
        const id = typeof raw.call_id === "string" ? raw.call_id : `call_${idx}`;
        const name = typeof raw.name === "string" ? raw.name : type;
        const cmd = extractCallCommand(type === "function_call" ? raw.arguments : raw.input);
        const tc: CanonicalToolCall = { id, name, command: cmd };
        toolCalls.push(tc);
        callIndex.set(id, tc);
      } else if (type === "function_call_output" || type === "custom_tool_call_output") {
        role = "tool";
        const id = typeof raw.call_id === "string" ? raw.call_id : "";
        if (id) {
          toolResultIds.push(id);
          const matched = callIndex.get(id);
          if (matched) {
            toolName = matched.name;
            command = matched.command;
          }
        }
        text = stringifyOutput(raw.output);
        if (/"exit_code"\s*:\s*[1-9]|"exitCode"\s*:\s*[1-9]/.test(text)) {
          isError = true;
        }
      } else {
        role = "system";
        text = "";
      }

      return {
        wireIndex: idx,
        hasAttachment: [raw.output, raw.content].some(parts => Array.isArray(parts) &&
          parts.some(p => typeof p !== "string" && !["text", "input_text", "output_text"].includes(p?.type))),
        role,
        isGenuineUserBoundary,
        isCheckpoint: isCkpt,
        isSlimmed: role === "tool" && isSlimmedText(text),
        toolCalls,
        toolResultIds,
        toolName,
        command,
        isError,
        text,
        reasoningText,
        tokens: estimateJsonTokens(raw),
        fingerprint: fingerprintObject(raw),
        balancedBefore: true,
        balancedAfter: true,
      };
    });

    markResponsesBalance(items, rawItems);

    const firstUser = items.find((i) => i.isGenuineUserBoundary);
    const sessionFingerprint = fingerprintObject({
      p: "responses",
      inst: typeof body.instructions === "string" ? body.instructions.slice(0, 512) : "",
      cacheKey: typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "",
      u0: firstUser?.text.slice(0, 512) ?? "",
    });

    return {
      protocol: "responses",
      sessionFingerprint,
      overheadTokens,
      items,
    };
  },

  applyCuts(body, _view, replacements) {
    if (replacements.length === 0 || !Array.isArray(body.input)) return body;
    const rawItems = body.input as ResponsesItem[];
    const sorted = [...replacements].sort((a, b) => a.start - b.start);

    const out: ResponsesItem[] = [];
    let cursor = 0;

    for (const rep of sorted) {
      while (cursor < rep.start) {
        out.push(rawItems[cursor]!);
        cursor += 1;
      }

      if (rep.mode === "tool-slim" && rep.start === rep.end) {
        out.push({ ...rawItems[rep.start]!, output: rep.cardText });
        cursor = rep.end + 1;
        continue;
      }

      out.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: rep.cardText }],
      });

      cursor = rep.end + 1;
    }

    while (cursor < rawItems.length) {
      out.push(rawItems[cursor]!);
      cursor += 1;
    }

    return {
      ...body,
      input: out,
    };
  },

  estimateCheckpointTokens(cardText: string): number {
    return estimateTextTokens(cardText) + 20;
  },

  extractUsage(reply: unknown) {
    if (!reply || typeof reply !== "object") return null;
    const r = reply as Record<string, unknown>;
    const resp = (r.response && typeof r.response === "object"
      ? (r.response as Record<string, unknown>)
      : r);
    const usage = resp.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") return null;
    const input = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
    const output = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
    const details = usage.input_tokens_details as Record<string, unknown> | undefined;
    const cached = typeof details?.cached_tokens === "number" ? details.cached_tokens : undefined;
    if (input === 0 && output === 0 && !cached) return null;
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
  },
};
