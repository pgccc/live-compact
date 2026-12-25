/**
 * Protocol adapter for Anthropic Messages API (/v1/messages).
 * Covers: Claude Code CLI, Claude Desktop (Code / Chat / Cowork via Magpie or proxy).
 *
 * Preserves:
 * - Strict user/assistant alternation without mutating any byte before `start`.
 * - tool_use / tool_result pairing closure.
 * - thinking + signature blocks intact outside cut spans; dropped cleanly inside cut spans.
 * - cache_control breakpoint migration from cut spans onto the replacement checkpoint block.
 */

import { isCheckpointText, isSlimmedText } from "../core/plan.js";
import { estimateJsonTokens, estimateTextTokens, fingerprintObject } from "../core/tokens.js";
import type {
  CanonicalItem,
  CanonicalToolCall,
  CanonicalView,
  ProtocolAdapter,
} from "../core/types.js";

interface AnthropicBlock {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | AnthropicBlock[];
  is_error?: boolean;
  cache_control?: Record<string, unknown>;
}

interface AnthropicMessage {
  role?: string;
  content?: string | AnthropicBlock[];
}

const HOST_NOTICE_RE =
  /^<(?:system-reminder|local-command-caveat|command-name|command-message|fast_mode_info|antml_)/i;

function extractCommandFromInput(input?: Record<string, unknown>): string {
  if (!input || typeof input !== "object") return "";
  for (const key of ["command", "CommandLine", "cmd", "file_path", "path", "Path", "pattern", "query", "url"]) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function flattenToolResultContent(content: string | AnthropicBlock[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (typeof b?.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractMessageParts(
  msg: AnthropicMessage,
  callIndex: Map<string, CanonicalToolCall>,
): {
  role: CanonicalItem["role"];
  text: string;
  reasoningText: string;
  toolCalls: CanonicalToolCall[];
  toolResultIds: string[];
  toolName?: string;
  command?: string;
  isError: boolean;
  isCheckpoint: boolean;
  isGenuineUserBoundary: boolean;
  cacheControl?: Record<string, unknown>;
} {
  const rawRole = msg.role === "assistant" ? "assistant" : "user";
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: CanonicalToolCall[] = [];
  const toolResultIds: string[] = [];
  let isError = false;
  let cacheControl: Record<string, unknown> | undefined;
  let hasToolResult = false;
  let hasNonToolUserText = false;

  if (typeof msg.content === "string") {
    textParts.push(msg.content);
    if (rawRole === "user" && msg.content.trim()) hasNonToolUserText = true;
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      if (block.cache_control && typeof block.cache_control === "object") {
        cacheControl = block.cache_control;
      }
      if (block.type === "thinking") {
        if (typeof block.thinking === "string") reasoningParts.push(block.thinking);
      } else if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
        if (rawRole === "user" && block.text.trim() && !HOST_NOTICE_RE.test(block.text.trim())) {
          hasNonToolUserText = true;
        }
      } else if (block.type === "tool_use" && typeof block.id === "string") {
        const tc: CanonicalToolCall = {
          id: block.id,
          name: typeof block.name === "string" ? block.name : "tool",
          command: extractCommandFromInput(block.input),
        };
        toolCalls.push(tc);
        callIndex.set(tc.id, tc);
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        hasToolResult = true;
        toolResultIds.push(block.tool_use_id);
        if (block.is_error === true) isError = true;
        const body = flattenToolResultContent(block.content);
        if (body) textParts.push(body);
      }
    }
  }

  const text = textParts.join("\n");
  const isCkpt = isCheckpointText(text);
  const role: CanonicalItem["role"] = isCkpt
    ? "checkpoint"
    : hasToolResult && !hasNonToolUserText
      ? "tool"
      : rawRole;

  let toolName: string | undefined;
  let command: string | undefined;
  if (toolResultIds.length > 0) {
    const firstCall = callIndex.get(toolResultIds[0]!);
    if (firstCall) {
      toolName = firstCall.name;
      command = firstCall.command;
    }
  }

  const isGenuineUserBoundary =
    role === "user" && hasNonToolUserText && !isCkpt && !HOST_NOTICE_RE.test(text.trim());

  return {
    role,
    text,
    reasoningText: reasoningParts.join("\n"),
    toolCalls,
    toolResultIds,
    toolName,
    command,
    isError,
    isCheckpoint: isCkpt,
    isGenuineUserBoundary,
    cacheControl,
  };
}

function markBalance(items: CanonicalItem[]): void {
  const openCalls = new Set<string>();
  for (const item of items) {
    item.balancedBefore = openCalls.size === 0;
    for (const tc of item.toolCalls) openCalls.add(tc.id);
    for (const rid of item.toolResultIds) openCalls.delete(rid);
    item.balancedAfter = openCalls.size === 0;
  }
}

export const anthropicAdapter: ProtocolAdapter = {
  protocol: "anthropic",

  parse(body: Record<string, unknown>): CanonicalView {
    const rawMessages = Array.isArray(body.messages) ? (body.messages as AnthropicMessage[]) : [];
    const overheadTokens =
      estimateJsonTokens(body.system) + estimateJsonTokens(body.tools);

    const callIndex = new Map<string, CanonicalToolCall>();
    const items: CanonicalItem[] = rawMessages.map((msg, idx) => {
      const parts = extractMessageParts(msg, callIndex);
      return {
        wireIndex: idx,
        hasAttachment: Array.isArray(msg.content) && msg.content.some(b =>
          !["text", "tool_use", "tool_result", "thinking"].includes(b?.type ?? "") ||
          (Array.isArray(b.content) && b.content.some(p => p?.type !== "text"))),
        role: parts.role,
        isGenuineUserBoundary: parts.isGenuineUserBoundary,
        isCheckpoint: parts.isCheckpoint,
        isSlimmed: parts.role === "tool" && isSlimmedText(parts.text),
        toolCalls: parts.toolCalls,
        toolResultIds: parts.toolResultIds,
        toolName: parts.toolName,
        command: parts.command,
        isError: parts.isError,
        text: parts.text,
        reasoningText: parts.reasoningText,
        tokens: estimateJsonTokens(msg),
        cacheControl: parts.cacheControl,
        fingerprint: fingerprintObject(msg),
        balancedBefore: true,
        balancedAfter: true,
      };
    });

    markBalance(items);

    const firstUser = items.find((i) => i.isGenuineUserBoundary);
    const sessionFingerprint = fingerprintObject({
      p: "anthropic",
      sys: body.system ?? null,
      u0: firstUser?.text.slice(0, 512) ?? "",
    });

    return {
      protocol: "anthropic",
      sessionFingerprint,
      overheadTokens,
      items,
    };
  },

  applyCuts(body, _view, replacements) {
    if (replacements.length === 0) return body;
    const rawMessages = Array.isArray(body.messages) ? (body.messages as AnthropicMessage[]) : [];
    const sorted = [...replacements].sort((a, b) => a.start - b.start);

    const out: AnthropicMessage[] = [];
    let cursor = 0;

    for (const rep of sorted) {
      while (cursor < rep.start) {
        out.push(rawMessages[cursor]!);
        cursor += 1;
      }

      if (rep.mode === "tool-slim" && rep.start === rep.end) {
        const orig = rawMessages[rep.start]!;
        if (Array.isArray(orig.content)) {
          out.push({
            ...orig,
            content: orig.content.map((block) =>
              block?.type === "tool_result" ? { ...block, content: rep.cardText } : block,
            ),
          });
          cursor = rep.end + 1;
          continue;
        }
      }

      const prevRole = out.length > 0 ? out[out.length - 1]!.role : undefined;
      const nextRaw = rep.end + 1 < rawMessages.length ? rawMessages[rep.end + 1] : undefined;
      const nextRole = nextRaw?.role;

      const cardBlock: AnthropicBlock = {
        type: "text",
        text: rep.cardText,
        ...(rep.migratedCacheControl ? { cache_control: rep.migratedCacheControl } : {}),
      };

      // Guarantee strict Anthropic user/assistant role alternation WITHOUT touching any message before `start`.
      if (prevRole === "user" && nextRole === "assistant") {
        out.push({
          role: "assistant",
          content: [{ type: "text", text: "[live-compact] 较早工具轮次已整理至下一条摘录卡。" }],
        });
        out.push({ role: "user", content: [cardBlock] });
      } else if (prevRole === "user" && (nextRole === "user" || nextRole === undefined)) {
        out.push({ role: "assistant", content: [cardBlock] });
      } else if (prevRole === "assistant" && nextRole === "user") {
        out.push({ role: "user", content: [cardBlock] });
        out.push({
          role: "assistant",
          content: [{ type: "text", text: "[live-compact] 已接收摘录卡。" }],
        });
      } else {
        // prevRole is undefined or "assistant", and nextRole is "assistant" or undefined
        out.push({ role: "user", content: [cardBlock] });
      }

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
    return estimateTextTokens(cardText) + 24;
  },

  extractUsage(reply: unknown) {
    if (!reply || typeof reply !== "object") return null;
    const r = reply as Record<string, unknown>;
    const usage = (r.usage ?? (r.message as Record<string, unknown> | undefined)?.usage) as
      | Record<string, unknown>
      | undefined;
    if (!usage || typeof usage !== "object") return null;
    const input = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
    const output = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
    const cacheRead =
      typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
    const cacheWrite =
      typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null;
    return {
      inputTokens: input + cacheRead + cacheWrite,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
    };
  },
};
