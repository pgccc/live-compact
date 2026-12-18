/** DSH owns replay through durable surface replacements. Only plan fresh cuts here. */
import { patchContext } from "../core/patch-context.js";
import { join } from "node:path";
import { resolveConfig, type PartialConfigInput } from "../core/config.js";
import { AdaptiveCosts, expectedInputSavings } from "../core/cost.js";
import { formatShadowBackup, type ShadowToolRange } from "../core/plan.js";
import { planBatch, schedule } from "../core/continuity.js";
import { QUESTION_BUDGET, RECALL_BUDGET, recallAllowance, taskEvidence, exactLookup, type ExactEvidence } from "../core/auto-recall.js";
import { sanitizeSessionId, ShadowStore } from "../core/shadow.js";
import { resolveEngineMode, sha256Hex } from "../core/tokens.js";
import type { CanonicalItem, CanonicalToolCall, DecisionDiagnostics, ModelPrices, UsageObservation } from "../core/types.js";

interface Message {
  id: string;
  role: "user" | "system" | "developer" | "assistant" | "tool";
  source: { kind: string; refId?: string; questionId?: string };
  content: readonly { type: string; text?: string; id?: string; name?: string; arguments?: string }[];
  toolCallId?: string;
  isError?: boolean;
}

/** Search the current surface only. A reused turn has no notice of its own,
 * so follow direct question/answer pairs back to the original delivery.
 * A tool step, checkpoint or incomplete exchange ends the chain. */
function answeredNotice(messages: readonly Message[], refId: string, text: string, exact?: ExactEvidence, alternate?: string) {
  for (let end = messages.length; end >= 3;) {
    const reply = messages[end - 1]!, question = messages[end - 2]!, prior = messages[end - 3]!;
    if (reply.role !== "assistant" || reply.source.kind !== "model" || reply.isError ||
        reply.content.some(b => b.type !== "text" && b.type !== "reasoning") ||
        question.role !== "user" || question.source.kind !== "user" || !question.id ||
        question.content.some(b => b.type !== "text")) return false;
    const notice = prior.source.kind === "live-compact-recall";
    if (notice && (prior.role !== "user" || prior.source.questionId !== question.id)) return false;
    const same = notice && prior.source.refId === refId && prior.content.length === 1 &&
      prior.content[0]?.type === "text" && (prior.content[0].text === text ||
        (alternate !== undefined && prior.content[0].text === alternate));
    // Without a unique answer, keep the existing adjacent-only behavior.
    if (!exact || same || question.content.some(b => b.text?.includes(exact.key))) {
      const answer = reply.content.filter(b => b.type === "text").map(b => b.text).join("").trim();
      if (!exact) return same && !!answer && !/UNKNOWN?/i.test(answer);
      // A later refusal or mismatch on the same key supersedes older successes,
      // even if the failing turn itself reused a notice.
      if (answer !== exact.value.trim()) return false;
      if (same) return true;
      if (notice) return false;
    }
    end -= notice ? 3 : 2;
  }
  return false;
}

interface Route { provider: string; model: string }
// Pointer cards end after the ID. Ordinary cards append the covered range.
const cardRef = /^引用编号: (dsh_[a-z0-9]+_[0-9a-f]{8})(?=（覆盖原消息区间 |$)/m;
interface NodePrice { seq: number; tokens: number; heuristicTokens: number }
interface MeterSnapshot {
  totalTokens: number;
  surfaceTokens: number;
  surfaceDeltaTokens: number;
  baseline?: { kind: string; tokens: number; usage?: { outputTokens: number } };
}

/** DSH already prices the previous request, cached input and reply in totalTokens.
 * Use its route-matched usage anchor only for *new* unpriced growth. The
 * surface anchor includes the reply, so this is a conservative estimate of
 * input drift. Cap the effect of fixed overhead (e.g. tool schemas) on small
 * anchors. No state survives a header change or crosses sessions. */
export function dshInputPressure(meter: MeterSnapshot, pendingTokens: number, sameRoute: boolean) {
  const { baseline, surfaceTokens, surfaceDeltaTokens, totalTokens } = meter;
  let growthScale = 1;
  const anchor = surfaceTokens - surfaceDeltaTokens;
  if (sameRoute && baseline?.kind === "usage" && baseline.usage &&
      Number.isSafeInteger(anchor) && anchor > 0 && Number.isSafeInteger(baseline.tokens) &&
      Number.isSafeInteger(baseline.usage.outputTokens) && baseline.usage.outputTokens >= 0) {
    const input = baseline.tokens - baseline.usage.outputTokens;
    growthScale = Math.min(1.5, Math.max(1, input / anchor));
  }
  const growth = (Math.max(0, surfaceDeltaTokens) + pendingTokens);
  const margin = growthScale > 1 ? Math.ceil(growth * growthScale) - growth : 0;
  return { totalTokens: totalTokens + pendingTokens + margin, margin, growthScale };
}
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

// DSH can add a durable notice immediately before a genuine new user message.
// Other hosts have different replay guarantees and keep their own defaults.
export const DSH_AUTO_RECALL = true;

export class DshCompact {
  readonly config;
  readonly store;
  private readonly costs = new AdaptiveCosts();

  constructor(options: PartialConfigInput) {
    this.config = resolveConfig({ ...options, autoRecall: options.autoRecall ?? DSH_AUTO_RECALL }, {});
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

  prepareBatch(sessionId: string, route: Route, messages: readonly Message[], nodes: readonly NodePrice[],
               totalTokens: number, estimateCard: (text: string) => number,
               state: { contextWindow?: number; elapsed?: number; highWater?: boolean; pendingTask?: string;
                 diagnostics?: DecisionDiagnostics; growthScale?: number;
                 // null denotes a host with a confirmed route but no catalog price.
                 prices?: ModelPrices | null }) {
    const cfg = this.config;
    const modelWindow = cfg.adaptive && (state.prices !== undefined || cfg.contextWindow !== undefined);
    const items = dshItems(messages, nodes);
    const { policy, diagnostics } = schedule(cfg, totalTokens, state.contextWindow ?? state.prices?.contextWindow, state.elapsed,
      state.highWater, state.pendingTask ? [] : items, { growthScale: state.growthScale, recoverOverflow: true, modelWindow });
    const report: DecisionDiagnostics = state.diagnostics ?? {};
    if (!policy) {
      Object.assign(report, diagnostics);
      return [];
    }
    const cuts = planBatch(items, cfg, policy, estimateCard, "dsh", false, state.pendingTask, diagnostics);
    Object.assign(report, diagnostics);
    if (!cuts.length) return [];
    // Enrich a fresh checkpoint in place. Use the host's estimate for the final
    // card and charge the extra tokens before pricing or writing any backups.
    const search = state.pendingTask && taskEvidence(state.pendingTask,
      items.findLast(it => it.isGenuineUserBoundary)?.text);
    const recallCosts = new Map<string, number>();
    let saved = cuts.reduce((sum, cut) => sum + cut.saved, 0);
    let extra = 0;
    if (search) for (const cut of cuts) {
      const tools = items.slice(cut.start, cut.end + 1).filter(it => it.role === "tool");
      const note = search(tools, cut.text, cut.saved, QUESTION_BUDGET - extra);
      if (!note) continue;
      const text = cut.text + "\n\n" + note.text;
      const cost = estimateCard(text) - cut.cardTokens;
      if (!Number.isSafeInteger(cost) || cost <= 0 || cost > recallAllowance(cut.saved) ||
          cost + extra > QUESTION_BUDGET || saved - cost < policy.minimum || cut.saved - cost < cfg.chunkMin) continue;
      recallCosts.set(cut.refId, cost);
      saved -= cost;
      extra += cost;
      cut.text = text;
      cut.cardTokens += cost;
      cut.saved -= cost;
    }
    report.plannedSavings = saved;
    const cloud = resolveEngineMode(cfg.engine, undefined, route.model) === "cloud";
    const key = JSON.stringify([sessionId, route.provider, route.model]);
    const autoPrice = cfg.adaptive && cfg.cacheReadRatio === undefined ? state.prices : undefined;
    const ratio = cfg.cacheReadRatio ?? (autoPrice ? autoPrice.cached / autoPrice.input : undefined);
    if (ratio !== undefined && cloud) report.cacheRatio = ratio;
    // A follow-up question can arrive just above 75% long after the last
    // large tool output. Protect measured cache reuse on repeat batches
    // until actual or projected pressure requires immediate relief.
    const protectFollowup = cfg.adaptive && state.highWater && state.pendingTask &&
      !policy.emergency && this.costs.cachedPrefix(key) > 0;
    const urgent = diagnostics.predictive || (policy.high && !protectFollowup);
    // Catalog estimates must never prevent recovery at high or projected pressure.
    // Manual price policies retain their own payback and warming behavior.
    if (cloud && totalTokens < diagnostics.window && (!urgent || cfg.cacheReadRatio !== undefined)) {
      const start = cuts[0]!.start;
      const prefix = items.slice(0, start).reduce((sum, it) => sum + it.tokens, 0);
      const suffix = items.slice(start).reduce((sum, it) => sum + it.tokens, 0);
      const cached = this.costs.cachedPrefix(key);
      const warm = Math.max(0, Math.min(suffix, cached - prefix));
      if (ratio === undefined) {
        if (cfg.adaptive && cached > 0) {
          report.warmTokens = warm;
          if (warm > 2 * saved) {
            report.reason = "cache-prefix";
            return [];
          }
        }
      } else {
        const forecast = cfg.adaptive ? this.costs.forecast(key,
          autoPrice ?? { input: 1, cached: ratio, output: cfg.outputPriceRatio }) : undefined;
        // A missing meter cannot justify invalidating a potentially warm suffix.
        const atRisk = autoPrice && cached > 0 ? warm : suffix;
        report.warmTokens = atRisk;
        if (forecast?.warming || expectedInputSavings(saved, atRisk, forecast?.effectiveRatio ?? ratio,
          forecast?.window ?? cfg.cachePaybackRequests) <= 0) {
          report.reason = forecast?.warming ? "adaptive-warming" : "cache-cost";
          return [];
        }
      }
    }
    // DSH replays its own checkpoints, so it has no proxy ledger for quota rotation.
    const protectedFiles = new Set<string>();
    for (const item of items) {
      if (!item.isCheckpoint) continue;
      const ref = item.text.match(cardRef)?.[1];
      if (ref) protectedFiles.add(join(this.store.shadowRoot, sanitizeSessionId(sessionId), ref + ".txt"));
    }
    // Verify all backups before exposing even the first replacement to DSH.
    const created = new Set<string>();
    const prepared = cuts.map(({ start, end, refId, text, saved, tokens }) => {
      const span = items.slice(start, end + 1);
      const dshTools: ShadowToolRange[] = [];
      const body = formatShadowBackup(span, refId, dshTools);
      const recallTokens = recallCosts.get(refId) ?? 0;
      const allowance = recallAllowance(saved + recallTokens) - recallTokens;
      const cardHash = sha256Hex(JSON.stringify([text, dshTools, saved, allowance]));
      const backup = this.store.writeBackup(sessionId, refId, body,
        { agent: "dsh", dshTools, saved, allowance, cardHash }, protectedFiles);
      if (!backup.ok) {
        this.store.discardBackups(created);
        report.reason = "backup-failed";
        throw new Error("DSH backup verification failed");
      }
      created.add(backup.fullPath);
      protectedFiles.add(backup.fullPath);
      const selected = nodes.slice(start, end + 1);
      return {
        refId, text, saved, originalTokens: tokens, recallTokens, highWater: policy.high, shadowedSeqs: selected.map(n => n.seq),
        shadowedTokenCount: selected.reduce((sum, n) => sum + n.heuristicTokens, 0),
      };
    });
    report.recallTokens = extra;
    return prepared;
  }

  /** DSH persists every model-visible message. Count visible notices to
   * bound replay even across restarts. */
  taskRecall(sessionId: string, messages: readonly Message[], task: string,
             estimate: (text: string, refId: string) => number, questionId?: string,
             noticeLimit = QUESTION_BUDGET): {
               text: string; refId: string; tokens: number; relevance?: number; exact?: ExactEvidence;
             } | undefined {
    if (!sessionId || !this.config.autoRecall || !task) return;
    const previous = messages.findLast(m => m.role === "user" && m.source.kind === "user");
    const search = taskEvidence(task, previous?.content.filter(b => b.type === "text").map(b => b.text).join("\n"));
    function* userText() {
      for (const m of messages) {
        if (m.role !== "user" || m.source.kind !== "user") continue;
        for (const block of m.content) if (block.type === "text" && block.text) yield block.text;
      }
    }
    const context = questionId && patchContext(task, userText());
    if (!search && !context) return;
    // The same archive can answer several genuine questions. A retry of the
    // same pending message must never append a second durable notice.
    const spent = new Map<string, number>();
    const notices = new Map<string, string[]>();
    let remaining = RECALL_BUDGET;
    for (const message of messages) {
      if (questionId && message.id === questionId) return;
      if (message.source.kind !== "live-compact-recall") continue;
      if (questionId && message.source.questionId === questionId) return;
      const refId = message.source.refId;
      if (!refId) return;
      const text = message.content.map(b => b.text ?? "").join("\n");
      const cost = estimate(text, refId);
      if (!Number.isSafeInteger(cost) || cost <= 0) return;
      const prior = notices.get(refId) ?? [];
      prior.push(text);
      notices.set(refId, prior);
      spent.set(refId, (spent.get(refId) ?? 0) + cost);
      remaining -= cost;
      if (remaining <= 0) return;
    }
    const { cards, exact } = this.verifiedSources(sessionId, messages, exactLookup(task));
    // Every verified card contributes once. A loan to a busy card also
    // reduces what its donors can use, including after replay or restart.
    const pooled = cards.reduce((sum, card) =>
      sum + card.allowance - (spent.get(card.refId) ?? 0), 0);
    const limit = Math.min(QUESTION_BUDGET, remaining, noticeLimit, pooled);
    if (!Number.isSafeInteger(limit) || limit <= 0) return;
    function redundant(text: string, refId: string, expected?: ExactEvidence, alternate?: string) {
      return !!questionId && (alternate !== undefined || notices.get(refId)?.includes(text)) &&
        answeredNotice(messages, refId, text, expected, alternate);
    }
    let best: { text: string; refId: string; tokens: number; relevance: number } | undefined;
    for (const {refId, text, tools, saved, allowance} of cards) {
      if (!questionId && spent.has(refId)) continue;
      const used = spent.get(refId) ?? 0;
      const budget = Math.max(0, Math.min(limit, allowance - used));
      // Charge the reminder to a verified card, but attribute its contents
      // to the original user message. It is never an exact tool answer.
      if (context && budget > 0) {
        if (redundant(context, refId)) return;
        const tokens = estimate(context, refId);
        if (Number.isSafeInteger(tokens) && tokens > 0 && tokens <= budget) return { text: context, refId, tokens };
      }
      if (!search) continue;
      // A loan consumes the same pool as function evidence. Charge the
      // original card so the next step counts the whole loan after replay.
      const shared = Math.min(limit, Math.floor(saved / 4) - used);
      if (shared <= 0) continue;
      const measure = (excerpt: string) => {
        const tokens = estimate(excerpt, refId);
        return Number.isSafeInteger(tokens) && tokens > 0 && tokens <= shared ? tokens : 0;
      };
      const verified = questionId && exact?.refId === refId ? shared : undefined;
      const note = search(tools, text, saved, budget, refId, measure, spent.has(refId), exact,
        { implementation: shared, verified, prior: notices.get(refId) ?? [] });
      if (!note) continue;
      const tokens = measure(note.text);
      if (tokens) {
        if (note.relevance === undefined) {
          if (tokens > budget && (!verified || !note.exact || note.exact !== exact)) continue;
          const { alternate, ...notice } = note;
          if (redundant(note.text, refId, note.exact, alternate)) return;
          return { ...notice, refId, tokens };
        }
        if (!best || note.relevance > best.relevance) {
          best = { text: note.text, refId, tokens, relevance: note.relevance };
        }
      }
    }
    return best && !redundant(best.text, best.refId) ? best : undefined;
  }

  /** Explicit local lookup is independent of automatic insertion and model output. */
  localAnswer(sessionId: string, messages: readonly Message[], task: string) {
    const lookup = sessionId && exactLookup(task);
    if (!lookup) return;
    return this.verifiedSources(sessionId, messages, lookup).exact;
  }

  /** Recheck the original question on demand. Never show a stored model answer
   * or a value extracted from the text of the model-visible notice. */
  recheck(sessionId: string, messages: readonly Message[], request: {
    questionId: string; refId: string; index: number; line: number; digest: string;
  }) {
    if (!sessionId || !this.config.autoRecall) return;
    const pos = messages.findIndex(m => m.id === request.questionId && m.role === "user" && m.source.kind === "user");
    if (pos < 1) return;
    const notice = messages[pos - 1]!;
    if (notice.source.kind !== "live-compact-recall" || notice.source.questionId !== request.questionId ||
        notice.source.refId !== request.refId) return;
    const task = messages[pos]!.content.filter(b => b.type === "text").map(b => b.text).join("\n");
    const exact = this.localAnswer(sessionId, messages.slice(0, pos), task);
    if (exact && exact.refId === request.refId && exact.index === request.index && exact.line === request.line &&
        sha256Hex(exact.value.trim()) === request.digest) return exact;
  }

  private verifiedSources(sessionId: string, messages: readonly Message[], lookup: ReturnType<typeof exactLookup>) {
    // Only visible, session-bound checkpoints. Older backups without trusted
    // tool offsets are still available through explicit manual recall.
    type Tools = NonNullable<ReturnType<typeof readTools>>;
    const cards: { refId: string; text: string; saved: number; allowance: number; tools: Tools }[] = [];
    let bytes = 1_000_000, examined = 0, incomplete = false;
    let exact: ExactEvidence | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.source.kind !== "compact-checkpoint" || message.role !== "user") continue;
      if (examined >= 8 || bytes <= 0) { incomplete = true; break; }
      examined++;
      const text = message.content.map(b => b.text ?? "").join("\n");
      const refId = text.match(cardRef)?.[1];
      const archive = refId && this.store.readVerifiedBackup(sessionId, refId, bytes);
      if (!refId || !archive || cards.some(c => c.refId === refId)) { incomplete = true; continue; }
      const { body, meta } = archive;
      bytes -= Buffer.byteLength(body);
      if (meta.agent !== "dsh" || typeof meta.allowance !== "number" || !Number.isSafeInteger(meta.allowance) ||
          typeof meta.saved !== "number" || !Number.isSafeInteger(meta.saved) || !Array.isArray(meta.dshTools) ||
          meta.cardHash !== sha256Hex(JSON.stringify([text, meta.dshTools, meta.saved, meta.allowance]))) {
        incomplete = true;
        continue;
      }
      const tools = readTools(body, meta.dshTools);
      if (!tools) { incomplete = true; continue; }
      // Exhausted and already-shown records can still contradict the candidate.
      if (lookup && !incomplete) {
        const candidate = lookup(tools, refId);
        if (candidate === "ambiguous" || (candidate && exact)) incomplete = true;
        else if (candidate) exact = candidate;
      }
      cards.push({refId, text, tools, saved: meta.saved, allowance: Math.min(meta.allowance, recallAllowance(meta.saved))});
    }
    if (exact && !incomplete) {
      // A same-name match in live output invalidates uniqueness even if the
      // backup has the highest retrieval score. Do not scan unbounded history.
      // The literal-only scan needs no parsing or extra copy. Cover a full
      // million-token route even when the visible tools are predominantly ASCII.
      let remainingChars = 8_000_000;
      for (const message of messages) {
        if (message.role !== "tool") continue;
        for (const block of message.content) {
          if (block.type !== "text" || !block.text) { incomplete = true; break; }
          remainingChars -= block.text.length;
          if (remainingChars < 0 || block.text.includes(exact.key)) { incomplete = true; break; }
        }
        if (incomplete) break;
      }
    }
    return { cards, exact: incomplete ? undefined : exact };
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

function readTools(body: string, ranges: ShadowToolRange[]) {
  const tools: Pick<CanonicalItem, "wireIndex" | "text" | "command">[] = [];
  let next = 0;
  for (const range of ranges) {
    if (!range) return;
    const { start, end, seq, commandStart } = range;
    if (![start, end, seq].every(Number.isSafeInteger) || start < next || end <= start || end > body.length) return;
    if (commandStart !== undefined && (!Number.isSafeInteger(commandStart) || commandStart < next || commandStart >= start)) return;
    tools.push({ wireIndex: seq, text: body.slice(start, end),
      command: commandStart === undefined ? undefined : body.slice(commandStart, start - 1) });
    next = end;
  }
  return tools;
}
