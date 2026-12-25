/**
 * Protocol adapter for Google Gemini API (generateContent / streamGenerateContent).
 * Covers: agy CLI connected via GOOGLE_GEMINI_BASE_URL (Magpie or standalone proxy).
 *
 * Preserves strict user/model alternation and functionCall/functionResponse pairing.
 */

import { isCheckpointText, isSlimmedText } from "../core/plan.js";
import { estimateJsonTokens, estimateTextTokens, fingerprintObject } from "../core/tokens.js";
import type {
  CanonicalItem,
  CanonicalToolCall,
  CanonicalView,
  ProtocolAdapter,
} from "../core/types.js";

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
}

interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
}

function extractGeminiCmd(args?: Record<string, unknown>): string {
  if (!args || typeof args !== "object") return "";
  for (const k of ["CommandLine", "command", "cmd", "Path", "path", "file_path", "query"]) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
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

export const geminiAdapter: ProtocolAdapter = {
  protocol: "gemini",

  parse(body: Record<string, unknown>): CanonicalView {
    const rawContents = Array.isArray(body.contents) ? (body.contents as GeminiContent[]) : [];
    const overheadTokens =
      estimateJsonTokens(body.systemInstruction) +
      estimateJsonTokens(body.system_instruction) +
      estimateJsonTokens(body.tools);

    const callQueue: CanonicalToolCall[] = [];

    const items: CanonicalItem[] = rawContents.map((entry, idx) => {
      const parts = Array.isArray(entry.parts) ? entry.parts : [];
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const toolCalls: CanonicalToolCall[] = [];
      const toolResultIds: string[] = [];
      let hasFuncResp = false;
      let hasUserText = false;
      let toolName: string | undefined;
      let command: string | undefined;
      let isError = false;

      for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
        const p = parts[pIdx]!;
        if (p.thought && typeof p.text === "string") {
          reasoningParts.push(p.text);
        } else if (typeof p.text === "string") {
          textParts.push(p.text);
          if (entry.role === "user" && p.text.trim()) hasUserText = true;
        } else if (p.functionCall) {
          const id = p.functionCall.id || `${p.functionCall.name || "fn"}#${idx}_${pIdx}`;
          const tc: CanonicalToolCall = {
            id,
            name: p.functionCall.name || "tool",
            command: extractGeminiCmd(p.functionCall.args),
          };
          toolCalls.push(tc);
          callQueue.push(tc);
        } else if (p.functionResponse) {
          hasFuncResp = true;
          const respName = p.functionResponse.name || "tool";
          let id = p.functionResponse.id;
          let matched: CanonicalToolCall | undefined;
          if (id) {
            const pos = callQueue.findIndex((c) => c.id === id);
            if (pos >= 0) matched = callQueue.splice(pos, 1)[0];
          } else {
            const pos = callQueue.findIndex((c) => c.name === respName);
            if (pos >= 0) matched = callQueue.splice(pos, 1)[0];
            id = matched?.id || `${respName}#resp_${idx}_${pIdx}`;
          }
          toolResultIds.push(id);
          toolName ??= matched?.name || respName;
          command ??= matched?.command;
          const respObj = p.functionResponse.response;
          if (respObj && typeof respObj === "object") {
            if (respObj.error || respObj.isError === true) isError = true;
            textParts.push(JSON.stringify(respObj));
          }
        }
      }

      const text = textParts.join("\n");
      const isCkpt = isCheckpointText(text);
      const role: CanonicalItem["role"] = isCkpt
        ? "checkpoint"
        : hasFuncResp && !hasUserText
          ? "tool"
          : entry.role === "model"
            ? "assistant"
            : "user";

      return {
        wireIndex: idx,
        hasAttachment: parts.some(p => !p.functionCall && !p.functionResponse && typeof p.text !== "string" ||
          (p.functionResponse && "parts" in p.functionResponse)),
        role,
        isGenuineUserBoundary: role === "user" && hasUserText && !isCkpt,
        isCheckpoint: isCkpt,
        isSlimmed: role === "tool" && isSlimmedText(text),
        toolCalls,
        toolResultIds,
        toolName,
        command,
        isError,
        text,
        reasoningText: reasoningParts.join("\n"),
        tokens: estimateJsonTokens(entry),
        fingerprint: fingerprintObject(entry),
        balancedBefore: true,
        balancedAfter: true,
      };
    });

    markBalance(items);

    const firstUser = items.find((i) => i.isGenuineUserBoundary);
    const sessionFingerprint = fingerprintObject({
      p: "gemini",
      sys: body.systemInstruction ?? body.system_instruction ?? null,
      u0: firstUser?.text.slice(0, 512) ?? "",
    });

    return {
      protocol: "gemini",
      sessionFingerprint,
      overheadTokens,
      items,
    };
  },

  applyCuts(body, _view, replacements) {
    if (replacements.length === 0 || !Array.isArray(body.contents)) return body;
    const rawContents = body.contents as GeminiContent[];
    const sorted = [...replacements].sort((a, b) => a.start - b.start);

    const out: GeminiContent[] = [];
    let cursor = 0;

    for (const rep of sorted) {
      while (cursor < rep.start) {
        out.push(rawContents[cursor]!);
        cursor += 1;
      }

      if (rep.mode === "tool-slim" && rep.start === rep.end) {
        const orig = rawContents[rep.start]!;
        if (Array.isArray(orig.parts)) {
          out.push({
            ...orig,
            parts: orig.parts.map((p) =>
              p?.functionResponse
                ? { ...p, functionResponse: { ...p.functionResponse, response: { output: rep.cardText } } }
                : p,
            ),
          });
          cursor = rep.end + 1;
          continue;
        }
      }

      const prevRole = out.length > 0 ? out[out.length - 1]!.role : undefined;
      const nextRole = rep.end + 1 < rawContents.length ? rawContents[rep.end + 1]!.role : undefined;

      if (prevRole === "user" && nextRole === "model") {
        out.push({
          role: "model",
          parts: [{ text: "[live-compact] 较早工具轮次已整理至下一条摘录卡。" }],
        });
        out.push({ role: "user", parts: [{ text: rep.cardText }] });
      } else if (prevRole === "user" && (nextRole === "user" || nextRole === undefined)) {
        out.push({ role: "model", parts: [{ text: rep.cardText }] });
      } else if (prevRole === "model" && nextRole === "user") {
        out.push({ role: "user", parts: [{ text: rep.cardText }] });
        out.push({ role: "model", parts: [{ text: "[live-compact] 已接收摘录卡。" }] });
      } else {
        out.push({ role: "user", parts: [{ text: rep.cardText }] });
      }

      cursor = rep.end + 1;
    }

    while (cursor < rawContents.length) {
      out.push(rawContents[cursor]!);
      cursor += 1;
    }

    return {
      ...body,
      contents: out,
    };
  },

  estimateCheckpointTokens(cardText: string): number {
    return estimateTextTokens(cardText) + 20;
  },

  extractUsage(reply: unknown) {
    if (!reply || typeof reply !== "object") return null;
    const r = reply as Record<string, unknown>;
    const usage = r.usageMetadata as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") return null;
    const input = typeof usage.promptTokenCount === "number" ? usage.promptTokenCount : 0;
    const output = typeof usage.candidatesTokenCount === "number" ? usage.candidatesTokenCount : 0;
    const cached =
      typeof usage.cachedContentTokenCount === "number" ? usage.cachedContentTokenCount : 0;
    if (input === 0 && output === 0 && cached === 0) return null;
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
  },
};
