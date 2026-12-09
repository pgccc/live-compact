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
import { getProtocolAdapter } from "../protocols/index.js";
import { resolveConfig, type PartialConfigInput } from "./config.js";
import { buildCard, formatShadowBackup, selectNextCut } from "./plan.js";
import { generateRefId, ShadowStore } from "./shadow.js";
import { fingerprintObject, resolveEngineMode, sha256Hex } from "./tokens.js";
import type {
  CanonicalItem,
  CompactOutcome,
  CutRecord,
  LiveCompactConfig,
  ProtocolKind,
  RequestMeta,
} from "./types.js";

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
  /** Present if this slice is a replacement checkpoint. */
  replacement?: {
    cardText: string;
    refId: string;
    migratedCacheControl?: Record<string, unknown>;
  };
}

export class LiveCompactEngine {
  readonly config: LiveCompactConfig;
  readonly store: ShadowStore;

  constructor(options: PartialConfigInput = {}, env: NodeJS.ProcessEnv = process.env) {
    this.config = resolveConfig(options, env);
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
    ): CompactOutcome => {
      const compactMs = performance.now() - startedAt;
      if (this.config.enabled) {
        this.store.recordRequestStats({
          agent: meta.agent,
          modified: result.modified,
          newCuts: result.newCuts,
          replayedCuts: result.replayedCuts,
          savedTokens: newSavedTokens,
          rewriteTokens: result.rewriteTokens,
          compactMs,
        });
      }
      return { ...result, compactMs };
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
    const slices: WorkingSlice[] = view.items.map((item) => ({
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

    for (const cut of ledger.cuts) {
      let matchedStart = -1;
      for (let i = searchFrom; i <= slices.length - cut.spanLength; i += 1) {
        const prevAnchor = i === 0 ? "START" : slices[i - 1]!.item.fingerprint;
        if (prevAnchor !== cut.prevAnchorHash) continue;

        // Verify all slices in [i .. i + cut.spanLength - 1] are original items with exact spanHash
        let allOriginal = true;
        const fps: string[] = [];
        for (let k = i; k < i + cut.spanLength; k += 1) {
          if (slices[k]!.replacement) {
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
      if (cut.shadowFile && !this.store.hasBackup(sessionKey, cut.shadowFile)) {
        break;
      }

      const endIdx = matchedStart + cut.spanLength - 1;
      const origStart = slices[matchedStart]!.origStart;
      const origEnd = slices[endIdx]!.origEnd;
      const migratedCache = findCacheControlInSpan(view.items, origStart, origEnd);
      const ckptTokens = adapter.estimateCheckpointTokens(cut.cardText);

      const syntheticItem: CanonicalItem = {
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
    let firstNewCutIndex: number | undefined;
    let newCuts = 0;
    let newSavedTokens = 0;
    const inFlightBackups = new Set<string>();

    for (let attempt = 0; attempt < this.config.maxCutsPerTurn; attempt += 1) {
      const currentItems = slices.map((s) => s.item);
      const currentTotal =
        view.overheadTokens + currentItems.reduce((acc, it) => acc + it.tokens, 0);

      const candidate = selectNextCut(currentItems, {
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

      // Ensure candidate span contains only untouched original items (never re-cuts a checkpoint)
      let containsCheckpoint = false;
      for (let i = candidate.start; i <= candidate.end; i += 1) {
        if (slices[i]!.replacement || slices[i]!.item.isCheckpoint) {
          containsCheckpoint = true;
          break;
        }
      }
      if (containsCheckpoint) break;

      const spanItems = slices.slice(candidate.start, candidate.end + 1).map((s) => s.item);
      const refId = generateRefId("cut");
      const card = buildCard(spanItems, {
        refId,
        pointerOnly: candidate.pointerOnly,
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

      // Write and SHA-256 verify shadow backup BEFORE mutating context (fail-closed)
      const shadowBody = formatShadowBackup(spanItems, refId);
      const backup = this.store.writeBackup(
        sessionKey,
        refId,
        shadowBody,
        {
          protocol: meta.protocol,
          agent: meta.agent ?? "unknown",
          model: meta.model ?? "",
          origStart: slices[candidate.start]!.origStart,
          origEnd: slices[candidate.end]!.origEnd,
          originalTokens: candidate.tokens,
          cardTokens,
        },
        inFlightBackups,
      );

      if (!backup.ok) {
        // Fail-closed: backup failed -> leave original span intact
        break;
      }
      inFlightBackups.add(backup.fullPath);

      const origStart = slices[candidate.start]!.origStart;
      const origEnd = slices[candidate.end]!.origEnd;
      const prevAnchorHash =
        candidate.start === 0 ? "START" : slices[candidate.start - 1]!.item.fingerprint;
      const spanHash = computeSpanHash(currentItems, candidate.start, candidate.end);
      const migratedCache = findCacheControlInSpan(view.items, origStart, origEnd);
      const savedTokens = candidate.tokens - cardTokens;

      const record: CutRecord = {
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

      const syntheticItem: CanonicalItem = {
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
          migratedCacheControl: migratedCache,
        },
      });

      ledger.cuts.push(record);
      ledgerDirty = true;
      firstNewCutIndex ??= candidate.start;
      newCuts += 1;
      newSavedTokens += savedTokens;

      this.store.appendCutLog({
        sessionKey,
        protocol: meta.protocol,
        agent: meta.agent ?? "unknown",
        model: meta.model ?? "",
        refId,
        origRange: [origStart, origEnd],
        originalTokens: candidate.tokens,
        cardTokens,
        savedTokens,
        pointerOnly: Boolean(candidate.pointerOnly),
        longRead: Boolean(candidate.longRead),
      });
    }

    if (ledgerDirty) {
      this.store.saveLedger(ledger);
    }

    // ── Phase C: Wire Reconstruction ─────────────────────────────────────────
    const replacements = slices
      .filter((s) => s.replacement !== undefined)
      .map((s) => ({
        start: s.origStart,
        end: s.origEnd,
        cardText: s.replacement!.cardText,
        refId: s.replacement!.refId,
        migratedCacheControl: s.replacement!.migratedCacheControl,
      }));

    const totalAfter =
      view.overheadTokens + slices.reduce((acc, s) => acc + s.item.tokens, 0);
    const totalSavedThisRequest = Math.max(0, totalBefore - totalAfter);
    const modified = replacements.length > 0;
    const outputBody = modified ? adapter.applyCuts(body, view, replacements) : body;

    // Later cuts are strictly to the right, so the first new checkpoint keeps its index.
    const rewriteTokens = firstNewCutIndex === undefined
      ? 0
      : slices.slice(firstNewCutIndex + 1).reduce((sum, slice) => sum + slice.item.tokens, 0);
    return finish(
      {
        modified,
        body: outputBody,
        sessionKey,
        replayedCuts,
        newCuts,
        savedTokens: totalSavedThisRequest,
        rewriteTokens,
        totalTokensBefore: totalBefore,
        totalTokensAfter: totalAfter,
        skippedReason: modified
          ? undefined
          : totalBefore < this.config.minTokens
            ? "below-min-tokens"
            : totalBefore >= this.config.stopTokens
              ? "above-stop-line"
              : "no-eligible-span",
      },
      newSavedTokens,
    );
  }

  /**
   * Observe a completed response (or final SSE event) to track real cache hit rate & usage.
   */
  observeResponse(
    protocol: ProtocolKind,
    reply: unknown,
    meta: { sessionKey?: string; agent?: string; model?: string },
  ): void {
    const adapter = getProtocolAdapter(protocol);
    const usage = adapter.extractUsage(reply);
    if (!usage) return;
    this.store.recordUsage({
      sessionKey: meta.sessionKey || "unknown",
      protocol,
      agent: meta.agent,
      model: meta.model,
      ...usage,
    });
  }
}
