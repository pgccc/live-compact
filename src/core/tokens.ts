import { createHash } from "node:crypto";
import type { EngineMode } from "./types.js";

const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F]/g;
// Match gateway aliases by shape. Keep ordinary local tags such as org/model:7b local.
const NAMESPACED_MODEL_RE = /^[\w.-]+\/[^\s:/]+(?::free)?$/i;
const CLOUD_MODEL_RE = /(?:^|\/)(?:gpt-|o[134]|claude-|gemini-|deepseek|glm-|qwen|kimi|minimax|grok|mistral)/i;
const OLLAMA_TAG_RE = /^[^:\s]+:[\w.-]+$/;

/**
 * Fast, deterministic, zero-dependency token estimator.
 * - ASCII / Latin / code: ~4 chars per token
 * - CJK characters: ~1.5 chars per token
 * Conservative (slightly over-estimates rather than under-estimates).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (const _ of text.matchAll(CJK_RE)) cjkCount += 1;
  const nonCjk = Math.max(0, text.length - cjkCount);
  return Math.ceil(nonCjk / 3.8 + cjkCount / 1.5);
}

export function estimateJsonTokens(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return estimateTextTokens(value);
  try {
    return estimateTextTokens(JSON.stringify(value));
  } catch {
    return 0;
  }
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Deterministic canonical JSON stringify (sorted object keys) for content addressing.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    if (obj[k] === undefined) continue;
    pairs.push(`${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  }
  return `{${pairs.join(",")}}`;
}

export function fingerprintObject(value: unknown): string {
  return sha256Hex(stableStringify(value));
}

export function hostOf(baseURL?: string): string {
  if (!baseURL || typeof baseURL !== "string") return "";
  try {
    return new URL(baseURL.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}

export function isLocalHost(host: string): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".localhost")) return true;
  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10) only; a public
  // hostname such as fc.example.com must not match on its first label.
  if (h === "::1" || /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(h)) return true;
  const ipv4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/** Keep routing prefixes out of diagnostics and backup metadata. */
export function modelLabel(model: string): string {
  return model.slice(model.lastIndexOf("/") + 1);
}

/**
 * Resolve cloud vs local cut policy.
 * A local gateway can serve cloud models, so auto mode considers the model and host.
 */
export function resolveEngineMode(
  configured: "auto" | EngineMode,
  upstreamUrl?: string,
  model?: string,
): EngineMode {
  if (configured === "cloud" || configured === "local") return configured;
  const local = isLocalHost(hostOf(upstreamUrl));
  const modelId = model?.trim() ?? "";
  if (NAMESPACED_MODEL_RE.test(modelId)) return "cloud";
  if (local && OLLAMA_TAG_RE.test(modelId)) return "local";
  if (CLOUD_MODEL_RE.test(modelId)) return "cloud";
  return local ? "local" : "cloud";
}
