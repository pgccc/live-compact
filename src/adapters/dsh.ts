/** DSH owns replay through durable surface replacements. Only plan fresh cuts here. */
import { join } from "node:path";
import { resolveConfig, type PartialConfigInput } from "../core/config.js";
import { AdaptiveCosts, expectedInputSavings } from "../core/cost.js";
import { buildCard, formatShadowBackup, selectNextCut } from "../core/plan.js";
import { generateRefId, sanitizeSessionId, ShadowStore } from "../core/shadow.js";
import { resolveEngineMode } from "../core/tokens.js";
import type { CanonicalItem, CanonicalToolCall, UsageObservation } from "../core/types.js";

interface Message {
  id: string;
  role: "user" | "system" | "developer" | "assistant" | "tool";
  source: { kind: string };
  content: readonly { type: string; text?: string; id?: string; name?: string; arguments?: string }[];
  toolCallId?: string;
  isError?: boolean;
}
interface Route { provider: string; model: string }
interface NodePrice { seq: number; tokens: number; heuristicTokens: number }
interface Surface {
  nodes: readonly number[];
  systemNodes: readonly { seq: number; isEmpty: boolean }[];
}

/** DSH omits cleared system prompts from deriveMessages but still meters their slots. */
export function alignDshMessages(messages: readonly Message[], nodes: readonly NodePrice[], surface: Surface): readonly Message[] {
  const seqs = surface.nodes;
  if (seqs.length !== nodes.length || nodes.some((n, i) => n.seq !== seqs[i])) {
    throw new Error("DSH surface changed");
  }
  if (messages.length === nodes.length) return messages;
  const empty = new Set(surface.systemNodes.filter(n => n.isEmpty).map(n => n.seq));
  if (messages.length + empty.size !== nodes.length) throw new Error("DSH surface changed");
  // Keep placeholders as pinned barriers so selection and commit share the same indices.
  let index = 0;
  return nodes.map(({ seq, tokens, heuristicTokens }) => {
    if (empty.delete(seq)) {
      if (tokens !== 0 || heuristicTokens !== 0) throw new Error("DSH surface changed");
      return { id: `empty-system-${seq}`, role: "system", source: { kind: "system-prompt" }, content: [] };
    }
    const message = messages[index++];
    if (!message) throw new Error("DSH surface changed");
    return message;
  });
}

function commandOf(raw: string | undefined): string | undefined {
  try {
    const args = JSON.parse(raw || "{}");
    for (const key of ["command", "file_path", "path", "query", "pattern"]) {
      if (typeof args[key] === "string") return args[key];
    }
  } catch { /* Tool arguments may be malformed. */ }
}

/** One item per surface node. Treat host notices and non-text content as barriers. */
export function dshItems(messages: readonly Message[], nodes: readonly NodePrice[]): CanonicalItem[] {
  if (messages.length !== nodes.length) throw new Error("DSH surface changed");
  const pending = new Map<string, CanonicalToolCall>();
  return messages.map((m, i) => {
    const balancedBefore = pending.size === 0;
    const toolCalls: CanonicalToolCall[] = [];
    let pinned = false;
    for (const block of m.content) {
      if (block.type === "tool-call" && m.role === "assistant" && block.id && block.name) {
        if (pending.has(block.id)) throw new Error("Duplicate pending tool call");
        const call = { id: block.id, name: block.name, command: commandOf(block.arguments) ?? "" };
        pending.set(call.id, call);
        toolCalls.push(call);
      } else if (block.type !== "text" && !(block.type === "reasoning" && m.role === "assistant")) {
        pinned = true;
      }
    }
    const result = m.role === "tool" && m.toolCallId ? pending.get(m.toolCallId) : undefined;
    if (m.role === "tool" && !result) throw new Error("Unpaired DSH tool result");
    if (result) pending.delete(result.id);
    const isCheckpoint = m.source.kind === "compact-checkpoint";
    return {
      wireIndex: nodes[i]!.seq, fingerprint: m.id,
      role: isCheckpoint ? "checkpoint" : pinned || m.role === "developer" ? "system" : m.role,
      isGenuineUserBoundary: !pinned && m.role === "user" && m.source.kind === "user",
      isCheckpoint, toolCalls, toolResultIds: result ? [result.id] : [],
      toolName: result?.name, command: result?.command, isError: !!m.isError,
      text: m.content.filter(b => b.type === "text").map(b => b.text).join("\n"),
      // Never export provider replay data or reasoning to the recall tool.
      reasoningText: "", tokens: nodes[i]!.tokens,
      balancedBefore, balancedAfter: pending.size === 0,
    };
  });
}

export class DshCompact {
  readonly config;
  readonly store;
  private readonly costs = new AdaptiveCosts();

  constructor(options: PartialConfigInput) {
    this.config = resolveConfig(options, {});
    this.store = new ShadowStore(this.config.shadowDir, this.config.shadowMaxBytes);
  }

  observe(sessionId: string, route: Route, usage: Partial<UsageObservation>, cut: boolean) {
    // DSH reports uncached input and cache reads/writes as separate buckets.
    const observation: UsageObservation = {
      protocol: "chat", agent: "dsh", sessionKey: sessionId, model: route.model,
      inputTokens: (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
      outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
    };
    this.costs.observe(JSON.stringify([sessionId, route.provider, route.model]), observation, cut);
    this.store.recordUsage(observation);
  }

  prepare(sessionId: string, route: Route, messages: readonly Message[], nodes: readonly NodePrice[],
          totalTokens: number, estimateCard: (text: string) => number, alreadyCut = false) {
    const cfg = this.config;
    if (totalTokens < cfg.minTokens || totalTokens >= cfg.stopTokens) return;
    const engine = resolveEngineMode(cfg.engine, undefined, route.model);
    const items = dshItems(messages, nodes);
    const cut = selectNextCut(items, { ...cfg, engine, totalTokens });
    if (!cut) return;
    const span = items.slice(cut.start, cut.end + 1);
    // A persisted replacement must never remove human input, instructions or attachments.
    if (!span.some(x => x.role === "tool") || span.some(x => x.role !== "tool" && x.role !== "assistant")) return;
    const refId = generateRefId("dsh");
    const card = buildCard(span, {
      refId, pointerOnly: cut.pointerOnly, taskText: items.findLast(x => x.isGenuineUserBoundary)?.text,
    });
    if (!card.ok || !card.text) return;
    const saved = cut.tokens - estimateCard(card.text);
    if (saved <= 0) return;
    const warm = alreadyCut ? 0 : items.slice(cut.start).reduce((n, x) => n + x.tokens, 0);
    if (engine === "cloud" && cfg.cacheReadRatio !== undefined) {
      const forecast = cfg.adaptive ? this.costs.forecast(JSON.stringify([sessionId, route.provider, route.model]),
        { input: 1, cached: cfg.cacheReadRatio, output: cfg.outputPriceRatio }) : undefined;
      if (forecast?.warming || expectedInputSavings(saved, warm, forecast?.effectiveRatio ?? cfg.cacheReadRatio,
        forecast?.window ?? cfg.cachePaybackRequests) <= 0) return;
    }
    // DSH replays its own checkpoints, so it has no proxy ledger for quota rotation.
    const protectedFiles = new Set<string>();
    for (const item of items) {
      if (!item.isCheckpoint) continue;
      const ref = item.text.match(/^引用编号: (dsh_[a-z0-9]+_[0-9a-f]{8})/m)?.[1];
      if (ref) protectedFiles.add(join(this.store.shadowRoot, sanitizeSessionId(sessionId), ref + ".txt"));
    }
    const backup = this.store.writeBackup(sessionId, refId, formatShadowBackup(span, refId),
      { agent: "dsh" }, protectedFiles);
    if (!backup.ok) throw new Error("DSH backup verification failed");
    const selected = nodes.slice(cut.start, cut.end + 1);
    return {
      refId, text: card.text, saved, shadowedSeqs: selected.map(n => n.seq),
      shadowedTokenCount: selected.reduce((sum, n) => sum + n.heuristicTokens, 0),
    };
  }

  recall(sessionId: string, args: { ref_id: string; pattern?: string; start_line?: number; limit?: number }) {
    if (!sessionId || !/^dsh_[a-z0-9]+_[0-9a-f]{8}$/.test(args.ref_id)) return "Invalid session or reference";
    const result = this.store.recall({
      sessionKey: sessionId, refId: args.ref_id, startLine: args.start_line, limit: args.limit,
      // Only literal search on the host event loop.
      pattern: args.pattern?.slice(0, 256).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    });
    if (!result.ok) return result.message ?? "Backup unavailable";
    const text = result.content ?? "";
    return text.length > 24000 ? text.slice(0, 24000) + "\n[truncated at 24000 characters]" : text;
  }
}
