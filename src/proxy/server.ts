/**
 * Zero-dependency standalone HTTP/SSE reverse proxy for running Live Compact
 * independently of Magpie (or chained in front of Magpie / corporate gateways / official APIs).
 *
 * Routes:
 * - Anthropic Messages:  /v1/messages (and /anthropic/...)
 * - OpenAI Responses:    /v1/responses, /backend-api/codex/responses
 * - OpenAI Chat:         /v1/chat/completions
 * - Google Gemini:       /v1beta/models/*:generateContent, :streamGenerateContent
 * - Health & Stats:      /_live_compact/health, /_live_compact/stats
 */

import { VERSION } from "../version.js";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import type { InspectionStage } from "../core/diagnostics.js";
import { brotliDecompress, gunzip, inflate, zstdDecompress } from "node:zlib";
import type { PartialConfigInput } from "../core/config.js";
import { resolvePrice, type Quote, estimateCharge } from "../core/model-prices.js";
import { GatewayPrices, responseCharge } from "./prices.js";
import { resolveEngineMode } from "../core/tokens.js";
import { LiveCompactEngine } from "../core/engine.js";
import type { CompactOutcome, ModelPrices, ProtocolKind, UsageObservation } from "../core/types.js";
import { isSelfProxyUrl, redactUrlForDisplay } from "../ops/clients.js";
import { detectProtocolFromPath, getProtocolAdapter } from "../protocols/index.js";

export interface ProxyServerOptions {
  host?: string;
  port?: number;
  /** Unified upstream base URL. */
  upstream?: string;
  /** Protocol-specific upstream overrides. */
  anthropicUpstream?: string;
  /** Dedicated upstream for Codex /backend-api/codex/* routes (default: https://chatgpt.com). */
  codexUpstream?: string;
  openaiUpstream?: string;
  geminiUpstream?: string;
  compactOptions?: PartialConfigInput;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 64 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const decodeGzip = promisify(gunzip);
const decodeZstd = promisify(zstdDecompress);
const decodeBr = promisify(brotliDecompress);
const decodeDeflate = promisify(inflate);
const MAX_USAGE_BYTES = 4 * 1024 * 1024;

async function decodeBody(body: Buffer, contentEncoding: string | undefined): Promise<Buffer> {
  const options = { maxOutputLength: MAX_BODY_BYTES, chunkSize: 128 * 1024 };
  switch (contentEncoding?.trim().toLowerCase()) {
    case undefined:
    case "":
    case "identity":
      return body;
    case "gzip":
      return decodeGzip(body, options);
    case "zstd":
      return decodeZstd(body, options);
    case "br":
      return decodeBr(body, options);
    case "deflate":
      return decodeDeflate(body, options);
    default:
      throw new Error("Unsupported request content encoding");
  }
}

function inferAgentFromRequest(req: IncomingMessage, protocol: ProtocolKind | null): string {
  const ua = String(req.headers["user-agent"] || "").toLowerCase();
  if (ua.includes("claude")) return "claude";
  if (ua.includes("codex")) return "codex";
  if (ua.includes("antigravity") || ua.includes("agy")) return "agy";
  if (req.url?.includes("/backend-api/codex")) return "codex";
  if (protocol === "anthropic") return "claude";
  if (protocol === "responses") return "codex";
  if (protocol === "gemini") return "agy";
  return "proxy-client";
}

function inferSessionHint(req: IncomingMessage, body: Record<string, unknown>): string | undefined {
  for (const h of [
    "x-session-id",
    "x-claude-session-id",
    "x-codex-session-id",
    "session-id",
    "conversation-id",
  ]) {
    const val = req.headers[h];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  const meta = body.metadata as Record<string, unknown> | undefined;
  if (typeof meta?.user_id === "string" && meta.user_id.trim()) return meta.user_id.trim();
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) {
    return body.prompt_cache_key.trim();
  }
  return undefined;
}

function inferRoutingFamily(
  reqUrl: string,
  headers: IncomingHttpHeaders,
  protocol: ProtocolKind | null,
): "anthropic" | "codex" | "gemini" | "openai" {
  const cleanPath = reqUrl.split("?")[0] || "/";
  if (cleanPath.startsWith("/backend-api/codex")) return "codex";
  if (protocol === "anthropic" || cleanPath.includes("/messages")) return "anthropic";
  if (
    protocol === "gemini" ||
    cleanPath.includes(":generateContent") ||
    cleanPath.includes(":streamGenerateContent") ||
    cleanPath.startsWith("/v1beta/models") ||
    Boolean(headers["x-goog-api-key"])
  ) {
    return "gemini";
  }
  if (Boolean(headers["anthropic-version"]) || Boolean(headers["anthropic-beta"])) {
    return "anthropic";
  }
  const ua = String(headers["user-agent"] || "").toLowerCase();
  if (ua.includes("claude") && !cleanPath.startsWith("/v1/responses")) {
    return "anthropic";
  }
  return "openai";
}

function resolveUpstreamUrl(
  reqUrl: string,
  headers: IncomingHttpHeaders,
  protocol: ProtocolKind | null,
  opts: ProxyServerOptions,
): string {
  const unified = opts.upstream?.replace(/\/+$/, "");
  const family = inferRoutingFamily(reqUrl, headers, protocol);
  let base: string;
  if (family === "anthropic") {
    base = (opts.anthropicUpstream || unified || "https://api.anthropic.com").replace(/\/+$/, "");
  } else if (family === "codex") {
    base = (opts.codexUpstream || unified || "https://chatgpt.com").replace(/\/+$/, "");
  } else if (family === "gemini") {
    base = (opts.geminiUpstream || unified || "https://generativelanguage.googleapis.com").replace(
      /\/+$/,
      "",
    );
  } else {
    base = (opts.openaiUpstream || unified || "https://api.openai.com").replace(/\/+$/, "");
  }

  // Avoid double `/v1/v1/...` when user sets upstream ending in `/v1`
  const path = reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`;
  if (base.endsWith("/v1") && path.startsWith("/v1/")) {
    return `${base}${path.slice(3)}`;
  }
  return `${base}${path}`;
}

function parseSseUsageData(line: string): unknown {
  if (!line.startsWith("data:")) return undefined;
  const raw = line.slice(5);
  if (!raw.includes("usage")) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function maxTokenCount(current: number, next: number): number {
  return Number.isFinite(next) ? Math.max(current, next) : current;
}

function createSseUsageAccumulator(protocol: ProtocolKind, model?: string, quote?: ModelPrices | null) {
  let charge: Pick<UsageObservation, "estimatedUSD" | "reportedUSD"> = {};
  const adapter = getProtocolAdapter(protocol);
  const inputIncludesCache = protocol === "anthropic";
  const decoder = new TextDecoder();
  let lineBuf = "";
  let oversized = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let sawFinalUsage = false;
  let cacheReported = false;
  let anthropicInput = false, anthropicFinal = false;

  const readLine = (line: string) => {
    const event = parseSseUsageData(line);
    const usage = adapter.extractUsage(event);
    if (!usage) return;
    if (protocol === "responses" && (event as { type?: string })?.type === "response.completed") {
      sawFinalUsage = true;
      charge = responseCharge(event, model, quote);
    } else if (protocol !== "responses") {
      const current = responseCharge(event, model, quote);
      if (current.reportedUSD !== undefined || (charge.reportedUSD === undefined && current.estimatedUSD !== undefined))
        charge = current;
      if (protocol === "anthropic") {
        const part = event as {type?:string; message?:{usage?:Record<string,unknown>}; usage?:Record<string,unknown>};
        const start = part.message?.usage;
        if (part.type === "message_start" && typeof start?.input_tokens === "number" &&
            typeof start.cache_read_input_tokens === "number") anthropicInput = true;
        if (part.type === "message_delta" && typeof part.usage?.output_tokens === "number") anthropicFinal = true;
      }
    }
    if (usage.cacheReadTokens !== undefined) cacheReported = true;
    const cacheRead = usage.cacheReadTokens ?? 0;
    const cacheWrite = usage.cacheWriteTokens ?? 0;
    // Anthropic normalizes input as uncached input plus both cache counters.
    // Merge those components independently because events can omit any of them.
    const input = (usage.inputTokens ?? 0) -
      (inputIncludesCache ? cacheRead + cacheWrite : 0);
    inputTokens = maxTokenCount(inputTokens, input);
    outputTokens = maxTokenCount(outputTokens, usage.outputTokens ?? 0);
    cacheReadTokens = maxTokenCount(cacheReadTokens, cacheRead);
    cacheWriteTokens = maxTokenCount(cacheWriteTokens, cacheWrite);
  };

  return {
    get hasFinalUsage() { return sawFinalUsage; },
    push(chunk: Uint8Array) {
      const lines = (lineBuf + decoder.decode(chunk, { stream: true })).split("\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!oversized && line.length <= MAX_USAGE_BYTES) readLine(line);
        oversized = false;
      }
      if (oversized || lineBuf.length > MAX_USAGE_BYTES) {
        oversized = true;
        lineBuf = "";
      }
    },
    finish(meta: Pick<UsageObservation, "sessionKey" | "agent" | "model">): UsageObservation | undefined {
      if (!oversized) readLine(lineBuf + decoder.decode());
      if (!(inputTokens || outputTokens || cacheReadTokens || cacheWriteTokens)) return undefined;
      if (quote && protocol === "anthropic" && charge.reportedUSD === undefined) {
        charge = anthropicInput && anthropicFinal && !cacheWriteTokens
          ? { estimatedUSD: estimateCharge(quote, inputTokens + cacheReadTokens, cacheReadTokens, outputTokens, model) } : {};
      }
      return {
        ...meta,
        ...charge,
        protocol,
        inputTokens: inputTokens + (inputIncludesCache ? cacheReadTokens + cacheWriteTokens : 0),
        outputTokens,
        cacheReadTokens: cacheReported ? cacheReadTokens : undefined,
        cacheWriteTokens,
      };
    },
  };
}

function compactHeaders(outcome?: CompactOutcome, failure?: InspectionStage): Record<string, string> {
  const { newCuts = 0, replayedCuts = 0, savedTokens = 0, modified, skippedReason } = outcome ?? {};
  const status = failure ? "inspection-failed:" + failure : newCuts > 0 ? "compacted"
    : modified ? "replayed"
    : skippedReason ? `skipped:${skippedReason}` : "passthrough";
  return {
    "x-live-compact-status": status,
    ...(outcome?.decision?.reason ? { "x-live-compact-decision": outcome.decision.reason } : {}),
    ...(outcome?.adaptive ? {"x-live-compact-adaptive": outcome.adaptive.status} : {}),
    ...(outcome?.cacheDecision ? {
      "x-live-compact-cache-decision": outcome.cacheDecision.deferred ? "defer" : "allow",
    } : {}),
    "x-live-compact-auto-recall-tokens": String(outcome?.autoRecallTokens ?? 0),
    "x-live-compact-saved": String(Math.trunc(savedTokens)),
    "x-live-compact-cuts": `${newCuts}/${replayedCuts}`,
  };
}

export function createLiveCompactProxy(options: ProxyServerOptions = {}): {
  server: Server;
  engine: LiveCompactEngine;
  listen: () => Promise<{ host: string; port: number }>;
  close: () => Promise<void>;
} {
  const host = options.host || "127.0.0.1";
  const port = options.port ?? 3426;
  const engine = new LiveCompactEngine(options.compactOptions);
  const prices = new GatewayPrices();
  let boundPort = port;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = req.url || "/";
    const method = (req.method || "GET").toUpperCase();

    if (reqUrl === "/_live_compact/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "live-compact-proxy",
          statsWriter: engine.store.stats.health,
          version: VERSION,
          enabled: engine.config.enabled,
          continuity: engine.config.continuity,
          predictive: engine.config.predictive,
          contextWindow: engine.config.contextWindow,
          cooldownSteps: engine.config.cooldownSteps,
          batchMinSavings: engine.config.batchMinSavings,
          minTokens: engine.config.minTokens,
          keepRounds: engine.config.keepRounds,
        }),
      );
      return;
    }

    if (reqUrl === "/_live_compact/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(engine.store.readStats(), null, 2));
      return;
    }

    const protocol = method === "POST" ? detectProtocolFromPath(reqUrl) : null;
    const targetUrl = resolveUpstreamUrl(reqUrl, req.headers, protocol, options);

    // Unified anti-self-loop guard: reject forwarding back to ourselves or exceeding hop limit
    const incomingHops = Number(req.headers["x-live-compact-hop"] || "0");
    if (isSelfProxyUrl(targetUrl, boundPort) || (Number.isFinite(incomingHops) && incomingHops >= 2)) {
      res.writeHead(508, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: `live-compact-proxy loop detected: refusing to forward to ${redactUrlForDisplay(targetUrl)}`,
          },
        }),
      );
      return;
    }

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.on("close", onClose);

    let bodyBuf: Buffer | undefined;
    let outcome: CompactOutcome | undefined;
    let quote: Quote | null | undefined;
    let inspectionFailure: InspectionStage | undefined;
    const agent = inferAgentFromRequest(req, protocol);
    let model: string | undefined;

    try {
      if (method !== "GET" && method !== "HEAD") {
        bodyBuf = await readBodyBuffer(req);
      }

      if (protocol && bodyBuf && bodyBuf.byteLength > 0) {
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        if (contentType.includes("application/json") || contentType === "") {
          let stage: InspectionStage = "decode";
          try {
            const decoded = await decodeBody(bodyBuf, req.headers["content-encoding"]);
            stage = "parse";
            const parsed = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("Invalid request");
            if (typeof parsed.model === "string") model = parsed.model;
            if (!model && protocol === "gemini") model = new URL(targetUrl).pathname.match(/\/models\/([^/:]+):/)?.[1];
            const cloud = resolveEngineMode(engine.config.engine, targetUrl, model) === "cloud";
            const discover = model && engine.config.enabled && cloud && engine.config.adaptive &&
              (protocol !== "responses" || (Array.isArray(parsed.input) && !parsed.previous_response_id));
            stage = "prices";
            const upstreamPrice = discover ? await prices.lookup(targetUrl, model!).catch(() => null) : null;
            if (model && engine.config.enabled) {
              const resolved = resolvePrice(model, engine.config.modelPrices, upstreamPrice);
              if (cloud || resolved?.source === "custom") quote = resolved;
            }
            stage = "engine";
            const result = engine.processRequest(parsed, {
              prices: discover ? quote : undefined,
              protocol,
              sessionHint: inferSessionHint(req, parsed),
              agent,
              model,
              upstreamUrl: targetUrl,
            });
            if (result.modified) {
              stage = "serialize";
              bodyBuf = Buffer.from(JSON.stringify(result.body), "utf8");
            }
            outcome = result;
          } catch {
            inspectionFailure = stage;
            if (engine.config.enabled) engine.store.recordRequestStats({
              agent, modified: false, newCuts: 0, replayedCuts: 0, savedTokens: 0,
              decision: { reason: "inspection-" + stage },
            });
          }
        }
      }

      const forwardHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (!v || HOP_BY_HOP_HEADERS.has(lk)) continue;
        if (lk === "accept-encoding") continue;
        if (outcome?.modified && lk === "content-encoding") continue;
        if (Array.isArray(v)) {
          for (const item of v) forwardHeaders.append(k, item);
        } else {
          forwardHeaders.set(k, v);
        }
      }
      forwardHeaders.set("x-live-compact-hop", String((Number.isFinite(incomingHops) ? incomingHops : 0) + 1));

      const upstreamResp = await fetch(targetUrl, {
        method,
        headers: forwardHeaders,
        body: bodyBuf ? new Uint8Array(bodyBuf) : undefined,
        redirect: "manual",
        signal: ac.signal,
      });

      const respHeaders: Record<string, string | string[]> = {};
      upstreamResp.headers.forEach((value, key) => {
        const lk = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk) || lk === "content-encoding") return;
        respHeaders[key] = value;
      });

      if (protocol) Object.assign(respHeaders, compactHeaders(outcome, inspectionFailure));
      if (quote) respHeaders["x-live-compact-price-source"] = quote.source;
      res.writeHead(upstreamResp.status, respHeaders);

      if (!upstreamResp.body) {
        res.end();
        return;
      }

      const respContentType = (upstreamResp.headers.get("content-type") || "").toLowerCase();
      const isStream = respContentType.includes("text/event-stream");

      const sessionKey = outcome?.sessionKey || "unknown";
      const reader = upstreamResp.body.getReader();
      const usage = protocol && isStream ? createSseUsageAccumulator(protocol, model, quote) : undefined;
      // Forward immediately. Retain only bounded JSON for optional usage accounting.
      let chunks: Uint8Array[] | undefined = !isStream && protocol && upstreamResp.ok &&
        respContentType.includes("application/json") ? [] : undefined;
      let size = 0;
      let completed = false;
      try {
        while (!ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) {
            completed = true;
            break;
          }
          usage?.push(value);
          if (chunks) {
            size += value.byteLength;
            if (size <= MAX_USAGE_BYTES) chunks.push(value);
            else chunks = undefined;
          }
          if (!res.write(value) && !ac.signal.aborted) await once(res, "drain", { signal: ac.signal });
        }
      } finally {
        if (!completed) await reader.cancel().catch(() => {});
        // Codex may disconnect after response.completed but before EOF.
        if (completed || usage?.hasFinalUsage) {
          const observation = usage?.finish({ sessionKey, agent, model });
          if (observation && upstreamResp.ok) engine.recordUsage(observation, Boolean(outcome?.newCuts));
        }
      }
      if (completed && chunks && protocol) {
        try {
          const reply = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
          const charge = responseCharge(reply, model, quote);
          engine.observeResponse(protocol, reply, { sessionKey, agent, model, ...charge }, Boolean(outcome?.newCuts));
        } catch { /* A non-JSON response can still be forwarded. */ }
      }
      if (!res.writableEnded) res.end();
    } catch (error) {
      if (ac.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        res.writeHead(502, {
          "content-type": "application/json",
          ...(protocol && compactHeaders(outcome, inspectionFailure)),
        });
        res.end(JSON.stringify({ error: { message: `live-compact-proxy upstream error: ${message}` } }));
      } else if (!res.writableEnded) {
        // Do not present a truncated upstream response as a successful EOF.
        res.destroy();
      }
    } finally {
      res.off("close", onClose);
    }
  });

  server.on("upgrade", (_req, socket) => {
    socket.on("error", () => socket.destroy());
    socket.end(
      "HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      () => socket.destroy(),
    );
  });

  return {
    server,
    engine,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          boundPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({ host, port: boundPort });
        });
      }),
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await engine.store.stats.drain();
    },
  };
}
