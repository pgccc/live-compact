/**
 * Protocol adapter for OpenAI Chat Completions API (/v1/chat/completions).
 * Covers: Antigravity (AGY) Enterprise Gateway mode (`openai` wire protocol) & OpenAI-compatible clients.
 */

import { isCheckpointText, isSlimmedText } from "../core/plan.js";
import { estimateJsonTokens, estimateTextTokens, fingerprintObject } from "../core/tokens.js";
import type {
  CanonicalItem,
  CanonicalToolCall,
  CanonicalView,
  ProtocolAdapter,
} from "../core/types.js";

interface ChatToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatMessage {
  role?: string;
  content?: string | Array<{ type?: string; text?: string }> | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

function extractChatText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractChatCommand(rawArgs?: string): string {
  if (!rawArgs) return "";
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    for (const k of ["command", "CommandLine", "cmd", "path", "Path", "file_path", "query"]) {
      if (typeof parsed?.[k] === "string" && parsed[k]!.trim()) return parsed[k]!.trim();
    }
  } catch {}
  return "";
}

function markBalance(items: CanonicalItem[]): void {
  const open = new Set<string>();
  for (const item of items) {
    item.balancedBefore = open.size === 0;
    for (const tc of item.toolCalls) open.add(tc.id);
    for (const rid of item.toolResultIds) open.delete(rid);
    item.balancedAfter = open.size === 0;
  }
}

export const chatAdapter: ProtocolAdapter = {
  protocol: "chat",

  parse(body: Record<string, unknown>): CanonicalView {
    const rawMessages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];
    const overheadTokens = estimateJsonTokens(body.tools);
    const callIndex = new Map<string, CanonicalToolCall>();

    const items: CanonicalItem[] = rawMessages.map((msg, idx) => {
      const text = extractChatText(msg.content);
      const isCkpt = isCheckpointText(text);
      const toolCalls: CanonicalToolCall[] = [];
      const toolResultIds: string[] = [];
      let toolName: string | undefined;
      let command: string | undefined;

      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc?.id) continue;
          const entry: CanonicalToolCall = {
            id: tc.id,
            name: tc.function?.name || "tool",
            command: extractChatCommand(tc.function?.arguments),
          };
          toolCalls.push(entry);
          callIndex.set(tc.id, entry);
        }
      }

      let role: CanonicalItem["role"] = "assistant";
      if (isCkpt) {
        role = "checkpoint";
      } else if (msg.role === "system" || msg.role === "developer") {
        role = "system";
      } else if (msg.role === "tool") {
        role = "tool";
        if (msg.tool_call_id) {
          toolResultIds.push(msg.tool_call_id);
          const matched = callIndex.get(msg.tool_call_id);
          if (matched) {
            toolName = matched.name;
            command = matched.command;
          }
        }
        if (!toolName && msg.name) toolName = msg.name;
      } else if (msg.role === "user") {
        role = "user";
      }

      return {
        wireIndex: idx,
        hasAttachment: Array.isArray(msg.content) && msg.content.some(p => p?.type !== "text"),
        role,
        isGenuineUserBoundary: role === "user" && text.trim().length > 0,
        isCheckpoint: isCkpt,
        isSlimmed: role === "tool" && isSlimmedText(text),
        toolCalls,
        toolResultIds,
        toolName,
        command,
        isError: false,
        text,
        reasoningText: typeof msg.reasoning_content === "string" ? msg.reasoning_content : "",
        tokens: estimateJsonTokens(msg),
        fingerprint: fingerprintObject(msg),
        balancedBefore: true,
        balancedAfter: true,
      };
    });

    markBalance(items);

    const firstSystem = items.find((i) => i.role === "system");
    const firstUser = items.find((i) => i.isGenuineUserBoundary);
    const sessionFingerprint = fingerprintObject({
      p: "chat",
      sys: firstSystem?.text.slice(0, 512) ?? "",
      u0: firstUser?.text.slice(0, 512) ?? "",
    });

    return {
      protocol: "chat",
      sessionFingerprint,
      overheadTokens,
      items,
    };
  },

  applyCuts(body, _view, replacements) {
    if (replacements.length === 0 || !Array.isArray(body.messages)) return body;
    const rawMessages = body.messages as ChatMessage[];
    const sorted = [...replacements].sort((a, b) => a.start - b.start);

    const out: ChatMessage[] = [];
    let cursor = 0;

    for (const rep of sorted) {
      while (cursor < rep.start) {
        out.push(rawMessages[cursor]!);
        cursor += 1;
      }
      if (rep.mode === "tool-slim" && rep.start === rep.end) {
        out.push({ ...rawMessages[rep.start]!, content: rep.cardText });
        cursor = rep.end + 1;
        continue;
      }
      out.push({ role: "user", content: rep.cardText });
      cursor = rep.end + 1;
    }

    while (cursor < rawMessages.length) {
      out.push(rawMessages[cursor]!);
      cursor += 1;
    }

    return {
      ...body,
      messages: out,
    };
  },

  estimateCheckpointTokens(cardText: string): number {
    return estimateTextTokens(cardText) + 16;
  },

  extractUsage(reply: unknown) {
    if (!reply || typeof reply !== "object") return null;
    const r = reply as Record<string, unknown>;
    const usage = r.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") return null;
    const input = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
    const output = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
    const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
    const cached =
      (typeof details?.cached_tokens === "number" ? details.cached_tokens : 0) ||
      (typeof usage.prompt_cache_hit_tokens === "number" ? usage.prompt_cache_hit_tokens : 0);
    if (input === 0 && output === 0 && cached === 0) return null;
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
  },
};
