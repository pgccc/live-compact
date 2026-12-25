/**
 * Host-agnostic Live Compact Engine.
 *
 * Orchestrates:
 * 1. Protocol parsing -> CanonicalView
 * 2. Content-Addressed Prefix Ledger replay (exact byte-for-byte prefix stability across turns)
 * 3. New cut planning strictly right of the latest checkpoint floor (never invalidates cached prefix)
 * 4. Fail-closed shadow backup (SHA-256 verified) before committing any cut
 * 5. Wire reconstruction preserving model/stream/tools/tool_choice and migrating cache_control
 */

import { randomUUID } from "node:crypto";
import { autoRecall, recallAllowance } from "./auto-recall.js";
import { AdaptiveCosts, expectedInputSavings, recallReserve, payback, remainingRequests } from "./cost.js";
import { getProtocolAdapter } from "../protocols/index.js";
import { resolveConfig, type PartialConfigInput } from "./config.js";
import { postCutReads } from "./task-state.js";
import { planBatch, schedule } from "./continuity.js";
import { finishedToolRounds, buildCard, formatShadowBackup, isPinnedMessage, selectNextCut } from "./plan.js";
import { generateRefId, ShadowStore } from "./shadow.js";
import { fingerprintObject, modelLabel, resolveEngineMode, sha256Hex } from "./tokens.js";
import type {
  CanonicalItem,
  CompactOutcome,
  CutMode,
  DecisionDiagnostics,
  CutRecord,
  CutSpan,
  LiveCompactConfig,
  ProtocolKind,
  RequestMeta,
  UsageObservation,
} from "./types.js";

function statsModel(meta: RequestMeta, body: Record<string, unknown>): string | undefined {
  if (meta.model) return meta.model;
  if (typeof body.model === "string" && body.model) return body.model;
  // Native Gemini routes identify the model in the path. Never retain query parameters.
  if (meta.protocol === "gemini") {
    const path = meta.upstreamUrl?.split("?", 1)[0];
    return path?.match(/\/models\/([^/]+):(?:streamGenerateContent|generateContent)$/)?.[1];
  }
}

function computeSpanHash(items: CanonicalItem[], start: number, end: number): string {
  const fps: string[] = [];
  for (let i = start; i <= end; i += 1) fps.push(items[i]!.fingerprint);
  return sha256Hex(fps.join("|"));
}

function findCacheControlInSpan(
  items: CanonicalItem[],
  start: number,
  end: number,
): Record<string, unknown> | undefined {
  let last: Record<string, unknown> | undefined;
  for (let i = start; i <= end; i += 1) {
    if (items[i]!.cacheControl) last = items[i]!.cacheControl;
  }
  return last;
}

interface WorkingSlice {
  /** Current canonical item view (either original item or synthesized checkpoint). */
  item: CanonicalItem;
  /** Original wire index range [origStart..origEnd] represented by this slice. */
  origStart: number;
  origEnd: number;
  /** Present if this slice is a replacement checkpoint or slimmed tool payload. */
  replacement?: {
    cardText: string;
    refId: string;
    mode?: CutMode;
    migratedCacheControl?: Record<string, unknown>;
  };
}

export class LiveCompactEngine {
  readonly config: LiveCompactConfig;
  readonly store: ShadowStore;
  // Only remember the size and digest of each previously emitted prefix.
  private readonly costs = new AdaptiveCosts();
  private readonly adaptiveRecall: boolean;
  private readonly prefixes = new Map<string, { length: number; hash: string }>();

  constructor(options: PartialConfigInput = {}, env: NodeJS.ProcessEnv = process.env) {
    this.config = resolveConfig(options, env);
    this.adaptiveRecall = options.autoRecall === undefined && env.LIVE_COMPACT_AUTO_RECALL === undefined
      ? true : this.config.autoRecall;
    this.store = new ShadowStore(this.config.shadowDir, this.config.shadowMaxBytes);
  }

  /**
   * Transform an outgoing LLM request payload.
   * Never mutates `model`, `stream`, `tools`, or `tool_choice` (Magpie-compliant).
   */
  processRequest(body: Record<string, unknown>, meta: RequestMeta): CompactOutcome {
    const startedAt = performance.now();
    const finish = (
      result: Omit<CompactOutcome, "compactMs">,
      newSavedTokens = 0,
      originalTokens = 0,
    ): CompactOutcome => {
      const compactMs = performance.now() - startedAt;
      const decision = result.decision ?? { reason: result.skippedReason, total: result.totalTokensBefore };
      if (this.config.enabled) {
        this.store.recordRequestStats({
          agent: meta.agent,
          model: result.newCuts ? statsModel(meta, body) : undefined,
          modified: result.modified,
          newCuts: result.newCuts,
          replayedCuts: result.replayedCuts,
          savedTokens: newSavedTokens, originalTokens,
          // Reconcile against the actual pre/post estimates, including replays.
          replayTokens: result.totalTokensBefore - result.totalTokensAfter +
            (result.autoRecallTokens ?? 0) - newSavedTokens,
          rewriteTokens: result.rewriteTokens,
          compactMs, decision,
        });
      }
      return { ...result, compactMs, decision };
    };

    const adapter = getProtocolAdapter(meta.protocol);
    const view = adapter.parse(body);

    const sessionKey = meta.sessionHint?.trim()
      ? `${meta.protocol}:${meta.sessionHint.trim()}`
      : `${meta.protocol}:${view.sessionFingerprint}`;

    const rawItemsTokens = view.items.reduce((acc, it) => acc + it.tokens, 0);
    const totalBefore = view.overheadTokens + rawItemsTokens;

    const agents = this.config.agents;
    const agentFiltered = agents && agents.length > 0 &&
      !agents.includes(meta.agent?.trim().toLowerCase() ?? "");
    const skippedReason = !this.config.enabled
      ? "disabled"
      : agentFiltered
        ? "agent-filtered"
        : view.bypassReason ?? (view.items.length < 2 ? "too-short" : undefined);
    if (skippedReason) {
      return finish({
        modified: false,
        body,
        sessionKey,
        replayedCuts: 0,
        newCuts: 0,
        savedTokens: 0,
        rewriteTokens: 0,
        totalTokensBefore: totalBefore,
        totalTokensAfter: totalBefore,
        skippedReason,
      });
    }

    const ledger = this.store.readLedger(sessionKey, meta.protocol);
    let slices: WorkingSlice[] = view.items.map((item) => ({
      item,
      origStart: item.wireIndex,
      origEnd: item.wireIndex,
    }));

    // ── Phase A: Deterministic Prefix Ledger Replay ────────────────────────────
    // Replay previously committed cuts in exact order as long as their content anchor
    // matches. If the user rewound, forked, or ran host /compact, stop replaying cleanly.
    const survivingCuts: CutRecord[] = [];
    let replayedCuts = 0;
    let searchFrom = 0;
    let storageFailure: string | undefined;

    for (const cut of ledger.cuts) {
      let matchedStart = -1;
      for (let i = searchFrom; i <= slices.length - cut.spanLength; i += 1) {
        const prevAnchor = i === 0 ? "START" : slices[i - 1]!.item.fingerprint;
        if (prevAnchor !== cut.prevAnchorHash) continue;

        // Verify all slices in [i .. i + cut.spanLength - 1] are original items with exact spanHash
        let allOriginal = true;
        const fps: string[] = [];
        for (let k = i; k < i + cut.spanLength; k += 1) {
          if (slices[k]!.replacement || isPinnedMessage(slices[k]!.item)) {
            allOriginal = false;
            break;
          }
          fps.push(slices[k]!.item.fingerprint);
        }
        if (!allOriginal) continue;
        if (sha256Hex(fps.join("|")) === cut.spanHash) {
          matchedStart = i;
          break;
        }
      }

      if (matchedStart < 0) {
        // History diverged (rewind / fork / native compaction) -> drop stale trailing cuts
        break;
      }

      // Fail-closed: if the archived backup file is missing, stop replaying cuts that promise recall
      if (!this.store.hasBackup(sessionKey, cut.shadowFile, cut.shadowSha256, cut.shadowBytes)) {
        storageFailure = "backup-unavailable";
        break;
      }

      const endIdx = matchedStart + cut.spanLength - 1;
      const origStart = slices[matchedStart]!.origStart;
      const origEnd = slices[endIdx]!.origEnd;
      const migratedCache = findCacheControlInSpan(view.items, origStart, origEnd);
      const ckptTokens = adapter.estimateCheckpointTokens(cut.cardText);
      const isToolSlim = cut.mode === "tool-slim" && cut.spanLength === 1;
      const origItem = slices[matchedStart]!.item;

      const syntheticItem: CanonicalItem = isToolSlim
        ? {
            ...origItem,
            text: cut.cardText,
            reasoningText: "",
            tokens: ckptTokens,
            isSlimmed: true,
            cacheControl: migratedCache,
            fingerprint: fingerprintObject({ cutId: cut.cutId, cardText: cut.cardText }),
          }
        : {
            wireIndex: origStart,
            role: "checkpoint",
            isGenuineUserBoundary: false,
            isCheckpoint: true,
            toolCalls: [],
            toolResultIds: [],
            isError: false,
            text: cut.cardText,
            reasoningText: "",
            tokens: ckptTokens,
            cacheControl: migratedCache,
            fingerprint: fingerprintObject({ cutId: cut.cutId, cardText: cut.cardText }),
            balancedBefore: true,
            balancedAfter: true,
          };

      slices.splice(matchedStart, cut.spanLength, {
        item: syntheticItem,
        origStart,
        origEnd,
        replacement: {
          cardText: cut.cardText,
          refId: cut.refId,
          mode: cut.mode,
          migratedCacheControl: migratedCache,
        },
      });

      survivingCuts.push(cut);
      replayedCuts += 1;
      searchFrom = matchedStart + 1;
    }

    let ledgerDirty = survivingCuts.length !== ledger.cuts.length;
    ledger.cuts = survivingCuts;

    // ── Phase B: Plan & Commit New Cuts (strictly right of latest checkpoint) ──
    const engineMode = resolveEngineMode(this.config.engine, meta.upstreamUrl, meta.model);
    const taskText = view.items.findLast((item) => item.isGenuineUserBoundary)?.text;
    const prefixKey = sha256Hex(JSON.stringify([sessionKey, meta.model ?? body.model]));
    const dynamic = engineMode === "cloud" && meta.protocol === "responses" && this.config.adaptive &&
      this.config.cacheReadRatio === undefined && meta.prices !== undefined;
    const forecast = dynamic && meta.prices ? this.costs.forecast(prefixKey, meta.prices) : undefined;
    const adaptive: CompactOutcome["adaptive"] = !dynamic ? undefined : !forecast
      ? { status:"unpriced" } : { ...forecast, status:forecast.warming ? "warming" : "active" };
    const ratio = engineMode === "cloud" ? forecast?.effectiveRatio ?? this.config.cacheReadRatio : undefined;
    const automatic = meta.protocol === "responses" && (dynamic ? this.adaptiveRecall : this.config.autoRecall);
    const hasRecallTool = Array.isArray(body.tools) && body.tools.some(tool => {
      const names = [tool?.name, tool?.function?.name];
      if (Array.isArray(tool?.functionDeclarations)) {
        for (const fn of tool.functionDeclarations) names.push(fn?.name);
      }
      return names.some(name => typeof name === "string" && name.endsWith("live_compact_recall"));
    });
    let cacheDecision: CompactOutcome["cacheDecision"];
    let firstNewCutIndex: number | undefined;
    let newCuts = 0;
    let newSavedTokens = 0;
    const inFlightBackups = new Set<string>();

    const cfg = this.config;
    const rounds = cfg.continuity ? finishedToolRounds(view.items) : [];
    const originalRounds = rounds.length;
    const rereads = replayedCuts ? postCutReads(view.items, rounds, ledger.cuts, slices.filter(s => s.replacement)) : undefined;
    const previousCut = ledger.cuts.at(-1);
    const initialItems = slices.map(s => s.item);
    const initialTotal = view.overheadTokens + initialItems.reduce((sum, it) => sum + it.tokens, 0);
    const evaluation = cfg.continuity ? schedule(cfg, initialTotal, meta.contextWindow ?? meta.prices?.contextWindow,
      previousCut?.committedRounds === undefined ? Infinity : originalRounds - previousCut.committedRounds,
      previousCut?.highWater, initialItems, {
        modelWindow: cfg.adaptive,
        turnBoundary: Boolean(initialItems.at(-1)?.isGenuineUserBoundary),
      }) : undefined;
    const policy = evaluation?.policy;
    const decision: DecisionDiagnostics = evaluation?.diagnostics ?? { total: initialTotal };
    if (rereads) decision.readsAfterCut = rereads.size;
    // A confirmed window approaching exhaustion takes precedence over an
    // automatic price forecast. Never infer urgency from the fallback size.
    const knownWindow = cfg.contextWindow ?? meta.contextWindow ?? meta.prices?.contextWindow;
    const previous = this.prefixes.get(prefixKey);
    const prefixStable = previous && previous.length <= initialItems.length &&
      previous.hash === computeSpanHash(initialItems, 0, previous.length - 1);
    // Defer a warm rewrite on a direct user follow-up, but never block
    // predicted exhaustion, a changed branch or an imminent overflow.
    const followup = initialItems.at(-1)?.isGenuineUserBoundary && prefixStable &&
      this.costs.cachedPrefix(prefixKey) > 0 && forecast && knownWindow &&
      knownWindow - initialTotal > Math.max(knownWindow * .05, 2 * (decision.growth ?? 0), 2 * forecast.extraOutput);
    const rescue = dynamic && Number.isSafeInteger(knownWindow) && knownWindow! > 0 &&
      ((policy?.high && !followup) || decision.predictive);
    const waitingForPrice = !rescue && adaptive && adaptive.status !== "active";
    const batch = policy && !waitingForPrice
      ? planBatch(initialItems, cfg, policy, text => adapter.estimateCheckpointTokens(text),
          "cut", !hasRecallTool, undefined, evaluation?.diagnostics, rereads)
      : [];
    // Price the complete batch before committing the first card. Only its earliest
    // replacement invalidates a cached suffix. Each card has its own recall reserve.
    const withinBudget = (start: number, gains: number[], total: number) => {
      if (ratio === undefined || rescue) return true;
      const end = prefixStable ? previous.length : initialItems.length;
      const warmTokens = firstNewCutIndex === undefined
        ? initialItems.slice(start, end).reduce((sum, it) => sum + it.tokens, 0) : 0;
      const window = forecast ? remainingRequests(taskText, forecast.window,
        (knownWindow ?? Infinity) - total, decision.growth ?? 0) : cfg.cachePaybackRequests;
      const saved = gains.reduce((sum, gain) => sum + gain, 0);
      const reserve = automatic ? gains.reduce((sum, gain) => sum + recallReserve(
        recallAllowance(gain), forecast?.extraOutput ?? cfg.recallOutputTokens,
        forecast?.outputRatio ?? cfg.outputPriceRatio, ratio, window, hasRecallTool ? total - saved : 0,
      ), 0) : 0;
      decision.remainingSteps = window;
      const recurringEvidence = automatic ? gains.reduce((sum, gain) => sum + recallAllowance(gain), 0) : 0;
      const firstReserve = reserve - recurringEvidence * (window - 1) * ratio;
      decision.paybackSteps = payback(saved, warmTokens, ratio, firstReserve, recurringEvidence);
      const expectedSavings = expectedInputSavings(saved, warmTokens, ratio, window) - reserve;
      cacheDecision ??= { warmTokens, expectedSavings, recallReserve: reserve, deferred: expectedSavings <= 0 };
      return expectedSavings > 0;
    };
    const archive = (span: CutSpan, refId: string, cardTokens: number) => {
      const items = slices.slice(span.start, span.end + 1).map(s => s.item);
      const backup = this.store.writeBackup(sessionKey, refId, formatShadowBackup(items, refId), {
        protocol: meta.protocol, agent: meta.agent ?? "unknown", model: modelLabel(meta.model ?? ""),
        origStart: slices[span.start]!.origStart, origEnd: slices[span.end]!.origEnd,
        originalTokens: span.tokens, cardTokens,
      }, inFlightBackups);
      if (backup.ok) inFlightBackups.add(backup.fullPath);
      else storageFailure = backup.error?.includes("quota") ? "backup-quota" : "backup-write-failed";
      return backup;
    };
    // A partial batch can fall below the minimum gain. Verify the entire set first.
    const verified = new Map<string, ReturnType<typeof archive>>();
    if (batch.length && !withinBudget(batch[0]!.start, batch.map(c => c.saved), initialTotal)) batch.length = 0;
    for (const cut of batch) {
      const backup = archive(cut, cut.refId, cut.cardTokens);
      if (!backup.ok) {
        if (!this.store.discardBackups(inFlightBackups)) decision.cleanupPending = true;
        inFlightBackups.clear();
        batch.length = 0;
        break;
      }
      verified.set(cut.refId, backup);
    }
    const logs: Record<string, unknown>[] = [];
    // Splicing the working array must not change the last durable replay state.
    const replay = slices;
    if (batch.length || !cfg.continuity) slices = slices.slice();
    let removed = 0;
    for (let attempt = 0; attempt < (cfg.continuity ? batch.length : cfg.maxCutsPerTurn); attempt += 1) {
      if (waitingForPrice) break;
      const currentItems = slices.map((s) => s.item);
      const currentTotal =
        view.overheadTokens + currentItems.reduce((acc, it) => acc + it.tokens, 0);

      const next = batch[attempt];
      const candidate = next ? { ...next, start: next.start - removed, end: next.end - removed } : selectNextCut(currentItems, {
        engine: engineMode,
        totalTokens: currentTotal,
        minTokens: this.config.minTokens,
        chunkMin: this.config.chunkMin,
        chunkMax: this.config.chunkMax,
        pointerTokens: this.config.pointerTokens,
        keepRounds: this.config.keepRounds,
        stopTokens: this.config.stopTokens,
        urgentTokens: this.config.urgentTokens,
      });

      if (!candidate) break;

      // Ensure candidate span contains only untouched original items (never re-cuts a checkpoint/slimmed tool)
      let containsCheckpoint = false;
      for (let i = candidate.start; i <= candidate.end; i += 1) {
        if (slices[i]!.replacement || slices[i]!.item.isCheckpoint || slices[i]!.item.isSlimmed) {
          containsCheckpoint = true;
          break;
        }
      }
      if (containsCheckpoint) break;

      const spanItems = slices.slice(candidate.start, candidate.end + 1).map((s) => s.item);
      const refId = next?.refId ?? generateRefId("cut");
      const card = next ? { ok: true, text: next.text } : buildCard(spanItems, {
        refId,
        pointerOnly: candidate.pointerOnly,
        taskText,
        localRecallOnly: !hasRecallTool,
      });

      if (!card.ok || !card.text) {
        // Fail-closed (e.g. failed tool diagnostics did not fit in card budget)
        break;
      }

      const cardTokens = adapter.estimateCheckpointTokens(card.text);
      if (cardTokens >= candidate.tokens) {
        // Never commit a replacement that does not strictly shrink token count
        break;
      }

      if (!next && !withinBudget(candidate.start, [candidate.tokens - cardTokens], currentTotal)) break;
      const backup = next ? verified.get(refId) : archive(candidate, refId, cardTokens);
      if (!backup?.ok) break;

      const origStart = slices[candidate.start]!.origStart;
      const origEnd = slices[candidate.end]!.origEnd;
      const prevAnchorHash =
        candidate.start === 0 ? "START" : slices[candidate.start - 1]!.item.fingerprint;
      const spanHash = computeSpanHash(currentItems, candidate.start, candidate.end);
      const migratedCache = findCacheControlInSpan(view.items, origStart, origEnd);
      const savedTokens = candidate.tokens - cardTokens;

      removed += candidate.end - candidate.start;
      const cutMode: CutMode | undefined = next?.mode;
      const isToolSlim = cutMode === "tool-slim" && candidate.start === candidate.end;
      const origItem = slices[candidate.start]!.item;
      const record: CutRecord = {
        ...(policy ? { committedRounds: originalRounds, highWater: policy.high } : {}),
        ...(cutMode ? { mode: cutMode } : {}),
        cutId: randomUUID(),
        refId,
        createdAt: new Date().toISOString(),
        prevAnchorHash,
        spanHash,
        spanLength: candidate.end - candidate.start + 1,
        cardText: card.text,
        originalTokens: candidate.tokens,
        cardTokens,
        savedTokens,
        shadowFile: backup.fileName,
        shadowSha256: backup.sha256,
        shadowBytes: backup.bytes,
        pointerOnly: Boolean(candidate.pointerOnly),
      };

      const syntheticItem: CanonicalItem = isToolSlim
        ? {
            ...origItem,
            text: card.text,
            reasoningText: "",
            tokens: cardTokens,
            isSlimmed: true,
            cacheControl: migratedCache,
            fingerprint: fingerprintObject({ cutId: record.cutId, cardText: card.text }),
          }
        : {
            wireIndex: origStart,
            role: "checkpoint",
            isGenuineUserBoundary: false,
            isCheckpoint: true,
            toolCalls: [],
            toolResultIds: [],
            isError: false,
            text: card.text,
            reasoningText: "",
            tokens: cardTokens,
            cacheControl: migratedCache,
            fingerprint: fingerprintObject({ cutId: record.cutId, cardText: card.text }),
            balancedBefore: true,
            balancedAfter: true,
          };

      slices.splice(candidate.start, record.spanLength, {
        item: syntheticItem,
        origStart,
        origEnd,
        replacement: {
          cardText: card.text,
          refId,
          mode: cutMode,
          migratedCacheControl: migratedCache,
        },
      });

      ledger.cuts.push(record);
      ledgerDirty = true;
      firstNewCutIndex ??= candidate.start;
      newCuts += 1;
      newSavedTokens += savedTokens;

      logs.push({
        sessionKey,
        protocol: meta.protocol,
        agent: meta.agent ?? "unknown",
        model: modelLabel(meta.model ?? ""),
        refId,
        mode: cutMode ?? "span",
        origRange: [origStart, origEnd],
        originalTokens: candidate.tokens,
        cardTokens,
        savedTokens,
        pointerOnly: Boolean(candidate.pointerOnly),
        longRead: Boolean(candidate.longRead),
      });
    }

    const incompleteBatch = cfg.continuity && newCuts !== batch.length;
    if (incompleteBatch || (ledgerDirty && !this.store.saveLedger(ledger))) {
      storageFailure = incompleteBatch ? "incomplete-batch" : "ledger-write-failed";
      if (!this.store.discardBackups(inFlightBackups)) decision.cleanupPending = true;
      slices = replay;
      ledger.cuts.length = replayedCuts;
      newCuts = newSavedTokens = 0;
      firstNewCutIndex = undefined;
    } else {
      for (const entry of logs) this.store.appendCutLog(entry);
    }

    // ── Phase C: Wire Reconstruction ─────────────────────────────────────────
    const replacements = slices
      .filter((s) => s.replacement !== undefined)
      .map((s) => ({
        start: s.origStart,
        end: s.origEnd,
        cardText: s.replacement!.cardText,
        refId: s.replacement!.refId,
        mode: s.replacement!.mode,
        migratedCacheControl: s.replacement!.migratedCacheControl,
      }));

    const insertions = automatic ? autoRecall(view.items, replacements.map((rep, i) => ({
      ...rep, saved: ledger.cuts[i]!.savedTokens,
    })), dynamic) : [];
    const autoRecallTokens = insertions.reduce((sum, ins) => sum + ins.tokens, 0);
    // Responses replacements with empty ranges insert before the user message.
    // The original question, prior checkpoints and tool pairings stay intact.
    for (const ins of insertions) {
      replacements.push({start: ins.before, end: ins.before - 1, cardText: ins.text,
        refId: "", mode: undefined, migratedCacheControl: undefined});
    }
    const totalAfter =
      autoRecallTokens + view.overheadTokens + slices.reduce((acc, s) => acc + s.item.tokens, 0);
    const totalSavedThisRequest = Math.max(0, totalBefore - totalAfter);
    decision.after = totalAfter;
    decision.recallTokens = autoRecallTokens;
    decision.reason = newCuts ? "compacted" : storageFailure ??
      (waitingForPrice ? "adaptive-" + adaptive.status
        : cacheDecision?.deferred ? "cache-cost" : decision.reason ??
          (initialTotal < cfg.minTokens ? "below-min-tokens"
            : initialTotal >= cfg.stopTokens ? "above-stop-line" : "no-eligible-span"));
    const modified = replacements.length > 0;
    const outputBody = modified ? adapter.applyCuts(body, view, replacements) : body;

    if (ratio !== undefined) {
      this.prefixes.delete(prefixKey);
      if (this.prefixes.size >= 256) this.prefixes.delete(this.prefixes.keys().next().value!);
      const emitted = slices.map((s) => s.item);
      this.prefixes.set(prefixKey, { length: emitted.length, hash: computeSpanHash(emitted, 0, emitted.length - 1) });
    }

    // Later cuts are strictly to the right, so the first new checkpoint keeps its index.
    const rewriteTokens = firstNewCutIndex === undefined
      ? 0
      : slices.slice(firstNewCutIndex + 1).reduce((sum, slice) => sum + slice.item.tokens, 0)
        + insertions.reduce((sum, ins) => sum + (ins.before > slices[firstNewCutIndex]!.origEnd ? ins.tokens : 0), 0);
    return finish(
      {
        modified,
        body: outputBody,
        sessionKey,
        replayedCuts,
        newCuts,
        savedTokens: totalSavedThisRequest,
        cacheDecision,
        adaptive,
        autoRecallTokens,
        rewriteTokens,
        totalTokensBefore: totalBefore,
        totalTokensAfter: totalAfter,
        decision,
        skippedReason: modified ? undefined : decision.reason,
      },
      newSavedTokens,
      ledger.cuts.slice(replayedCuts).reduce((sum, cut) => sum + cut.originalTokens, 0),
    );
  }

  recordUsage(observation: UsageObservation, newCut = false): void {
    if (this.config.enabled && observation.protocol === "responses" && observation.sessionKey) {
      const key = sha256Hex(JSON.stringify([observation.sessionKey, observation.model]));
      this.costs.observe(key, observation, newCut);
    }
    this.store.recordUsage(observation);
  }

  /**
   * Observe a completed response (or final SSE event) to track real cache hit rate & usage.
   */
  observeResponse(
    protocol: ProtocolKind,
    reply: unknown,
    meta: { sessionKey?: string; agent?: string; model?: string; estimatedUSD?: number; reportedUSD?: number },
    newCut = false,
  ): void {
    const adapter = getProtocolAdapter(protocol);
    const usage = adapter.extractUsage(reply);
    if (!usage) return;
    this.recordUsage({
      sessionKey: meta.sessionKey || "unknown",
      protocol,
      agent: meta.agent,
      model: meta.model,
      ...usage,
      ...(meta.reportedUSD !== undefined && { reportedUSD: meta.reportedUSD }),
      ...(meta.estimatedUSD !== undefined && { estimatedUSD: meta.estimatedUSD }),
    }, newCut);
  }
}
