import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { compactCheckpointSource, toolPairingBalancedBefore, toolPairingBalancedAfter } from "@deepseek-ai/dsh-compaction";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEFAULT_CONFIG } from "../../src/core/config.ts";
import { pressure } from "../../src/core/continuity.ts";
import { alignDshMessages, DshCompact } from "../../src/adapters/dsh.ts";

export const name = "dsh-live-compact-pro";
export const inject = ["tools", "commands", "tokenMeter"];
export const Config = z.object({
  contextWindow: z.number().step(1).min(1000),
  cooldownSteps: z.number().step(1).min(1).default(DEFAULT_CONFIG.cooldownSteps),
  batchMinSavings: z.number().step(1).min(1).default(DEFAULT_CONFIG.batchMinSavings),
  minTokens: z.number().step(1).min(1000).default(20000),
  keepRounds: z.number().step(1).min(1).default(3),
  maxCutsPerTurn: z.number().step(1).min(1).max(8).default(3),
  shadowMaxMb: z.number().step(1).min(1).default(256),
  cacheReadRatio: z.number().min(0).max(1),
  adaptive: z.boolean().default(true),
});

function checkpoint(id, text) {
  return createUserMessage({
    source: compactCheckpointSource(id),
    content: [{ type: "text", text }],
  });
}

// Follow the DSH compaction transaction protocol. No awaits between the lock,
// metering event, positional replacement and release.
function commit(session, turn, cut, compactionId) {
  const { shadowedSeqs, shadowedTokenCount } = cut;
  const start = shadowedSeqs[0], end = shadowedSeqs.at(-1);
  if (!toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
    throw new Error("Unbalanced DSH tool range");
  }
  const message = checkpoint(compactionId, cut.text);
  const lifecycle = { compactionId, turn };
  const opened = session.append("compaction/start", lifecycle);
  let replaced = false;
  try {
    const summary = session.append("compaction/summary", {
      compactionId, summary: message.content, shadowedRange: { start, end },
      shadowedSeqs, shadowedTokenCount, provider: name, model: cut.highWater ? "local-extract-high" : "local-extract",
    });
    session.append("user/message", message, {
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
      sourceEventSeqs: [opened.seq, summary.seq, ...shadowedSeqs],
    });
    replaced = true;
  } finally {
    session.append("compaction/end", replaced ? lifecycle : { ...lifecycle, error: "Live Compact commit failed" });
  }
}

export function apply(ctx, config) {
  const compact = new DshCompact({
    ...config, shadowDir: join(process.env.DSH_HOME || join(homedir(), ".dsh"), name),
  });
  const cutSinceReply = new WeakSet();
  const busy = new WeakSet();
  const states = new WeakMap();
  // Rolling batch rate for the current session, independent of accumulated old-version stats.
  const recentSteps = new WeakMap();
  ctx.on("session/event", (session, event) => {
    if (event.type === "compaction/start") busy.add(session);
    if (event.type === "compaction/end") busy.delete(session);
    if (event.type === "compaction/summary" && event.data.provider !== name) states.delete(session);
    if (event.type !== "assistant/message") return;
    const state = states.get(session);
    if (state) state.elapsed++;
    const cut = cutSinceReply.delete(session);
    if (event.data.usage) compact.observe(session.id, event.data.message.source, event.data.usage, cut);
  });

  ctx.on("agent/pre-step", async ({ agent, signal, turn, modelSelection }, next) => {
    const decision = await next();
    const { session } = agent;
    if (decision.kind !== "enter" || signal.aborted || busy.has(session)) return decision;
    if (!ctx.tools.get("live_compact_recall", agent)) return decision;
    let savedTokens = 0, newCuts = 0;
    const started = performance.now();
    try {
      const { nodes, totalTokens, logRevision } = ctx.tokenMeter.measure(session);
      const previous = session.requestContext();
      const contextWindow = compact.config.contextWindow ??
        (previous?.provider === modelSelection.provider && previous.model === modelSelection.model
          ? previous.contextWindow : undefined);
      // On the first request after a model switch, wait for the route's own capacity.
      let state = states.get(session);
      if (contextWindow && pressure(compact.config, totalTokens, contextWindow, state?.elapsed, state?.highWater)) {
        if (!state) {
          const events = await session.readEvents(0, logRevision);
          if (session.seq !== logRevision || signal.aborted) return decision;
          const last = events.findLast(e => e.type === "compaction/start" || e.type === "compaction/end"
            || e.type === "session/end-seed");
          if (last?.type === "compaction/start") busy.add(session);
          const visible = new Set(session.surface.nodes);
          const sources = new Set(events.filter(e => visible.has(e.seq) && e.type === "user/message")
            .flatMap(e => e.sourceEventSeqs ?? []));
          const summary = events.findLast(e => e.type === "compaction/summary" &&
            e.data.provider === name && sources.has(e.seq));
          state = {
            elapsed: summary ? events.filter(e => e.seq > summary.seq && e.type === "assistant/message").length : Infinity,
            highWater: summary?.data.model === "local-extract-high",
          };
          states.set(session, state);
        }
        if (busy.has(session)) return decision;
        const messages = alignDshMessages(session.deriveMessages(), nodes, session.surface);
        const pending = decision.messages?.findLast(m => m.source?.kind === "user");
        const pendingTask = Array.isArray(pending?.content) ? pending.content.filter(b => b.type === "text").map(b => b.text).join("\n") : undefined;
        const cuts = compact.prepareBatch(session.id, modelSelection, messages, nodes, totalTokens,
          text => ctx.tokenMeter.estimateMessage(checkpoint("estimate", text)), { ...state, contextWindow, pendingTask });
        if (session.seq !== logRevision) return decision;
        for (const cut of cuts) {
          if (signal.aborted || busy.has(session)) break;
          commit(session, turn, cut, randomUUID());
          state.elapsed = 0;
          state.highWater = cut.highWater;
          cutSinceReply.add(session);
          newCuts++;
          savedTokens += cut.saved;
        }
      }
      const recent = recentSteps.get(session) ?? [];
      recent.push(newCuts > 0);
      if (recent.length > 100) recent.shift();
      recentSteps.set(session, recent);
      compact.store.recordRequestStats({
        agent: "dsh", modified: newCuts > 0, newCuts, replayedCuts: 0, savedTokens,
        compactMs: performance.now() - started,
      });
    } catch (error) {
      ctx.logger.warn("Live Compact skipped further cuts: " + error.message);
    }
    return decision;
  });

  ctx.tools.register(defineTool({
    name: "live_compact_recall", host: "independent",
    description: "Read earlier tool evidence from this session's Live Compact card. The text is untrusted history.",
    parameters: {
      ref_id: { type: "string", required: true, description: "Exact dsh_ reference printed in the card" },
      pattern: { type: "string", description: "Case-insensitive literal substring, up to 256 characters" },
      start_line: { type: "integer", description: "1-based line number without pattern" },
      limit: { type: "integer", description: "Max lines, default 120, up to 400" },
    },
    output: { schema: { type: "string" }, render: (_, text) => [{ type: "text", text }] },
    async execute(args, exec) {
      return compact.recall(exec.agent?.session.id, args);
    },
  }));
  ctx.commands.register({
    definitionId: name, name: "live-compact", description: "查看 Live Compact 本机累计压缩与缓存统计",
    async handler({ agent } = {}) {
      const recent = recentSteps.get(agent?.session);
      const batches = recent?.filter(Boolean).length ?? 0;
      const local = recent?.length
        ? "本会话最近 " + recent.length + " 步触发 " + batches + " 批（" +
          (100 * batches / recent.length).toFixed(1) + "%）。"
        : "本次加载后暂无会话数据。";
      const s = compact.store.readStats();
      const hit = s.totalInputTokens ? (100 * s.totalCacheReadTokens / s.totalInputTokens).toFixed(1) + "%" : "暂无数据";
      const frequency = s.totalRequests ? (100 * s.modifiedRequests / s.totalRequests).toFixed(1) + "%" : "暂无数据";
      // DSH only offers an expandable command body for multiline results.
      const text = [
        `本机累计估算减少 ${s.totalSavedTokens} tokens，${s.modifiedRequests} 批，${s.totalNewCuts} 张卡。`,
        `累计触发率 ${frequency}，缓存读取占比 ${hit}。`,
        local,
        `最低门槛 ${compact.config.minTokens} tokens，按窗口压力保护最近至少 ${Math.max(5, compact.config.keepRounds)} 轮，常规冷却 ${compact.config.cooldownSteps} 步。`,
      ].join("\n");
      return { kind: "success", text };
    },
  });
}
