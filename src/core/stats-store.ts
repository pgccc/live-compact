import { existsSync } from "node:fs";
import { join } from "node:path";
import { modelLabel } from "./tokens.js";
import { addModelCounts, readHistory, readModelCounts, recordStep, validModelName } from "./history.js";
import { compressionTotals } from "./statistics.js";
import { atomicWritePrivateFile, isRecord, readJsonRecord, withDirectoryLock, LockBusy } from "./private-files.js";
import { addImpact, readImpact } from "./impact.js";
import { countReason, readDiagnostics } from "./diagnostics.js";
import type { DecisionDiagnostics, GlobalStats, UsageObservation } from "./types.js";

function statNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Persist only numeric scheduling signals and reason codes from host integrations. */
function normalizeDecision(value: unknown): DecisionDiagnostics | undefined {
  if (!isRecord(value)) return;
  const result: DecisionDiagnostics = {};
  if (typeof value.reason === "string" && /^[a-z0-9-]{1,64}$/.test(value.reason)) result.reason = value.reason;
  if (value.strategy === "auto" || value.strategy === "conservative" || value.strategy === "balanced" ||
      value.strategy === "economy") result.strategy = value.strategy;
  if (typeof value.predictive === "boolean") result.predictive = value.predictive;
  if (typeof value.recoveredPrefix === "boolean") result.recoveredPrefix = value.recoveredPrefix;
  if (value.cautiousDeferred === true) result.cautiousDeferred = true;
  if (value.sustainedSteps === null) result.sustainedSteps = null;
  if (value.fullMissPayback === null) result.fullMissPayback = null;
  if (value.paybackSteps === null) result.paybackSteps = null;
  if (typeof value.hotPrefix === "boolean") result.hotPrefix = value.hotPrefix;
  if (value.repeatDeferred === true) result.repeatDeferred = true;
  if(value.encoding==="focus"||value.encoding==="code"||value.encoding==="mixed"||value.encoding==="log"||value.encoding==="compiler"||value.encoding==="source"||value.encoding==="runs")
    result.encoding=value.encoding;
  if (value.freshLog === true) result.freshLog = true;
  if (value.hotDeferred === true) result.hotDeferred = true;
  if (value.capacityOverride === true) result.capacityOverride = true;
  if (value.cleanupPending === true) result.cleanupPending = true;
  for (const key of ["activeEdits", "fileConstraints", "unresolvedChecks", "resolvedChecks", "readsAfterCut", "total", "window", "growth", "projected", "cooldownRemaining", "keep", "target",
    "protectedTokens", "eligibleTokens", "plannedSavings", "pendingTokens", "inputMargin", "paybackSteps", "fullMissPayback", "coldReserve", "coldRate", "sustainedSteps", "remainingSteps", "preservedTokens", "candidateStarts", "prefixRisk", "encodedRows", "forecastGrowth", "forecastReserve", "futureRatio", "expectedNetTokens", "warmTokens", "cacheRatio", "recallTokens", "after"] as const) {
    const v = value[key];
    if (typeof v === "number" && Number.isFinite(v)) result[key] = v;
  }
  return result;
}

// Legacy modifiedRequests includes replay. Only complete new counters can supply
// a denominator, and rates are always derived from those counters.
function requestActivity(value: unknown, event?: { newCuts: number; recallTokens?: number }): GlobalStats["activity"] {
  const raw = isRecord(value) ? value : {};
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  let requests = 0, compactedRequests = 0, recallRequests = 0, recallTokens = 0;
  if (count(raw.requests) && count(raw.compactedRequests) && count(raw.recallRequests) && count(raw.recallTokens)
      && raw.compactedRequests <= raw.requests && raw.recallRequests <= raw.requests
      && raw.recallTokens >= raw.recallRequests && (!!raw.recallTokens === !!raw.recallRequests)) {
    ({ requests, compactedRequests, recallRequests, recallTokens } = raw);
  }
  if (event) {
    requests++;
    if (event.newCuts > 0) compactedRequests++;
    if (count(event.recallTokens) && event.recallTokens > 0) {
      recallRequests++;
      recallTokens += event.recallTokens;
    }
  }
  return {
    requests, compactedRequests, recallRequests, recallTokens,
    triggerRate: requests ? compactedRequests / requests : null,
    recallRate: requests ? recallRequests / requests : null,
  };
}

function normalizeAgentStats(stats?: Record<string, unknown>): GlobalStats["byAgent"][string] {
  return {
    requests: statNumber(stats?.requests),
    cuts: statNumber(stats?.cuts),
    savedTokens: statNumber(stats?.savedTokens),
    inputTokens: statNumber(stats?.inputTokens),
    cacheReadTokens: statNumber(stats?.cacheReadTokens),
  };
}

function getAgentStats(stats: GlobalStats, agent: string) {
  if (Object.hasOwn(stats.byAgent, agent)) return stats.byAgent[agent]!;
  const bucket = normalizeAgentStats();
  stats.byAgent = { ...stats.byAgent, [agent]: bucket };
  return bucket;
}

export type RequestStats = {
  decision?: DecisionDiagnostics;
  agent?: string;
  model?: string;
  modified: boolean;
  newCuts: number;
  replayedCuts: number;
  savedTokens: number;
  originalTokens?: number;
  rewriteTokens?: number;
  compactMs?: number;
  replayTokens?: number;
  embeddedRecallTokens?: number;
};

type UsageStats = Pick<UsageObservation, "agent" | "reportedUSD" | "estimatedUSD" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">;

export class StatsStore {
  private readonly path: string;
  private readonly pending: Array<{ event: RequestStats | UsageStats; at: Date }> = [];
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private warned = false;

  constructor(private readonly root: string) {
    this.path = join(root, "stats.json");
  }

  get health() {
    return { pending: this.pending.length, dropped: this.failures };
  }

  // Graceful proxy shutdown must wait for already scheduled retries.
  async drain(): Promise<void> {
    while (this.retry) await new Promise(resolve => setTimeout(resolve, 10));
  }

  private drop(count: number) {
    this.failures += count;
    if (!this.warned) {
      this.warned = true;
      console.warn("[live-compact] Statistics write failed. Check storage permissions, space and stats lock.");
    }
  }

  private enqueue(event: RequestStats | UsageStats) {
    if (this.pending.length >= 4096) return this.drop(1);
    this.pending.push({ event, at: new Date() });
    if (!this.retry) this.flush();
  }

  // Avoid sleeping on the proxy thread. Retry the entire batch only before publication.
  private flush(attempt = 0) {
    this.retry = undefined;
    let started = false;
    try {
      withDirectoryLock(this.root, ".stats-lock", () => {
        started = true;
        const stats = this.readStats(false, new Date(), true);
        for (const {event, at} of this.pending) {
          if ("newCuts" in event) this.applyRequest(stats, event, at);
          else this.applyUsage(stats, event, at);
        }
        stats.updatedAt = new Date().toISOString();
        if (!atomicWritePrivateFile(this.path, JSON.stringify(stats))) throw Error("stats write failed");
        this.pending.length = 0;
        this.warned = false;
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!started && attempt < 60 && (error instanceof LockBusy ||
          code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM")) {
        this.retry = setTimeout(() => this.flush(attempt + 1), Math.min(25, 2 ** attempt) + Math.random() * 4);
      } else {
        this.drop(this.pending.length);
        this.pending.length = 0;
      }
    }
  }

  readStats(strict = false, now = new Date(), updating = false): GlobalStats {
    const stats = readJsonRecord(this.path, updating);
    if (strict && !stats && existsSync(this.path)) throw Error("Unreadable stats.json");
    const activity = requestActivity(stats?.activity);
    const agents = isRecord(stats?.byAgent) ? Object.entries(stats.byAgent) : [];
    return {
      impact: readImpact(stats?.impact, now),
      diagnostics: readDiagnostics(stats?.diagnostics, now),
      history: readHistory(stats?.history, now),
      byModel: readModelCounts(stats?.byModel),
      lastDecision: normalizeDecision(stats?.lastDecision),
      activity,
      totalBatches: Math.max(activity.compactedRequests, statNumber(stats?.totalBatches)),
      compression: compressionTotals(stats?.compression),
      totalRequests: statNumber(stats?.totalRequests),
      modifiedRequests: statNumber(stats?.modifiedRequests),
      totalNewCuts: statNumber(stats?.totalNewCuts),
      totalReplayedCuts: statNumber(stats?.totalReplayedCuts),
      totalSavedTokens: statNumber(stats?.totalSavedTokens),
      totalRewriteTokens: statNumber(stats?.totalRewriteTokens),
      totalCompactMs: statNumber(stats?.totalCompactMs),
      totalInputTokens: statNumber(stats?.totalInputTokens),
      totalCacheReadTokens: statNumber(stats?.totalCacheReadTokens),
      totalCacheWriteTokens: statNumber(stats?.totalCacheWriteTokens),
      byAgent: Object.fromEntries(agents.flatMap(([agent, bucket]) =>
        isRecord(bucket) ? [[agent, normalizeAgentStats(bucket)]] : [],
      )),
      updatedAt: typeof stats?.updatedAt === "string" ? stats.updatedAt : new Date().toISOString(),
    };
  }

  recordRequestStats(evt: RequestStats): void {
    this.enqueue({ ...evt, decision: normalizeDecision(evt.decision) });
  }

  recordUsage(obs: UsageObservation): void {
    const { agent, reportedUSD, estimatedUSD, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = obs;
    this.enqueue({ agent, reportedUSD, estimatedUSD, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
  }

  private applyRequest(stats: GlobalStats, evt: RequestStats, now: Date) {
    const label = evt.newCuts && typeof evt.model === "string" ? modelLabel(evt.model.trim()) : "";
    const model = validModelName(label) ? label : undefined;
    stats.history = recordStep(stats.history, now, evt.newCuts, evt.savedTokens, model);
    const agentKey = evt.agent || "unknown";
    // Only integrations reporting every decision supply an unbiased request
    // count. The AGY tool hook records successful replacements alone.
    if (evt.decision) {
      stats.lastDecision = evt.decision;
      if (!evt.newCuts) countReason(stats.diagnostics!, now, evt.decision.reason);
      stats.activity = requestActivity(stats.activity, { newCuts: evt.newCuts, recallTokens: stats.lastDecision?.recallTokens });
    }
    const embedded = evt.embeddedRecallTokens ?? 0;
    addImpact(stats.impact ??= {}, now, {
      steps: 1, newTokens: evt.newCuts ? evt.savedTokens : 0, replayTokens: evt.replayTokens ?? 0,
      embeddedRecallTokens: embedded, extraRecallTokens: Math.max(0, (evt.decision?.recallTokens ?? 0) - embedded),
    });
    stats.totalRequests += 1;
    if (evt.modified) stats.modifiedRequests += 1;
    if (evt.newCuts > 0) {
      stats.totalBatches++;
      if (model) addModelCounts(stats.byModel, model, { batches: 1, savedTokens: evt.savedTokens });
      const { originalTokens, savedTokens } = evt;
      if (originalTokens !== undefined && Number.isSafeInteger(originalTokens) && originalTokens > 0 &&
          Number.isSafeInteger(savedTokens) && savedTokens >= 0 && savedTokens <= originalTokens) {
        stats.compression.batches++;
        stats.compression.originalTokens += originalTokens;
        stats.compression.savedTokens += savedTokens;
      }
    }
    stats.totalNewCuts += evt.newCuts;
    stats.totalReplayedCuts += evt.replayedCuts;
    if (evt.newCuts > 0) stats.totalSavedTokens += evt.savedTokens;
    stats.totalRewriteTokens += evt.rewriteTokens ?? 0;
    stats.totalCompactMs += evt.compactMs ?? 0;

    const bucket = getAgentStats(stats, agentKey);
    bucket.requests += 1;
    bucket.cuts += evt.newCuts;
    if (evt.newCuts > 0) bucket.savedTokens += evt.savedTokens;
  }

  private applyUsage(stats: GlobalStats, obs: UsageStats, at: Date) {
    const agentKey = obs.agent || "unknown";
    const input = obs.inputTokens ?? 0;
    const cacheRead = obs.cacheReadTokens ?? 0;
    const cacheWrite = obs.cacheWriteTokens ?? 0;

    if ([input, cacheRead, obs.outputTokens ?? 0].every(n => Number.isSafeInteger(n) && n >= 0) && cacheRead <= input) {
      const reported = obs.reportedUSD !== undefined;
      const nanoUSD = Math.round((obs.reportedUSD ?? obs.estimatedUSD ?? NaN) * 1e9);
      const priced = Number.isSafeInteger(nanoUSD) && nanoUSD >= 0;
      addImpact(stats.impact ??= {}, at, {
        reported: reported && priced ? 1 : 0, reportedNanoUSD: reported && priced ? nanoUSD : 0,
        priced: !reported && priced ? 1 : 0, nanoUSD: !reported && priced ? nanoUSD : 0,
        observations: 1, inputTokens: input, cacheReadTokens: cacheRead,
        outputTokens: obs.outputTokens ?? 0 });
    }
    stats.totalInputTokens += input;
    stats.totalCacheReadTokens += cacheRead;
    stats.totalCacheWriteTokens += cacheWrite;

    const bucket = getAgentStats(stats, agentKey);
    bucket.inputTokens += input;
    bucket.cacheReadTokens += cacheRead;
  }
}
