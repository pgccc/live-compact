import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { compactCheckpointSource, toolPairingBalancedBefore, toolPairingBalancedAfter } from "@deepseek-ai/dsh-compaction";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { GatewayPrices } from "../../src/proxy/prices.ts";
import { periodLabels } from "./periods.js";
import { formatCount, formatRate, summarizeStats } from "../../src/core/statistics.ts";
import { DEFAULT_CONFIG } from "../../src/core/config.ts";
import { maySchedule, schedule } from "../../src/core/continuity.ts";
import { alignDshMessages, DshCompact, dshInputPressure, DSH_AUTO_RECALL } from "../../src/adapters/dsh.ts";
import { evidenceDigest, checkEvidenceAnswer } from "../../src/core/evidence-check.ts";
import { exactLookup } from "../../src/core/auto-recall.ts";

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
  predictive: z.boolean().default(DEFAULT_CONFIG.predictive),
  autoRecall: z.boolean().default(DSH_AUTO_RECALL),
});

function checkpoint(id, text) {
  return createUserMessage({
    source: compactCheckpointSource(id),
    content: [{ type: "text", text }],
  });
}

function makeRecall(text, refId, questionId) {
  return createUserMessage({
    source: { kind: "live-compact-recall", form: "notice", summary: "Live Compact 自动补回会话证据", refId, questionId },
    content: [{ type: "text", text }],
  });
}

function describeActivity(scope, { requests, compactedRequests, recallRequests, recallTokens }) {
  const percent = n => (100 * n / requests).toFixed(1) + "%";
  return `${scope} ${requests} 步触发 ${compactedRequests} 批（${percent(compactedRequests)}），`
    + `${recallRequests} 步自动补回证据（${percent(recallRequests)}），约 ${formatCount(recallTokens)} tokens。`;
}

// DSH commits the prompt after pre-step and streams replies before turn/end.
// Check only a completed direct answer to the exact admitted question. Never
// rewrite a settled message or enqueue another request on a mismatch.
class EvidenceChecks {
  pending = new WeakMap();

  expect(session, turn, step, notice, evidence, activity) {
    const { refId, index, line } = evidence;
    if (notice.source.refId !== refId || !/^dsh_[a-z0-9]+_[0-9a-f]{8}$/.test(refId) ||
        !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(line) || line < 1) return;
    this.pending.set(session, {
      turn, step, noticeId: notice.id, questionId: notice.source.questionId,
      expected: evidenceDigest(evidence), activity, refId, index, line,
    });
  }

  observe(session, { type, data }) {
    const check = this.pending.get(session);
    if (!check) return;
    if (type === "turn/start" || type === "compaction/start" ||
        (type === "step/start" && (data.turn !== check.turn || data.step !== check.step))) {
      this.pending.delete(session);
    } else if (type === "user/message") {
      if (data.id === check.noticeId) check.delivered = true;
      if (data.source.kind === "user") {
        if (!check.delivered || data.id !== check.questionId) this.pending.delete(session);
        else check.admitted = true;
      }
    } else if (type === "assistant/message") {
      const blocks = data.message.content;
      if (!check.admitted || data.turn !== check.turn || data.step !== check.step || data.interrupted ||
          blocks.some(b => b.type !== "text" && b.type !== "reasoning")) {
        this.pending.delete(session);
        return;
      }
      check.result = checkEvidenceAnswer(check.expected, blocks.filter(b => b.type === "text").map(b => b.text).join(""));
    } else if (type === "turn/end") {
      this.pending.delete(session);
      if (data.turn !== check.turn || data.reason.kind !== "completed" || !check.result || check.result === "unchecked") return;
      const { refId, index, line, result } = check;
      check.activity.check = result;
      if (result === "match") return;
      const issue = result === "refusal" ? "存在已核验的原文，模型仍回答 UNKNOWN" : "回答与已核验的原文不一致";
      const warning = `${issue}。请用 live_compact_recall 回查卡 ${refId}，核对工具 #${index} 输出第 ${line} 行。`;
      check.activity.review = { refId, index, line, questionId: check.questionId, digest: check.expected.digest };
      check.activity.warning = warning;
      return warning;
    }
  }
}

function describeChecks(recent = []) {
  const checks = recent.filter(s => s.check);
  if (!checks.length) return [];
  const count = kind => checks.filter(s => s.check === kind).length;
  const warning = checks.findLast(s => s.warning)?.warning;
  return [
    `上述步骤中已核对 ${checks.length} 次精确回答，一致 ${count("match")} 次，误拒答 ${count("refusal")} 次，不符 ${count("mismatch")} 次。`,
    ...(warning ? ["最近一次异常：" + warning + " 可输入 /live-compact-check 在本机核对。"] : []),
  ];
}

function latestExactTask(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user" || message.source.kind !== "user" ||
        message.content.some(block => block.type !== "text")) continue;
    const task = message.content.map(block => block.text).join("\n");
    // Stop at the latest eligible question, even if its source has expired.
    if (exactLookup(task)) return task;
  }
}

function verifiedResult(source) {
  if (!source) return { kind: "error", text: "当前会话无法核验唯一原文。请检查问题、文件名和原始记录。" };
  const location = source.fileLine ? source.file + " 第 " + source.fileLine + " 行" :
    source.file + "，工具 #" + source.index + " 输出第 " + source.line + " 行";
  const printable = text => text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return { kind: "success", text: location + "，已核验 " + printable(source.key) + "\n" + printable(source.value) };
}

function describeDecision(d) {
  if (!d) return [];
  const tokens = value => value == null ? "未知" : formatCount(value);
  const reason = {
    "backup-failed": "备份失败，已保留原文",
    "unknown-window": "等待当前模型窗口", "below-min-tokens": "未达最低输入量", "below-pressure": "窗口压力低",
    "above-stop-line": "达到停止线", "high-water-wait": "等待再次进入高压", cooldown: "冷却中",
    "no-complete-rounds": "没有完整工具轮", "recent-rounds": "保留最近工具轮",
    "protected-evidence": "保护关键证据", "large-only": "仅处理超大输出", "chunk-limit": "单段过大",
    "insufficient-savings": "预计净收益不足", "cache-cost": "缓存成本过高", "adaptive-warming": "观察缓存命中",
    "cache-prefix": "保留已有缓存，等待更大批次",
    compacted: "已压缩", "step-failed": "处理失败，详见插件日志",
  }[d.reason] ?? d.reason;
  return [
    "上一步 " + reason + "，上下文 " + tokens(d.total) + " / " + tokens(d.window) + " tokens。",
    ...(d.pendingTokens || d.inputMargin ? ["其中待发消息约 " + tokens(d.pendingTokens ?? 0) +
      " tokens，按上次用量为新增内容预留 " + tokens(d.inputMargin ?? 0) + " tokens。"] : []),
    ...(d.growth ? ["近期每轮增长约 " + tokens(d.growth) + "，预计达到 " + tokens(d.projected) + " tokens。"
      + (d.predictive ? "已按预测调整。" : "")] : []),
    ...(d.reason === "cooldown" ? ["常规冷却还剩 " + d.cooldownRemaining + " 步。"] : []),
    ...(d.eligibleTokens !== undefined ? ["可选 " + tokens(d.eligibleTokens) + "，保护 " + tokens(d.protectedTokens) +
      "，计划释放 " + tokens(d.plannedSavings ?? 0) + " tokens。"] : []),
    ...(d.recallTokens ? ["按任务补回约 " + tokens(d.recallTokens) + " tokens。"] : []),
    ...(d.cacheRatio !== undefined ? ["缓存读取单价为普通输入的 " + (100 * d.cacheRatio).toFixed(2) + "%。"] : []),
    ...(d.warmTokens ? ["改写可能影响约 " + tokens(d.warmTokens) + " tokens 的缓存。"] : []),
  ];
}

function shadowPrice({ shadowedSeqs, shadowedTokenCount }) {
  const shadowedRange = { start: shadowedSeqs[0], end: shadowedSeqs.at(-1) };
  return { shadowedRange, shadowedSeqs, shadowedTokenCount };
}

// Desktop groups checkpoints by compactionId. Only the individual ranges may
// arm a replacement price, since gaps between them stay on the surface.
function commitBatch(session, turn, signal, cuts, committed) {
  const compactionId = randomUUID();
  const entries = cuts.map(cut => {
    const price = shadowPrice(cut);
    const { start, end } = price.shadowedRange;
    if (!toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
      throw new Error("Unbalanced DSH tool range");
    }
    return { cut, price, message: checkpoint(compactionId, cut.text) };
  });
  const lifecycle = { compactionId, turn };
  const metadata = { compactionId, provider: name, model: cuts[0].highWater ? "local-extract-high" : "local-extract" };
  const opened = session.append("compaction/start", lifecycle);
  let complete = false;
  try {
    // V4 replay validates every summary/prune against a contiguous span
    // that is still on the surface. The final summary prices the final
    // replacement only. Its display text covers all cards in this batch.
    for (const { cut, price, message } of entries) {
      signal.throwIfAborted();
      const { start, end } = price.shadowedRange;
      const last = committed.length + 1 === entries.length;
      let summary = message.content;
      if (last && entries.length > 1) {
        const records = cuts.reduce((n, c) => n + c.shadowedSeqs.length, 0);
        const tokens = cuts.reduce((n, c) => n + c.shadowedTokenCount, 0);
        const total = `本批 ${cuts.length} 张卡，共替换 ${records} 条历史记录，原文约 ${tokens} tokens。`;
        summary = [{ type: "text", text: total + "\n\n" + cuts.map(c => c.text).join("\n\n---\n\n") }];
      }
      const meter = last
        ? session.append("compaction/summary", { ...metadata, ...price, summary })
        : session.append("compaction/prune", price);
      session.append("user/message", message, {
        surfaceOp: { op: "replace", startSeq: start, endSeq: end },
        sourceEventSeqs: [opened.seq, meter.seq, ...cut.shadowedSeqs],
      });
      committed.push(cut);
    }
    complete = true;
  } finally {
    session.append("compaction/end", complete ? lifecycle : { ...lifecycle, error: "Live Compact commit failed" });
  }
}

export function apply(ctx, config) {
  const compact = new DshCompact({
    ...config, shadowDir: join(process.env.DSH_HOME || join(homedir(), ".dsh"), name),
  });
  // DSH restricts exact Fetch routes to the owner. Headless has no connection.
  ctx.inject(["connection"], scope => {
    scope.connection.fetch.register({
      path: "/api/live-compact.stats", methods: ["GET"], requestBody: "buffered",
      async fetch() {
        try {
          return Response.json(summarizeStats(compact.store.readStats(true), "dsh"), {
            headers: { "Cache-Control": "no-store" },
          });
        } catch {
          return new Response(null, { status: 500 });
        }
      },
    });
  });
  const catalog = new GatewayPrices();
  const cutSinceReply = new WeakSet();
  const busy = new WeakSet();
  const states = new WeakMap();
  // Bounded activity and source coordinates only. Never retain questions or evidence text.
  const recentSteps = new WeakMap();
  const checks = new EvidenceChecks();
  const decisions = new WeakMap();
  ctx.on("session/event", (session, event) => {
    const warning = checks.observe(session, event);
    if (warning) ctx.logger.warn(warning);
    if (event.type === "compaction/start") busy.add(session);
    if (event.type === "compaction/end") busy.delete(session);
    if (event.type === "compaction/summary" && event.data.provider !== name) states.delete(session);
    if (event.type !== "assistant/message") return;
    const state = states.get(session);
    if (state) state.elapsed++;
    const cut = cutSinceReply.delete(session);
    if (event.data.usage) compact.observe(session.id, event.data.message.source, event.data.usage, cut);
  });

  ctx.on("agent/pre-step", async ({ agent, signal, turn, step, modelSelection }, next) => {
    let decision = await next();
    const { session } = agent;
    if (decision.kind !== "enter" || signal.aborted || busy.has(session)) return decision;
    if (!ctx.tools.get("live_compact_recall", agent)) return decision;
    const committed = [];
    const activity = {};
    const diagnostics = {};
    const started = performance.now();
    let savedTokens = 0;
    try {
      const meter = ctx.tokenMeter.measure(session);
      const { nodes, logRevision } = meter;
      const previous = session.requestContext();
      const sameRoute = previous?.provider === modelSelection.provider && previous?.model === modelSelection.model;
      const contextWindow = compact.config.contextWindow ?? (sameRoute ? previous?.contextWindow : undefined);
      const pendingTokens = decision.messages?.reduce((sum, m) => sum + ctx.tokenMeter.estimateMessage(m), 0) ?? 0;
      const { totalTokens, margin, growthScale } = dshInputPressure(meter, pendingTokens, sameRoute);
      Object.assign(diagnostics, { pendingTokens, inputMargin: margin });
      // On the first request after a model switch, wait for the route's own capacity.
      let state = states.get(session);
      let beforeCommit;
      const pendingIndex = decision.messages?.findLastIndex(m => m.source?.kind === "user") ?? -1;
      const pending = decision.messages?.[pendingIndex];
      const pendingTask = Array.isArray(pending?.content)
        ? pending.content.filter(b => b.type === "text").map(b => b.text).join("\n") : undefined;
      const modelWindow = compact.config.adaptive;
      if (!contextWindow) Object.assign(diagnostics, { total: totalTokens, reason: "unknown-window" });
      else if (!maySchedule(compact.config, totalTokens, contextWindow, modelWindow)) {
        Object.assign(diagnostics, schedule(compact.config, totalTokens, contextWindow, state?.elapsed, state?.highWater, [], { modelWindow }).diagnostics);
      } else {
        if (!state) {
          const events = await session.readEvents(0, logRevision);
          if (session.seq !== logRevision || signal.aborted) return decision;
          const last = events.findLast(e => e.type === "compaction/start" || e.type === "compaction/end"
            || e.type === "session/end-seed");
          if (last?.type === "compaction/start") busy.add(session);
          const visible = new Set(session.surface.nodes);
          // The summary immediately precedes the last checkpoint in the batch.
          const visibleIds = new Set(events.filter(e => visible.has(e.seq) && e.type === "user/message"
            && e.data.source?.kind === "compact-checkpoint").map(e => e.data.source.compactionId));
          const summary = events.findLast(e => e.type === "compaction/summary" &&
            e.data.provider === name && visibleIds.has(e.data.compactionId));
          state = {
            elapsed: summary ? events.filter(e => e.seq > summary.seq && e.type === "assistant/message").length : Infinity,
            highWater: summary?.data.model === "local-extract-high",
          };
          states.set(session, state);
        }
        // Reprice follow-up questions after a high-water batch until emergency pressure.
        const priceLimit = state.highWater && pendingTask ? .85 : .75;
        const prices = modelWindow && compact.config.cacheReadRatio === undefined && totalTokens < contextWindow * priceLimit
          ? await catalog.magpie(modelSelection) : null;
        if (busy.has(session) || session.seq !== logRevision || signal.aborted) return decision;
        const messages = alignDshMessages(session.deriveMessages(), nodes, session.surface);
        const cuts = compact.prepareBatch(session.id, modelSelection, messages, nodes, totalTokens,
          text => ctx.tokenMeter.estimateMessage(checkpoint("estimate", text)),
          { ...state, contextWindow, pendingTask, diagnostics, growthScale, prices });
        if (session.seq !== logRevision || signal.aborted || busy.has(session)) return decision;
        if (cuts.length) {
          try {
            commitBatch(session, turn, signal, cuts, committed);
            // Cuts replace only tool rounds, never previous checkpoints. Search
            // the old cards if this batch supplied no evidence for the question.
            beforeCommit = messages;
          } catch (error) {
            if (!committed.length) throw error;
            ctx.logger.warn("Live Compact batch interrupted: " + error.message);
          } finally {
            // The planner estimates the whole batch. Only durable cards reached the surface.
            diagnostics.recallTokens = committed.reduce((sum, cut) => sum + cut.recallTokens, 0);
            savedTokens = committed.reduce((sum, cut) => sum + cut.saved, 0);
          }
          state.elapsed = 0;
          state.highWater = committed[0].highWater;
          cutSinceReply.add(session);
        }
      }
      diagnostics.after = totalTokens - savedTokens;
      if (committed.length) diagnostics.reason = "compacted";
      // DSH persists pre-step messages. Only add a notice immediately
      // before a real new question, never on a tool continuation or retry.
      if (compact.config.autoRecall && !diagnostics.recallTokens && pendingTask && contextWindow && !signal.aborted &&
          !busy.has(session) && (beforeCommit || session.seq === logRevision) &&
          !decision.messages.some(m => m.source?.kind === "live-compact-recall")) {
        const room = Math.floor(contextWindow * .85) - diagnostics.after;
        if (room > 0) {
          const note = compact.taskRecall(session.id, beforeCommit ?? session.deriveMessages(), pendingTask,
            (text, refId) => ctx.tokenMeter.estimateMessage(makeRecall(text, refId, pending.id)), pending.id, Math.floor(room / growthScale));
          if (note && Math.ceil(note.tokens * growthScale) <= room) {
            const messages = decision.messages.slice();
            const notice = makeRecall(note.text, note.refId, pending.id);
            messages.splice(pendingIndex, 0, notice);
            if (note.exact) checks.expect(session, turn, step, notice, note.exact, activity);
            decision = { ...decision, messages };
            diagnostics.recallTokens = note.tokens;
            diagnostics.after += Math.ceil(note.tokens * growthScale);
          }
        }
      }
    } catch (error) {
      diagnostics.reason ??= "step-failed";
      ctx.logger.warn("Live Compact skipped further cuts: " + error.message);
    }
    const newCuts = committed.length;
    decisions.set(session, diagnostics);
    const recent = recentSteps.get(session) ?? [];
    activity.compacted = newCuts > 0;
    activity.recallTokens = diagnostics.recallTokens ?? 0;
    recent.push(activity);
    if (recent.length > 100) recent.shift();
    recentSteps.set(session, recent);
    try {
      compact.store.recordRequestStats({
        agent: "dsh", model: modelSelection?.model, modified: newCuts > 0, newCuts, replayedCuts: 0, savedTokens,
        originalTokens: committed.reduce((sum, cut) => sum + cut.originalTokens, 0),
        compactMs: performance.now() - started, decision: diagnostics,
      });
    } catch (error) {
      ctx.logger.warn("Live Compact stats unavailable: " + error.message);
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
    definitionId: name + "-answer", name: "live-compact-answer",
    description: "从本会话压缩备份查唯一原值，结果保留在命令记录中",
    input: { hint: "精确问题，留空查询最近一次精确提问" },
    // DSH persists command/done text. Suppress command/run arguments and
    // only reveal the value on this explicit local action, never in stats.
    recordInput: false,
    handler({ agent, rawInput = "" }) {
      const session = agent?.session;
      if (!session) return { kind: "error", text: "请先打开已有会话。" };
      const messages = session.deriveMessages();
      const task = rawInput.trim() || latestExactTask(messages);
      if (!task) return { kind: "error", text: "没有可核验的精确提问。请在命令后附上要求单个编号、声明原行或配置值的问题。" };
      return verifiedResult(compact.localAnswer(session.id, messages, task));
    },
  });
  ctx.commands.register({
    definitionId: name + "-check", name: "live-compact-check", description: "从本会话备份重新核验最近一次回答异常",
    async handler({ agent } = {}) {
      const session = agent?.session;
      const review = recentSteps.get(session)?.findLast(s => s.review)?.review;
      if (!review) return { kind: "success", text: "本次加载后，会话最近 100 步内没有待核对的精确回答。" };
      return verifiedResult(compact.recheck(session.id, session.deriveMessages(), review));
    },
  });
  ctx.commands.register({
    definitionId: name, name: "live-compact", description: "查看 Live Compact 本机累计压缩与缓存统计",
    async handler({ agent } = {}) {
      const recent = recentSteps.get(agent?.session);
      const local = recent?.length
        ? describeActivity("本会话最近", {
          requests: recent.length,
          compactedRequests: recent.filter(step => step.compacted).length,
          recallRequests: recent.filter(step => step.recallTokens > 0).length,
          recallTokens: recent.reduce((sum, step) => sum + step.recallTokens, 0),
        })
        : "本次加载后暂无会话数据。";
      let s;
      try {
        s = compact.store.readStats(true);
      } catch {
        return { kind: "error", text: "无法读取本机统计，请检查 stats.json。" };
      }
      let storage;
      try {
        const { bytes, maxBytes } = compact.store.cleanup();
        storage = "备份占用 " + (bytes / 1048576).toFixed(1) + " / " + maxBytes / 1048576 + " MiB。"
          + (bytes >= maxBytes * .8 ? "已达 80%，请留意旧备份轮转。" : "");
      } catch (error) {
        ctx.logger.warn("Live Compact storage status unavailable: " + error.message);
        storage = "备份容量暂时不可用。";
      }
      const summary = summarizeStats(s, "dsh");
      const { measured } = summary;
      // DSH only offers an expandable command body for multiline results.
      const text = [
        `本机累计估算减少 ${formatCount(s.totalSavedTokens)} tokens，${formatCount(s.modifiedRequests)} 批，${formatCount(s.totalNewCuts)} 张卡。`,
        ...summary.models.map(m =>
          `模型 ${m.model ?? "未归属"} · 压缩 ${formatCount(m.batches)} 次，估算节省 ${formatCount(m.savedTokens)} tokens。`),
        ...(summary.trackingSince
          ? [`分时统计始于 ${summary.trackingSince.replace("T", " ")}（本机时间）。`,
            ...summary.periods.map(p => `${periodLabels[p.period]}压缩 ${formatCount(p.batches)} 次，估算节省 ${formatCount(p.savedTokens)} tokens。`)]
          : ["暂无分时记录，新版首次处理请求后开始统计。"]),
        measured.batches
          ? `压缩率 ${formatRate(summary.compressionRate)}（已计量 ${formatCount(measured.batches)} 批，原文 ${formatCount(measured.originalTokens)} → 摘录 ${formatCount(measured.cardTokens)} tokens）。`
          : "压缩率暂无数据，下一批压缩后开始计量。",
        `累计触发率 ${formatRate(summary.triggerRate, "暂无数据")}，缓存读取占比 ${formatRate(summary.cacheReadRate, "暂无数据")}。`,
        s.activity.requests
          ? `本机已跟踪补回的 ${formatCount(s.activity.requests)} 步中，${formatCount(s.activity.recallRequests)} 步自动补回证据（${formatRate(s.activity.recallRate)}），约 ${formatCount(s.activity.recallTokens)} tokens。`
          : "暂无自动补回统计。",
        local,
        ...describeChecks(recent),
        ...describeDecision(decisions.get(agent?.session)),
        storage,
        `最低门槛 ${formatCount(compact.config.minTokens)} tokens，按窗口压力保护最近至少 ${Math.max(5, compact.config.keepRounds)} 轮，常规冷却 ${compact.config.cooldownSteps} 步。`,
      ].join("\n");
      return { kind: "success", text };
    },
  });
}
