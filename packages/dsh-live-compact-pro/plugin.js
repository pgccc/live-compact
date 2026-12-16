import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { compactCheckpointSource, toolPairingBalancedBefore, toolPairingBalancedAfter } from "@deepseek-ai/dsh-compaction";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { alignDshMessages, DshCompact } from "../../src/adapters/dsh.ts";

export const name = "dsh-live-compact-pro";
export const inject = ["tools", "commands", "tokenMeter"];
export const Config = z.object({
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
      shadowedSeqs, shadowedTokenCount, provider: name, model: "local-extract",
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
  const checked = new WeakSet();
  ctx.on("session/event", (session, event) => {
    if (event.type === "compaction/start") busy.add(session);
    if (event.type === "compaction/end") busy.delete(session);
    if (event.type !== "assistant/message") return;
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
      while (newCuts < compact.config.maxCutsPerTurn && !signal.aborted && !busy.has(session)) {
        const { nodes, totalTokens, logRevision } = ctx.tokenMeter.measure(session);
        if (totalTokens < compact.config.minTokens) break;
        // A resumed session can have a durable lock from a previous process.
        if (!checked.has(session)) {
          const events = await session.readEvents(0, logRevision);
          if (session.seq !== logRevision || signal.aborted) break;
          const last = events.findLast(e => e.type === "compaction/start" || e.type === "compaction/end"
            || e.type === "session/end-seed");
          if (last?.type === "compaction/start") busy.add(session);
          checked.add(session);
          if (busy.has(session)) break;
        }
        const id = randomUUID();
        const messages = alignDshMessages(session.deriveMessages(), nodes, session.surface);
        const cut = compact.prepare(session.id, modelSelection, messages, nodes,
          totalTokens, text => ctx.tokenMeter.estimateMessage(checkpoint(id, text)), newCuts > 0);
        if (!cut || signal.aborted || session.seq !== logRevision) break;
        commit(session, turn, cut, id);
        cutSinceReply.add(session);
        newCuts++;
        savedTokens += cut.saved;
      }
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
    async handler() {
      const s = compact.store.readStats();
      const hit = s.totalInputTokens ? (100 * s.totalCacheReadTokens / s.totalInputTokens).toFixed(1) + "%" : "暂无数据";
      return { kind: "success", text: "Live Compact · " + s.totalNewCuts + " 次压缩，估算减少 " +
        s.totalSavedTokens + " tokens，缓存读取占比 " + hit + "。触发阈值 " +
        compact.config.minTokens + " tokens，保留最近 " + compact.config.keepRounds + " 个工具轮。" };
    },
  });
}
