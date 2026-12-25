/**
 * Canonical types shared across all protocol adapters, Magpie hooks,
 * standalone proxy, AGY hook adapter, and MCP recall server.
 */

export type ProtocolKind = "anthropic" | "responses" | "chat" | "gemini";

export type EngineMode = "cloud" | "local";

export type CanonicalRole = "system" | "user" | "assistant" | "tool" | "checkpoint";

export interface CanonicalToolCall {
  id: string;
  name: string;
  command: string;
}

export type CutMode = "span" | "tool-slim";

export interface CanonicalItem {
  foldedLog?: boolean;
  /** True if this tool result has already been slimmed in-place (Tier 1). */
  isSlimmed?: boolean;
  hasAttachment?: boolean;
  /** Original index in the client wire array. */
  wireIndex: number;
  role: CanonicalRole;
  /** True only for real user turns (false for host-injected notices/reminders). */
  isGenuineUserBoundary: boolean;
  /** True if this item is already a live-compact or native compaction checkpoint. */
  isCheckpoint: boolean;
  /** Tool calls emitted by an assistant item. */
  toolCalls: CanonicalToolCall[];
  /** Tool call IDs answered by a tool-result item (Anthropic can batch multiple in one user msg). */
  toolResultIds: string[];
  /** Tool metadata when this item represents a single/primary tool result. */
  toolName?: string;
  command?: string;
  isError: boolean;
  /** Visible text excluding thinking/reasoning blocks. */
  text: string;
  /** Thinking / reasoning text (backed up to shadow, never placed in cards). */
  reasoningText: string;
  /** Estimated token count of this wire item. */
  tokens: number;
  /** Anthropic cache_control value if present on this wire item. */
  cacheControl?: Record<string, unknown>;
  /** Stable SHA-256 fingerprint of this wire item for content-addressed replay. */
  fingerprint: string;
  /** Whether cutting immediately before/after this item keeps tool call/result pairs balanced. */
  balancedBefore: boolean;
  balancedAfter: boolean;
}

export interface CanonicalView {
  protocol: ProtocolKind;
  /** Stable fingerprint of system/instructions + tools + first user turn. */
  sessionFingerprint: string;
  /** Estimated tokens of system prompt + tool definitions (overhead outside items). */
  overheadTokens: number;
  /** Canonical linear sequence mapped 1:1 to wire items. */
  items: CanonicalItem[];
  /** Non-null when this request cannot be safely rewritten (e.g. stateful previous_response_id). */
  bypassReason?: string;
}

export interface CutSpan {
  start: number;
  end: number;
  tokens: number;
  gain: number;
  mode?: CutMode;
  pointerOnly?: boolean;
  longRead?: boolean;
}

export interface CutCard {
  ok: boolean;
  text: string;
  refId: string;
  needsBackup: boolean;
  failureDiagnosticsComplete: boolean;
  reason?: string;
}

export interface CutRecord {
  /** Count of completed rounds in the unmodified history when first committed. */
  committedRounds?: number;
  highWater?: boolean;
  /** "tool-slim" replaces only a single tool result payload in-place; "span" replaces a balanced message range. */
  mode?: CutMode;
  cutId: string;
  refId: string;
  createdAt: string;
  /** Fingerprint of the item immediately preceding start (or "START" if start === 0). */
  prevAnchorHash: string;
  /** SHA-256 of the ordered item fingerprints in [start..end]. */
  spanHash: string;
  /** Number of original wire items replaced. */
  spanLength: number;
  /** Exact deterministic replacement text (byte-for-byte replayed on future turns). */
  cardText: string;
  /** Original estimated tokens in replaced span. */
  originalTokens: number;
  /** Estimated tokens of replacement checkpoint item. */
  cardTokens: number;
  /** Saved tokens (originalTokens - cardTokens). */
  savedTokens: number;
  /** Relative filename inside the session shadow dir. */
  shadowFile: string;
  /** SHA-256 of backed-up raw shadow text. */
  shadowSha256: string;
  /** Bytes of backed-up raw shadow text. */
  shadowBytes: number;
  pointerOnly: boolean;
}

export interface SessionLedger {
  version: 1;
  sessionKey: string;
  protocol: ProtocolKind;
  createdAt: string;
  updatedAt: string;
  cuts: CutRecord[];
}

export type Strategy = "auto" | "conservative" | "balanced" | "economy";
export interface LiveCompactConfig {
  strategy: Strategy;
  modelPrices: import("./model-prices.js").PriceTable;
  continuity: boolean;
  /** Prefer Tier 1 in-place tool payload slimming so assistant reasoning and tool calls stay intact. */
  preserveThinking: boolean;
  /** Defer non-emergency compaction until a turn boundary (after the model finishes thinking and replying). */
  compactAtTurnBoundary: boolean;
  /** Allow pre-display structured row / layout encoding (¤/§/pythonFocus). Off by default to avoid decoding overhead. */
  structuredEncoding: boolean;
  predictive: boolean;
  contextWindow?: number;
  cooldownSteps: number;
  batchMinSavings: number;
  enabled: boolean;
  /** Case-insensitive agent allowlist. An empty list allows all agents. */
  agents?: string[];
  /** Minimum total estimated tokens before live-compact considers cutting. */
  minTokens: number;
  /** Minimum non-user tokens in a single cut span. */
  chunkMin: number;
  /** Maximum tokens in a normal cut span. */
  chunkMax: number;
  /** Single successful tool result threshold to replace with pointer-only card. */
  pointerTokens: number;
  /** Number of latest completed tool rounds kept verbatim. */
  keepRounds: number;
  /** Upper context ceiling where small cuts stop and yield to host full compaction. */
  stopTokens: number;
  /** Cloud urgent threshold (below this, ordinary cuts wait for a batch). */
  urgentTokens: number;
  /** Maximum new cuts committed in a single request cycle. */
  maxCutsPerTurn: number;
  /** Discover prices for cloud Responses in the standalone proxy. */
  adaptive: boolean;
  /** Explicit price ratio selects the manual policy. */
  cacheReadRatio?: number;
  /** Requests including this one over which a new cloud cut should pay back. */
  cachePaybackRequests: number;
  /** Retrieve omitted evidence on later Responses or DSH turns. */
  autoRecall: boolean;
  /** Output (including reasoning) price relative to ordinary input. */
  outputPriceRatio: number;
  /** Forecast extra output per cut, including reasoning. */
  recallOutputTokens: number;
  /** Engine mode: auto detects cloud vs local from upstream URL. */
  engine: "auto" | EngineMode;
  /** Root directory for shadow backups, ledgers, and stats. */
  shadowDir: string;
  /** Maximum shadow storage budget in bytes (default 256 MiB). */
  shadowMaxBytes: number;
  /** Minimum token threshold for AGY ingress PostToolUse compression. */
  agyIngressMinTokens: number;
}

export interface ModelPrices {
  contextWindow?: number;
  input: number;
  cached: number;
  output: number;
}

export interface RequestMeta {
  contextWindow?: number;
  /** Omitted for manual policy, null if the gateway has no usable price. */
  prices?: ModelPrices | null;
  protocol: ProtocolKind;
  sessionHint?: string;
  agent?: string;
  model?: string;
  upstreamUrl?: string;
  cwd?: string;
}

/** Only numeric scheduling signals and stable reason codes, never session or prompt text. */
export type DecisionDiagnostics = Partial<import("./continuity.js").ScheduleDiagnostics> & {
  pendingTokens?: number;
  inputMargin?: number;
  warmTokens?: number;
  paybackSteps?: number | null;
  preservedTokens?: number;
  prefixRisk?: number;
  recoveredPrefix?: boolean;
  coldRate?: number;
  coldReserve?: number;
  sustainedSteps?: number | null;
  cautiousDeferred?: boolean;
  repeatDeferred?: boolean;
  freshLog?: boolean;
  slimmed?: boolean;
  encoding?: "focus"|"code"|"mixed"|"log"|"compiler"|"source"|"runs";
  encodedRows?: number;
  hotPrefix?: boolean;
  hotDeferred?: boolean;
  fullMissPayback?: number | null;
  forecastReserve?: number;
  forecastGrowth?: number;
  futureRatio?: number;
  candidateStarts?: number;
  expectedNetTokens?: number;
  capacityOverride?: boolean;
  remainingSteps?: number;
  cacheRatio?: number;
  recallTokens?: number;
  after?: number;
  cleanupPending?: boolean;
};

export interface CompactOutcome {
  decision?: DecisionDiagnostics;
  modified: boolean;
  body: Record<string, unknown>;
  sessionKey: string;
  replayedCuts: number;
  newCuts: number;
  savedTokens: number;
  adaptive?: {
    status: "unpriced" | "warming" | "active";
    completed?: number;
    reuse?: number;
    readRatio?: number;
    effectiveRatio?: number;
    window?: number;
    outputRatio?: number;
    extraOutput?: number;
  };
  /** Forecast for the first prospective cut only, before any further cuts. */
  cacheDecision?: { warmTokens: number; expectedSavings: number; recallReserve?: number; deferred: boolean };
  /** Estimated inserted evidence across this request, including replay. */
  autoRecallTokens?: number;
  /** Estimated tokens strictly after the first new replacement, or zero for passthrough. */
  rewriteTokens: number;
  /** Elapsed request processing time in milliseconds, sampled before recording stats. */
  compactMs: number;
  totalTokensBefore: number;
  totalTokensAfter: number;
  skippedReason?: string;
}

export interface UsageObservation {
  reportedUSD?: number;
  estimatedUSD?: number;
  sessionKey: string;
  protocol: ProtocolKind;
  agent?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface GlobalStats {
  impact?: import("./impact.js").ImpactHistory;
  diagnostics?: import("./diagnostics.js").Diagnostics;
  history?: import("./history.js").History;
  /** Only new compaction batches with known model labels, excluding replays. */
  byModel: import("./history.js").ModelCounts;
  lastDecision?: DecisionDiagnostics;
  /** Only requests recorded since these counters became available. Rates are fractions. */
  activity: {
    requests: number;
    compactedRequests: number;
    /** Automatic evidence added to the context, independent of whether the model used it. */
    recallRequests: number;
    recallTokens: number;
    triggerRate: number | null;
    recallRate: number | null;
  };
  /** New batches only, excluding replay. Older proxy records may lack batch counts. */
  totalBatches: number;
  /** Paired totals from committed batches with measured original spans. */
  compression: { batches: number; originalTokens: number; savedTokens: number };
  totalRequests: number;
  modifiedRequests: number;
  totalNewCuts: number;
  totalReplayedCuts: number;
  totalSavedTokens: number;
  totalRewriteTokens: number;
  totalCompactMs: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  byAgent: Record<string, {
    requests: number;
    cuts: number;
    savedTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
  }>;
  updatedAt: string;
}

export interface ProtocolAdapter {
  readonly protocol: ProtocolKind;
  parse(body: Record<string, unknown>): CanonicalView;
  applyCuts(
    body: Record<string, unknown>,
    view: CanonicalView,
    replacements: Array<{
      start: number;
      end: number;
      cardText: string;
      refId: string;
      mode?: CutMode;
      migratedCacheControl?: Record<string, unknown>;
    }>,
  ): Record<string, unknown>;
  estimateCheckpointTokens(cardText: string): number;
  extractUsage(reply: unknown): Omit<UsageObservation, "sessionKey" | "protocol" | "agent" | "model"> | null;
}
