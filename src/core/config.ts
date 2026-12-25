import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { EngineMode, LiveCompactConfig } from "./types.js";

import { parseModelPrices } from "./model-prices.js";

export const DEFAULT_CONFIG: LiveCompactConfig = {
  strategy: "auto",
  modelPrices: {},
  enabled: true,
  continuity: true,
  preserveThinking: true,
  compactAtTurnBoundary: true,
  structuredEncoding: false,
  predictive: true,
  cooldownSteps: 10,
  batchMinSavings: 8_000,
  minTokens: 20_000,
  chunkMin: 1_000,
  chunkMax: 32_000,
  pointerTokens: 32_000,
  keepRounds: 3,
  stopTokens: Number.MAX_SAFE_INTEGER,
  urgentTokens: 48_000,
  maxCutsPerTurn: 3,
  cachePaybackRequests: 6,
  autoRecall: false,
  adaptive: true,
  outputPriceRatio: 4,
  recallOutputTokens: 256,
  engine: "auto",
  shadowDir: join(homedir(), ".live-compact"),
  shadowMaxBytes: 256 * 1024 * 1024,
  agyIngressMinTokens: 8_000,
};

function parsePositiveInt(value: unknown): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(n)) return undefined;
  // A fraction below 1 floors to 0, which would break the positive invariant
  // callers rely on (e.g. minTokens or shadowMaxBytes resolving to 0).
  const floored = Math.floor(n);
  return floored > 0 ? floored : undefined;
}

function nonNegative(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || typeof value === "boolean" || !String(value).trim()) {
    throw new RangeError("Expected a nonnegative price ratio or output budget");
  }
  return n;
}

function parseRatio(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const ratio = Number(value);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new RangeError("cacheReadRatio must be between 0 and 1");
  }
  return ratio;
}

function parseBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
    if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  }
  return undefined;
}

function parseEngine(value: unknown): "auto" | EngineMode | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (v === "auto" || v === "cloud" || v === "local") return v;
  return undefined;
}

function parseAgents(value: unknown): string[] | undefined {
  const agents = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(agents)) return undefined;
  return agents
    .filter((agent): agent is string => typeof agent === "string")
    .map((agent) => agent.trim().toLowerCase())
    .filter(Boolean);
}

export interface PartialConfigInput {
  strategy?: unknown;
  modelPrices?: unknown;
  enabled?: unknown;
  continuity?: unknown;
  preserveThinking?: unknown;
  compactAtTurnBoundary?: unknown;
  structuredEncoding?: unknown;
  predictive?: unknown;
  contextWindow?: unknown;
  cooldownSteps?: unknown;
  batchMinSavings?: unknown;
  agents?: unknown;
  minTokens?: unknown;
  chunkMin?: unknown;
  chunkMax?: unknown;
  pointerTokens?: unknown;
  keepRounds?: unknown;
  stopTokens?: unknown;
  urgentTokens?: unknown;
  maxCutsPerTurn?: unknown;
  cacheReadRatio?: unknown;
  cachePaybackRequests?: unknown;
  autoRecall?: unknown;
  adaptive?: unknown;
  outputPriceRatio?: unknown;
  recallOutputTokens?: unknown;
  engine?: unknown;
  shadowDir?: unknown;
  shadowMaxBytes?: unknown;
  shadowMaxMb?: unknown;
  agyIngressMinTokens?: unknown;
}

/**
 * Precedence: explicit options > environment variables > defaults.
 * Mirrors dsh-live-compact's SPINE_* variables plus LIVE_COMPACT_* aliases.
 */
export function resolveConfig(
  explicit: PartialConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): LiveCompactConfig {
  const continuity = parseBool(explicit.continuity) ?? parseBool(env.LIVE_COMPACT_CONTINUITY) ?? DEFAULT_CONFIG.continuity;
  const envEnabled = parseBool(env.LIVE_COMPACT_ENABLED);
  const explicitEnabled = parseBool(explicit.enabled);

  const chunkMax =
    parsePositiveInt(explicit.chunkMax) ??
    parsePositiveInt(env.LIVE_COMPACT_CHUNK_MAX ?? env.SPINE_CHUNK_MAX) ??
    DEFAULT_CONFIG.chunkMax;

  const pointerTokens =
    parsePositiveInt(explicit.pointerTokens) ??
    parsePositiveInt(env.LIVE_COMPACT_POINTER_TOKENS ?? env.SPINE_POINTER_TOKENS) ??
    chunkMax;

  const explicitShadowBytes =
    parsePositiveInt(explicit.shadowMaxBytes) ??
    (parsePositiveInt(explicit.shadowMaxMb) !== undefined
      ? parsePositiveInt(explicit.shadowMaxMb)! * 1024 * 1024
      : undefined);

  const envShadowBytes =
    parsePositiveInt(env.LIVE_COMPACT_SHADOW_MAX_BYTES ?? env.SPINE_SHADOW_MAX_BYTES) ??
    (parsePositiveInt(env.LIVE_COMPACT_SHADOW_MAX_MB ?? env.SPINE_SHADOW_MAX_MB) !== undefined
      ? parsePositiveInt(env.LIVE_COMPACT_SHADOW_MAX_MB ?? env.SPINE_SHADOW_MAX_MB)! * 1024 * 1024
      : undefined);

  const rawDir =
    (typeof explicit.shadowDir === "string" && explicit.shadowDir.trim()) ||
    (env.LIVE_COMPACT_DIR?.trim() || env.SPINE_SHADOW_DIR?.trim()) ||
    DEFAULT_CONFIG.shadowDir;

  const shadowDir = rawDir.startsWith("~/")
    ? resolve(homedir(), rawDir.slice(2))
    : resolve(rawDir);

  const keepRounds = Math.max(
    1,
    parsePositiveInt(explicit.keepRounds) ??
      parsePositiveInt(env.LIVE_COMPACT_KEEP_ROUNDS ?? env.SPINE_KEEP_ROUNDS) ??
      DEFAULT_CONFIG.keepRounds,
  );

  const strategy = explicit.strategy ?? env.LIVE_COMPACT_STRATEGY ?? "auto";
  if (strategy !== "auto" && strategy !== "conservative" && strategy !== "balanced" && strategy !== "economy")
    throw Error("strategy must be auto, conservative, balanced or economy");
  return {
    strategy,
    modelPrices: parseModelPrices(explicit.modelPrices ?? env.LIVE_COMPACT_MODEL_PRICES),
    continuity,
    preserveThinking: parseBool(explicit.preserveThinking) ?? parseBool(env.LIVE_COMPACT_PRESERVE_THINKING) ?? DEFAULT_CONFIG.preserveThinking,
    compactAtTurnBoundary: parseBool(explicit.compactAtTurnBoundary) ?? parseBool(env.LIVE_COMPACT_TURN_BOUNDARY) ?? DEFAULT_CONFIG.compactAtTurnBoundary,
    structuredEncoding: parseBool(explicit.structuredEncoding) ?? parseBool(env.LIVE_COMPACT_STRUCTURED_ENCODING) ?? DEFAULT_CONFIG.structuredEncoding,
    predictive: parseBool(explicit.predictive) ?? parseBool(env.LIVE_COMPACT_PREDICTIVE) ?? DEFAULT_CONFIG.predictive,
    contextWindow: parsePositiveInt(explicit.contextWindow ?? env.LIVE_COMPACT_CONTEXT_WINDOW),
    cooldownSteps: parsePositiveInt(explicit.cooldownSteps ?? env.LIVE_COMPACT_COOLDOWN_STEPS) ?? DEFAULT_CONFIG.cooldownSteps,
    batchMinSavings: parsePositiveInt(explicit.batchMinSavings ?? env.LIVE_COMPACT_BATCH_MIN_SAVINGS) ?? DEFAULT_CONFIG.batchMinSavings,
    enabled: explicitEnabled ?? envEnabled ?? DEFAULT_CONFIG.enabled,
    agents: parseAgents(explicit.agents) ?? parseAgents(env.LIVE_COMPACT_AGENTS),
    minTokens:
      parsePositiveInt(explicit.minTokens) ??
      parsePositiveInt(env.LIVE_COMPACT_MIN_TOKENS ?? env.SPINE_MIN_TOKENS) ??
      DEFAULT_CONFIG.minTokens,
    chunkMin:
      parsePositiveInt(explicit.chunkMin) ??
      parsePositiveInt(env.LIVE_COMPACT_CHUNK_MIN ?? env.SPINE_CHUNK_MIN) ??
      DEFAULT_CONFIG.chunkMin,
    chunkMax,
    pointerTokens,
    keepRounds,
    stopTokens:
      parsePositiveInt(explicit.stopTokens) ??
      parsePositiveInt(env.LIVE_COMPACT_STOP_TOKENS) ??
      (continuity ? DEFAULT_CONFIG.stopTokens : 650_000),
    urgentTokens:
      parsePositiveInt(explicit.urgentTokens) ??
      parsePositiveInt(env.LIVE_COMPACT_URGENT_TOKENS) ??
      DEFAULT_CONFIG.urgentTokens,
    maxCutsPerTurn: Math.max(
      1,
      Math.min(
        8,
        parsePositiveInt(explicit.maxCutsPerTurn) ??
          parsePositiveInt(env.LIVE_COMPACT_MAX_CUTS) ??
          DEFAULT_CONFIG.maxCutsPerTurn,
      ),
    ),
    adaptive: parseBool(explicit.adaptive) ?? parseBool(env.LIVE_COMPACT_ADAPTIVE) ?? DEFAULT_CONFIG.adaptive,
    autoRecall: parseBool(explicit.autoRecall) ?? parseBool(env.LIVE_COMPACT_AUTO_RECALL) ?? DEFAULT_CONFIG.autoRecall,
    outputPriceRatio: nonNegative(explicit.outputPriceRatio ?? env.LIVE_COMPACT_OUTPUT_PRICE_RATIO, DEFAULT_CONFIG.outputPriceRatio),
    recallOutputTokens: Math.ceil(nonNegative(explicit.recallOutputTokens ?? env.LIVE_COMPACT_RECALL_OUTPUT_TOKENS, DEFAULT_CONFIG.recallOutputTokens)),
    cacheReadRatio: parseRatio(explicit.cacheReadRatio ?? env.LIVE_COMPACT_CACHE_READ_RATIO),
    cachePaybackRequests: Math.max(1,
      parsePositiveInt(explicit.cachePaybackRequests) ??
      parsePositiveInt(env.LIVE_COMPACT_CACHE_PAYBACK_REQUESTS) ??
      DEFAULT_CONFIG.cachePaybackRequests),
    engine:
      parseEngine(explicit.engine) ??
      parseEngine(env.LIVE_COMPACT_ENGINE ?? env.SPINE_ENGINE) ??
      DEFAULT_CONFIG.engine,
    shadowDir,
    shadowMaxBytes: explicitShadowBytes ?? envShadowBytes ?? DEFAULT_CONFIG.shadowMaxBytes,
    agyIngressMinTokens:
      parsePositiveInt(explicit.agyIngressMinTokens) ??
      parsePositiveInt(env.LIVE_COMPACT_AGY_MIN_TOKENS) ??
      DEFAULT_CONFIG.agyIngressMinTokens,
  };
}
