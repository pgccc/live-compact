import { buildEvidence, linkedBuildEvidence } from "../../src/core/build-evidence.ts";
import { observePrefix, prefixRisk, restorePrefix } from "../../src/core/cost.ts";
import { RollbackAllowance,rollbackLimit,simulationLimit } from "../../src/core/rollback-budget.ts";
import { workProgress,emptyCompletion,resumeWork,verificationReserve } from "../../src/core/work-progress.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { compactCheckpointSource, toolPairingBalancedBefore, toolPairingBalancedAfter } from "@deepseek-ai/dsh-compaction";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { missedContract, stateDelivery, transitionDelivery,bindingDelivery,snapshotDelivery } from "../../src/core/delivery.ts";
import { periodLabels } from "./periods.js";
import { formatCount, formatRate, summarizeStats } from "../../src/core/statistics.ts";
import { DEFAULT_CONFIG } from "../../src/core/config.ts";
import { maySchedule, schedule } from "../../src/core/continuity.ts";
import { alignDshMessages, DshCompact, dshInputPressure, DSH_AUTO_RECALL } from "../../src/adapters/dsh.ts";
import { evidenceDigest, checkEvidenceAnswer } from "../../src/core/evidence-check.ts";
import { exactLookup } from "../../src/core/auto-recall.ts";
import { isSlimmedText } from "../../src/core/plan.ts";

export const name = "dsh-live-compact-pro";
export const inject = ["tools", "commands", "tokenMeter"];
export const Config = z.object({
  preserveThinking: z.boolean().default(true),
  compactAtTurnBoundary: z.boolean().default(true),
  structuredEncoding: z.boolean().default(false),
  taskGuidance: z.boolean().default(false),
  workReminders: z.boolean().default(false),
  resumeEmptyWork: z.boolean().default(false),
  verificationAfterTools: z.number().step(1).min(1).max(60),
  simulationOutputLimit: z.number().step(1).min(256).max(16384),
  rollbackOutputLimit: z.number().step(1).min(256).max(16384),
  strategy: z.union(["auto", "conservative", "balanced", "economy"]).default("auto"),
  modelPrices: z.dict(z.object({input:z.number().required(), cached:z.number().required(), output:z.number().required()})),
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
    "mid-turn-wait": "等待本轮思考完成后再压缩",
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
    ...(d.freshLog ? ["本步在首次发送前折叠新工具结果，保留原工具调用和已有前缀。"] : []),
    ...(d.slimmed ? ["本步采用原位瘦身模式（保留模型分析结论与工具调用轨迹，仅压缩旧工具输出正文）。"] : []),
    ...(d.repeatDeferred ? ["已有压缩记录，本次重写预计持续收益不足，继续沿用当前前缀。"] : []),
    ...(d.recoveredPrefix ? ["单次零命中后已连续恢复，保留冷缓存风险记录。"] : []),
    ...(d.cautiousDeferred ? ["保守模式暂缓改写，缺少回本依据或预计持续收益不足。"] : []),
    ...(d.sustainedSteps !== undefined ? [d.sustainedSteps===null?"当前估计下无法持续回本。":
      "计入再次冷启动风险后，预计持续回本需要 " + d.sustainedSteps + " 次请求，预留约 " + tokens(d.coldReserve) + " 个普通输入 tokens 的费用。"] : []),
    ...(d.hotDeferred ? ["保留热缓存，本轮预留 " + tokens(d.forecastReserve) + " tokens 后仍有空间，暂缓改写。"] : []),
    ...(d.forecastGrowth ? ["预计每步增长 " + tokens(d.forecastGrowth) + " tokens，后续输入估算成本为普通输入的 " + (100*d.futureRatio).toFixed(2) + "%。"] : []),
    ...(d.prefixRisk !== undefined ? ["按近期用量估计，约 " + (d.prefixRisk*100).toFixed(2) + "% 的旧前缀可能未命中。"] : []),
    ...(d.candidateStarts ? ["评估 " + d.candidateStarts + " 个切点，预计保留前缀 " + tokens(d.preservedTokens) + " tokens。"] : []),
    ...(d.capacityOverride && d.reason === "compacted" ? ["窗口余量不足，本次压缩优先释放空间，预计无法在观察期内回本。"] : []),
    ...(d.remainingSteps ? ["按接下来 " + d.remainingSteps + " 次请求估算，" +
      (d.paybackSteps == null ? "当前价格下无法回本。" : "需 " + d.paybackSteps + " 次请求才有净收益。")] : []),
    ...(d.fullMissPayback !== undefined ? [d.fullMissPayback===null ?
      "若改写后保留前缀完全未命中，预计无法回本。" :
      "若改写后保留前缀完全未命中，预计需 " + d.fullMissPayback + " 次请求才能回本。"] : []),
    ...(d.warmTokens ? ["改写可能影响约 " + tokens(d.warmTokens) + " tokens 的缓存。"] : []),
  ];
}

function shadowPrice({ shadowedSeqs, shadowedTokenCount }) {
  const shadowedRange = { start: shadowedSeqs[0], end: shadowedSeqs.at(-1) };
  return { shadowedRange, shadowedSeqs, shadowedTokenCount };
}

// Desktop groups checkpoints by compactionId. Only the individual ranges may
// arm a replacement price, since gaps between them stay on the surface.
function commitBatch(session, turn, signal, cuts, committed, fresh, slimSources) {
  const compactionId = randomUUID();
  const isSlimBatch = !fresh && cuts.every(cut => cut.mode === "tool-slim");
  const entries = cuts.map(cut => {
    const price = shadowPrice(cut);
    const { start, end } = price.shadowedRange;
    if (fresh) {
      if (cuts.length!==1 || start!==end || start!==fresh.seq) throw new Error("Stale result");
      return { cut, price, eventType: "tool/result", message: fresh.message, replacement: { ...fresh.data, message: fresh.message } };
    }
    if (cut.mode === "tool-slim") {
      if (start !== end) throw new Error("Tool slim must target a single tool result");
      const origData = slimSources?.get(start);
      if (!origData?.message || origData.message.role !== "tool") {
        throw new Error("Missing original tool/result event for slimming");
      }
      const message = { ...origData.message, content: [{ type: "text", text: cut.text }] };
      return { cut, price, eventType: "tool/result", message, replacement: { ...origData, message } };
    }
    if (!toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
      throw new Error("Unbalanced DSH tool range");
    }
    const message = checkpoint(compactionId, cut.text);
    return { cut, price, eventType: "user/message", message, replacement: message };
  });
  const lifecycle = { compactionId, turn };
  const metadata = {
    compactionId,
    provider: name,
    model: fresh
      ? "local-status"
      : isSlimBatch
        ? (cuts[0].highWater ? "local-slim-high" : "local-slim")
        : (cuts[0].highWater ? "local-extract-high" : "local-extract"),
  };
  const opened = session.append("compaction/start", lifecycle);
  let complete = false;
  try {
    // V4 replay validates every summary/prune against a contiguous span
    // that is still on the surface. The final summary prices the final
    // replacement only. Its display text covers all cards in this batch.
    for (const { cut, price, eventType, message, replacement } of entries) {
      signal.throwIfAborted();
      const { start, end } = price.shadowedRange;
      const last = committed.length + 1 === entries.length;
      let summary = message.content;
      if (last && entries.length > 1) {
        const records = cuts.reduce((n, c) => n + c.shadowedSeqs.length, 0);
        const tokens = cuts.reduce((n, c) => n + c.shadowedTokenCount, 0);
        const total = `本批 ${cuts.length} 项，共替换 ${records} 条历史记录，原文约 ${tokens} tokens。`;
        summary = [{ type: "text", text: total + "\n\n" + cuts.map(c => c.text).join("\n\n---\n\n") }];
      }
      const meter = last
        ? session.append("compaction/summary", { ...metadata, ...price, summary })
        : session.append("compaction/prune", price);
      session.append(eventType, replacement, {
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

function usageAnchor(data) {
  const usage = data?.usage;
  const source = data?.message?.source;
  if (!usage || !source || !Number.isSafeInteger(usage.inputTokens) || !Number.isSafeInteger(usage.outputTokens)) return;
  const input = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  if (Number.isSafeInteger(input) && input > 0 && usage.outputTokens >= 0) {
    // Reasoning/thinking tokens do not persist into subsequent input prompts.
    // Measure retained visible output so deep thinking does not inflate growth/headroom
    // and trigger panic cache-busting re-cuts.
    let retainedOutput = usage.outputTokens;
    if (Number.isSafeInteger(usage.reasoningTokens) && usage.reasoningTokens > 0) {
      retainedOutput = Math.max(0, usage.outputTokens - usage.reasoningTokens);
    } else if (Array.isArray(data.message?.content) && data.message.content.some(b => b.type === "reasoning")) {
      const visibleChars = data.message.content
        .filter(b => b.type !== "reasoning")
        .reduce((sum, b) => sum + (typeof b.text === "string" ? b.text.length : typeof b.arguments === "string" ? b.arguments.length + (b.name?.length ?? 0) : 0), 0);
      retainedOutput = Math.min(usage.outputTokens, Math.ceil(visibleChars / 2) + 32);
    }
    return { input, cached:usage.cacheReadTokens, output:retainedOutput, provider:source.provider, model:source.model,
      replyId: !data.interrupted && !data.message.isError &&
        data.message.content.every(b=>b.type==="text" || b.type==="reasoning") ? data.message.id : undefined };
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
  const requestLimits=new WeakMap();
  const allowance=new RollbackAllowance();
  const empty=new WeakMap();
  const resumed=new WeakMap();
  if(config.rollbackOutputLimit||config.simulationOutputLimit)ctx.on("agent/request",async({agent,turn,step,signal},next)=>{
    const proposal=await next();
    if(signal.aborted)return proposal;
    const expected=requestLimits.get(agent.session);
    return allowance.apply(agent.session,proposal,expected?.turn===turn&&expected?.step===step?expected.limit:undefined);
  });
  if(config.resumeEmptyWork)ctx.on("agent/turn-stopping",({agent,turn,signal})=>{
    const session=agent.session,candidate=empty.get(session);
    empty.delete(session);
    if(!candidate||candidate.turn!==turn||signal.aborted||agent.inbox?.hasPending||
       busy.has(session)||resumed.get(session)===turn||typeof agent.inject!=="function")return;
    const hint=resumeWork(session.deriveMessages(),candidate.id);
    if(!hint)return;
    resumed.set(session,turn);
    agent.inject(createUserMessage({source:{kind:"live-compact-resume",form:"notice",questionId:hint.questionId,
      summary:"Live Compact 中断恢复"},content:[{type:"text",text:hint.text}]}));
  });
  const freshResults = new WeakMap();
  const cutSinceReply = new WeakSet();
  const busy = new WeakSet();
  const states = new WeakMap();
  // Bounded activity and source coordinates only. Never retain questions or evidence text.
  const recentSteps = new WeakMap();
  const checks = new EvidenceChecks();
  const decisions = new WeakMap();
  ctx.on("session/event", (session, event) => {
    if(event.type==="tool/result"&&event.surfaceOp==="append"){
      freshResults.set(session,{seq:event.seq,turn:event.data.turn,data:event.data,id:event.data.message.id});
    }else if(event.type==="assistant/message"||event.type==="compaction/start")freshResults.delete(session);
    const warning = checks.observe(session, event);
    if (warning) ctx.logger.warn(warning);
    if (event.type === "compaction/start") busy.add(session);
    if (event.type === "compaction/end") busy.delete(session);
    if (event.type === "compaction/summary" && event.data.provider !== name) states.delete(session);
    if(event.type==="turn/end"||event.type==="turn/start")empty.delete(session);
    if (event.type !== "assistant/message") return;
    empty.delete(session);
    if(config.resumeEmptyWork&&emptyCompletion(event.data)){
      empty.set(session,{turn:event.data.turn,id:event.data.message.id});
    }
    const state = states.get(session);
    const cut = cutSinceReply.delete(session);
    if (state) {
      state.elapsed++;
      state.previous = usageAnchor(event.data);
      state.prefix = observePrefix(state.prefix, state.previous, cut);
    }
    if (event.data.usage) compact.observe(session.id, event.data.message.source, event.data.usage, cut);
  });

  ctx.on("agent/pre-step", async ({ agent, signal, turn, step, modelSelection }, next) => {
    let decision = await next();
    const { session } = agent;
    if (decision.kind !== "enter" || signal.aborted || busy.has(session)) return decision;
    if (!ctx.tools.get("live_compact_recall", agent)) return decision;
    const latest=freshResults.get(session);
    freshResults.delete(session);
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
      let formatLimit = contextWindow ? contextWindow * .95 : 0;
      const pendingIndex = decision.messages?.findLastIndex(m => m.source?.kind === "user") ?? -1;
      const pending = decision.messages?.[pendingIndex];
      const pendingTask = Array.isArray(pending?.content)
        ? pending.content.filter(b => b.type === "text").map(b => b.text).join("\n") : undefined;
      if(config.rollbackOutputLimit||config.simulationOutputLimit){
        const prior=requestLimits.get(session);
        const explicit=rollbackLimit(pendingTask??"",config.rollbackOutputLimit);
        let limit=explicit??simulationLimit(pendingTask??"",config.simulationOutputLimit);
        // A read can be the first step of a nested simulation. Carry the
        // opt-in ceiling through paired reads only, never across turns.
        if(!decision.messages.length&&latest?.turn===turn&&latest.seq===nodes.at(-1)?.seq&&
            prior?.simulation&&prior.turn===turn&&prior.step+1===step){
          const history=session.deriveMessages(),result=history.at(-1),call=history.at(-2);
          const tools=call?.content.filter(b=>b.type==="tool-call")??[];
          if(result?.role==="tool"&&!result.isError&&result.id===latest.id&&
              call?.role==="assistant"&&tools.length===1&&tools[0].name==="read"&&
              tools[0].id&&tools[0].id===result.toolCallId)limit=prior.limit;
        }
        if(limit)requestLimits.set(session,{turn,step,limit,simulation:!explicit});
        else requestLimits.delete(session);
      }
      const modelWindow = compact.config.adaptive;
      if (!contextWindow) Object.assign(diagnostics, { total: totalTokens, reason: "unknown-window" });
      else if (!maySchedule(compact.config, totalTokens, contextWindow, modelWindow)) {
        Object.assign(diagnostics, schedule(compact.config, totalTokens, contextWindow, state?.elapsed, state?.highWater, [], { modelWindow }).diagnostics);
      } else {
        let loadedEvents;
        if (!state) {
          const events = await session.readEvents(0, logRevision);
          loadedEvents = events;
          if (session.seq !== logRevision || signal.aborted) return decision;
          const last = events.findLast(e => e.type === "compaction/start" || e.type === "compaction/end"
            || e.type === "session/end-seed");
          if (last?.type === "compaction/start") busy.add(session);
          const visible = new Set(session.surface.nodes);
          // The summary immediately precedes the last checkpoint or slimmed tool in the batch.
          const visibleIds = new Set(events.filter(e => visible.has(e.seq) && e.type === "user/message"
            && e.data.source?.kind === "compact-checkpoint").map(e => e.data.source.compactionId));
          const visibleSources = new Set(events.filter(e => visible.has(e.seq))
            .flatMap(e => Array.isArray(e.sourceEventSeqs) ? e.sourceEventSeqs : []));
          const summary = events.findLast(e => e.type === "compaction/summary" &&
            e.data.provider === name && e.data.model !== "local-status" &&
            (visibleIds.has(e.data.compactionId) || visibleSources.has(e.seq)));
          // A fresh tool-result replacement has not invalidated any paid
          // prefix. Exclude only those matched lifecycle events on resume.
          const folds = new Set(events.filter(e=>e.type==="compaction/summary"&&
            e.data.provider===name&&e.data.model==="local-status").map(e=>e.data.compactionId));
          const history=folds.size?events.filter(e=>e.type!=="compaction/end"||!folds.has(e.data.compactionId)):events;
          const previousReply = history.findLast(e => e.type === "assistant/message" || e.type === "compaction/end");
          // Rebuild a bounded, session-local estimate across headless resumes.
          // Replaying counters must never book the same usage a second time.
          const prefix = restorePrefix(history, event => usageAnchor(event.data), compact.config.strategy==="conservative");
          state = {
            prefix,
            previous: previousReply?.type === "assistant/message" ? usageAnchor(previousReply.data) : undefined,
            elapsed: summary ? events.filter(e => e.seq > summary.seq && e.type === "assistant/message").length : Infinity,
            highWater: summary?.data.model === "local-extract-high" || summary?.data.model === "local-slim-high",
          };
          states.set(session, state);
        }
        // Reprice follow-up questions after a high-water batch until emergency pressure.
        const anchor = sameRoute && meter.baseline?.kind === "usage" ? meter.baseline : undefined;
        const recent = sameRoute && state.previous?.provider === modelSelection.provider &&
          state.previous?.model === modelSelection.model ? state.previous : undefined;
        const priorOutput = recent?.output ?? anchor?.usage?.outputTokens;
        const priorInput = recent?.input ?? (anchor && Number.isSafeInteger(priorOutput) && priorOutput >= 0
          ? anchor.tokens - priorOutput : undefined);
        const priceLimit = priorInput ? Infinity : state.highWater && pendingTask ? .85 : .75;
        const prices = modelWindow && compact.config.cacheReadRatio === undefined && totalTokens < contextWindow * priceLimit
          ? compact.price(modelSelection) : null;
        if (busy.has(session) || session.seq !== logRevision || signal.aborted) return decision;
        const messages = alignDshMessages(session.deriveMessages(), nodes, session.surface);
        const stableReply = !!recent?.replyId && meter.baseline?.kind === "estimated" &&
          messages.at(-1)?.id === recent.replyId && decision.messages?.length === 1;
        if (stableReply && priorInput >= totalTokens * .8 &&
            priorInput + priorOutput + 1.5 * pendingTokens + 256 < formatLimit) {
          formatLimit = contextWindow;
        }
        let fresh,tail,retryLayout;
        const result=messages.at(-1);
        if(latest && nodes.length>=2 && latest.turn===turn && !decision.messages.length && latest.seq===nodes.at(-1)?.seq &&
            result?.role==="tool" && latest.id===result.id && !result.isError &&
            toolPairingBalancedBefore(session,nodes.at(-2)?.seq) && toolPairingBalancedAfter(session,latest.seq)) {
          const make=text=>({...result,content:[{type:"text",text}]});
          retryLayout=(fallback=false)=>compact.prepareStatus(session.id,messages,nodes,totalTokens,contextWindow,
            text=>ctx.tokenMeter.estimateMessage(make(text)),fallback);
          tail=retryLayout();
        }
        let cuts=tail?[tail]:compact.prepareBatch(session.id, modelSelection, messages, nodes, totalTokens,
          text => ctx.tokenMeter.estimateMessage(checkpoint("estimate", text)),
          { ...state, contextWindow, pendingTask, diagnostics, growthScale, prices, priorInput, priorOutput, stableReply,
            prefix:recent ? state.prefix : undefined, prefixRisk:recent ? prefixRisk(state.prefix) : undefined });
        // Preserve priority for emergency history cleanup. When it cannot
        // run, still remove reversible read framing from the unpaid suffix.
        if(!cuts.length && retryLayout && totalTokens>=contextWindow && compact.config.strategy==="conservative"){
          tail=retryLayout(true);
          if(tail){
            cuts=[tail];
            for(const k of ["cautiousDeferred","repeatDeferred","hotDeferred","capacityOverride","coldReserve","fullMissPayback","preservedTokens"])
              delete diagnostics[k];
          }
        }
        if(tail){
            const make=text=>({...result,content:[{type:"text",text}]});
            fresh={...latest,message:make(tail.text)};
            Object.assign(diagnostics,{strategy:compact.config.strategy,total:totalTokens,window:contextWindow,
              freshLog:true,encoding:tail.encoding,encodedRows:tail.encodedRows,plannedSavings:tail.saved,warmTokens:0,paybackSteps:1,remainingSteps:1,
              sustainedSteps:1,expectedNetTokens:tail.saved});
        }
        if (session.seq !== logRevision || signal.aborted || busy.has(session)) return decision;
        if (cuts.length) {
          let slimSources;
          if (!fresh && cuts.some(c => c.mode === "tool-slim")) {
            const events = loadedEvents ?? await session.readEvents(0, logRevision);
            if (session.seq !== logRevision || signal.aborted || busy.has(session)) return decision;
            slimSources = new Map();
            const wanted = new Set(cuts.filter(c => c.mode === "tool-slim").map(c => c.shadowedSeqs[0]));
            for (const ev of events) {
              if (ev.type === "tool/result" && wanted.has(ev.seq)) slimSources.set(ev.seq, ev.data);
            }
          }
          try {
            commitBatch(session, turn, signal, cuts, committed, fresh, slimSources);
            // Cuts replace only tool results or rounds, never previous checkpoints. Search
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
          if(!fresh){
            state.elapsed = 0;
            state.highWater = committed[0].highWater;
            cutSinceReply.add(session);
          }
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
      // Optional task-specific guidance notices (disabled by default to avoid interfering with model reasoning).
      const linked=compact.config.strategy==="auto";
      if (config.taskGuidance && (linked || compact.config.strategy === "balanced") && compact.config.autoRecall && pending?.id && pendingTask &&
          !diagnostics.recallTokens && contextWindow && !signal.aborted && !busy.has(session) &&
          (beforeCommit || session.seq === logRevision) && !decision.messages.some(m=>m.source?.kind==="live-compact-build")) {
        const text = (linked?linkedBuildEvidence:buildEvidence)(session.deriveMessages(), pendingTask, pending.id);
        if (text) {
          const notice = createUserMessage({source:{kind:"live-compact-build",form:"notice",
            questionId:pending.id,summary:"Live Compact 构建证据"},content:[{type:"text",text}]});
          const cost=ctx.tokenMeter.estimateMessage(notice);
          const ceiling=linked?contextWindow-Math.max(512, (diagnostics.growth??0)*3,pendingTokens*2):contextWindow*.85;
          if (Number.isSafeInteger(cost) && cost>0 && cost<=(linked?(/嵌套调用|版本对照/.test(text)?448:192):512) && diagnostics.after+Math.ceil(cost*growthScale)<=ceiling) {
            const messages=decision.messages.slice();
            messages.splice(pendingIndex,0,notice);
            decision={...decision,messages};
            diagnostics.recallTokens=cost;
            diagnostics.after+=Math.ceil(cost*growthScale);
          }
        }
      }
      const cautious=compact.config.strategy==="conservative";
      const hasCompacted = () => session.deriveMessages().some(m =>
        m.source?.kind === "compact-checkpoint" ||
        (m.role === "tool" && m.content?.some(b => b.type === "text" && b.text && isSlimmedText(b.text))));
      const allowNotice=!cautious || committed.length>0 || hasCompacted();
      if (config.taskGuidance && allowNotice && compact.config.autoRecall && pendingTask && contextWindow && !signal.aborted &&
          !busy.has(session) && (beforeCommit || session.seq === logRevision) &&
          (totalTokens >= compact.config.minTokens || (allowNotice && sameRoute && totalTokens<contextWindow &&
            totalTokens>=contextWindow*.4 && hasCompacted())) &&
          totalTokens < compact.config.stopTokens && diagnostics.after < contextWindow &&
          !decision.messages.some(m => m.source?.kind === "live-compact-format" || m.source?.kind === "live-compact-json" || m.source?.kind === "live-compact-state" || m.source?.kind === "live-compact-build" ||
            m.source?.kind === "live-compact-recall" && m.content?.some(b=>b.text?.includes("此前用户约定的 JSON 字段")))) {
        const history = beforeCommit ?? session.deriveMessages();
        const eligible=pending.id && !history.some(m=>m.id===pending.id || m.source?.questionId===pending.id);
        const snapshot=eligible&&snapshotDelivery(history,pendingTask);
        const sequence=eligible && !snapshot && (linked || compact.config.strategy==="balanced" ||
          compact.config.strategy==="economy"&&/初始状态|initial state/i.test(pendingTask)) && stateDelivery(history,pendingTask);
        const binding=eligible&&!snapshot&&!sequence&&bindingDelivery(history,pendingTask);
        const standard=eligible && !sequence && missedContract(history, pendingTask, !cautious && totalTokens >= contextWindow * .75);
        const transition=eligible && !sequence && !standard && transitionDelivery(history,pendingTask);
        const hint = standard || snapshot || sequence || binding || transition;
        if (hint) {
          const reminder = createUserMessage({ source: { kind: hint===snapshot?"live-compact-snapshot":hint===sequence?"live-compact-state":hint===binding?"live-compact-binding":transition?"live-compact-json":"live-compact-format", form:"notice",
            summary:"Live Compact 交付格式", questionId:pending.id }, content:[{type:"text",text:hint}] });
          const cost = ctx.tokenMeter.estimateMessage(reminder);
          const ceiling=(snapshot||sequence||hint===binding)?Math.max(formatLimit,contextWindow-Math.max(512,2*pendingTokens,3*(diagnostics.growth??0))):formatLimit;
          if (Number.isSafeInteger(cost) && cost>0 && cost<=128 && (diagnostics.recallTokens ?? 0)+cost<=512 && diagnostics.after+Math.ceil(cost*growthScale)<ceiling) {
            const messages = decision.messages.slice();
            messages.splice(messages.indexOf(pending),0,reminder);
            decision = {...decision, messages};
            diagnostics.recallTokens = (diagnostics.recallTokens ?? 0) + cost;
            diagnostics.after += Math.ceil(cost*growthScale);
          }
        }
      }
      // A format reminder governs the final reply only. Keep the tool choice
      // with the host, and never advance an interrupted or repeated step.
      if (((allowNotice && config.workReminders) || config.verificationAfterTools) && contextWindow && !signal.aborted && !busy.has(session) &&
          (beforeCommit || session.seq === logRevision) && diagnostics.after + 128 < contextWindow &&
          !decision.messages.some(m=>m.source?.kind==="live-compact-work") &&
          (pending || !decision.messages.length)) {
        const surface=beforeCommit ?? session.deriveMessages();
        const reserve=!pending&&config.verificationAfterTools&&verificationReserve(surface,config.verificationAfterTools);
        const hint=reserve?{...reserve,phase:"reserve"}:(config.workReminders ? workProgress(surface,pending) : undefined);
        if (hint && (reserve || allowNotice && (!cautious || hint.phase==="failed" || hint.phase==="arguments"))) {
          const note=createUserMessage({source:{kind:"live-compact-work",form:"notice",summary:"Live Compact 任务进度",
            questionId:hint.questionId,phase:hint.phase},content:[{type:"text",text:hint.text}]});
          const tokens=ctx.tokenMeter.estimateMessage(note);
          if (Number.isSafeInteger(tokens) && tokens>0 && tokens<=128 &&
              (diagnostics.recallTokens??0)+tokens<=512 && diagnostics.after+Math.ceil(tokens*growthScale)<contextWindow) {
            const messages=decision.messages.slice();
            messages.splice(pending?messages.indexOf(pending):messages.length,0,note);
            decision={...decision,messages};
            diagnostics.recallTokens=(diagnostics.recallTokens??0)+tokens;
            diagnostics.after+=Math.ceil(tokens*growthScale);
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
        embeddedRecallTokens: committed.reduce((sum, cut) => sum + cut.recallTokens, 0),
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
        ...(summary.impact?.netTokens != null ? [
          `近 7 天估算净${summary.impact.netTokens < 0 ? "增加" : "减少"} ${formatCount(Math.abs(summary.impact.netTokens))} tokens，新增摘录减少 ${formatCount(summary.impact.newTokens)}，另行回填 ${formatCount(summary.impact.extraRecallTokens)}。卡内证据已计入摘录。费用变化需对照评测。`,
        ] : []),
        ...(summary.impact?.reportedSpendUSD != null ? [`上游回报 ${summary.impact.reported} 条，共 $${summary.impact.reportedSpendUSD.toFixed(8)}。`] : []),
        ...(summary.impact?.estimatedSpendUSD != null ? [`按模型估算 ${summary.impact.priced} 条，共 $${summary.impact.estimatedSpendUSD.toFixed(8)}。`] : []),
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
