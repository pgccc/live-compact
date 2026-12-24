/**
 * Native Magpie async gateway request hook (`"magpie": { "hooks": "./src/adapters/magpie.hooks.ts" }`).
 *
 * Runs inside Magpie's Bun plugin host before routing for ALL agents flowing through Magpie:
 * - Codex CLI & Codex Desktop (including ChatGPT subscription sign-in)
 * - Claude Code & Claude Desktop (Chat, Code, and Cowork tabs in 3P gateway mode)
 * - Antigravity App & agy CLI (when connected via Enterprise Gateway / Gemini API)
 *
 * Strictly obeys Magpie's hook contract:
 * - Never mutates `model`, `stream`, `tools`, or `tool_choice`.
 * - Returns `undefined` when untouched; returns modified body clone only when compacted.
 * - Reports diagnostics via `ctx.report(code, bytes)` without leaking private text.
 */

import { resolvePrice } from "../core/model-prices.js";
import { responseCharge, parseCatalog } from "../proxy/prices.js";
import type { PartialConfigInput } from "../core/config.js";
import { LiveCompactEngine } from "../core/engine.js";
import type { ProtocolKind } from "../core/types.js";

export interface MagpieHookContext {
  protocol?: string;
  contextWindow?: number;
  model?: string;
  pricing?: unknown;
  stream?: boolean;
  path?: string;
  agent?: string;
  caller?: { agent?: string; name?: string; via?: string[] };
  key?: { id?: string; name?: string };
  session?: string;
  cwd?: string;
  query?: string;
  options?: PartialConfigInput & Record<string, unknown>;
  signal?: AbortSignal;
  report?: (code: string, bytes?: number) => void;
}

const VALID_PROTOCOLS = new Set<ProtocolKind>(["anthropic", "responses", "chat", "gemini"]);

let cachedOptionsKey = "";
let cachedEngine: LiveCompactEngine | null = null;

function getEngine(options?: PartialConfigInput): LiveCompactEngine {
  const key = options ? JSON.stringify(options) : "";
  if (cachedEngine && key === cachedOptionsKey) return cachedEngine;
  const engine = new LiveCompactEngine(options);
  cachedOptionsKey = key;
  cachedEngine = engine;
  return engine;
}

function resolveProtocol(ctx: MagpieHookContext): ProtocolKind | null {
  const p = ctx.protocol?.toLowerCase();
  if (p && VALID_PROTOCOLS.has(p as ProtocolKind)) return p as ProtocolKind;
  const path = ctx.path || "";
  if (path.includes("/messages")) return "anthropic";
  if (path.includes("/responses")) return "responses";
  if (path.includes("/chat/completions")) return "chat";
  if (path.includes(":generateContent") || path.includes(":streamGenerateContent")) return "gemini";
  return null;
}

function hostPrice(model: string, ctx: MagpieHookContext, engine: LiveCompactEngine) {
  const upstream = parseCatalog({data:[{id:model, pricing:ctx.pricing}]}).get(model);
  return resolvePrice(model, engine.config.modelPrices, upstream);
}

export async function onRequest(
  body: Record<string, unknown>,
  ctx: MagpieHookContext,
): Promise<Record<string, unknown> | undefined> {
  if (!body || typeof body !== "object") {
    ctx.report?.("invalid", 0);
    return undefined;
  }

  const protocol = resolveProtocol(ctx);
  if (!protocol) {
    ctx.report?.("skipped", 0);
    return undefined;
  }

  try {
    const engine = getEngine(ctx.options);
    const agent = ctx.caller?.agent || ctx.agent || "magpie";
    const model = ctx.model || (typeof body.model === "string" ? body.model : undefined);
    const outcome = engine.processRequest(body, {
      protocol,
      contextWindow: ctx.contextWindow,
      sessionHint: ctx.session || undefined,
      agent,
      model,
      prices: model ? hostPrice(model, ctx, engine) ?? undefined : undefined,
      cwd: ctx.cwd,
    });

    if (!outcome.modified) {
      ctx.report?.("skipped", 0);
      return undefined;
    }

    const savedApproxBytes = outcome.savedTokens * 4;
    ctx.report?.("ready", savedApproxBytes);
    return outcome.body;
  } catch {
    // Fail-open on hook exception: never break the agent's live request
    ctx.report?.("unavailable", 0);
    return undefined;
  }
}

export async function onResponse(
  reply: unknown,
  ctx: MagpieHookContext,
): Promise<void> {
  const protocol = resolveProtocol(ctx);
  if (!protocol || !reply) return;
  try {
    const engine = getEngine(ctx.options);
    engine.observeResponse(protocol, reply, {
      sessionKey: ctx.session ? `${protocol}:${ctx.session}` : undefined,
      agent: ctx.caller?.agent || ctx.agent || "magpie",
      model: ctx.model,
      ...responseCharge(reply, ctx.model, ctx.model ? hostPrice(ctx.model, ctx, engine) : undefined),
    });
  } catch {
    // Best-effort stats observation only
  }
}
