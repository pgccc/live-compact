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

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import type { PartialConfigInput } from "../core/config.js";
import { LiveCompactEngine } from "../core/engine.js";
import type { ProtocolKind } from "../core/types.js";
import { detectProtocolFromPath } from "../protocols/index.js";

export interface ProxyServerOptions {
  host?: string;
  port?: number;
  /** Unified upstream base URL (e.g. http://127.0.0.1:3425 when chaining to Magpie). */
  upstream?: string;
  /** Protocol-specific upstream overrides. */
  anthropicUpstream?: string;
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

function decodeBody(body: Buffer, contentEncoding: string | undefined): Buffer {
  const options = { maxOutputLength: MAX_BODY_BYTES };
  switch (contentEncoding?.trim().toLowerCase()) {
    case undefined:
    case "":
    case "identity":
      return body;
    case "gzip":
      return gunzipSync(body, options);
    case "zstd":
      return zstdDecompressSync(body, options);
    case "br":
      return brotliDecompressSync(body, options);
    case "deflate":
      return inflateSync(body, options);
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

function resolveUpstreamUrl(
  reqUrl: string,
  protocol: ProtocolKind | null,
  opts: ProxyServerOptions,
): string {
  const unified = opts.upstream?.replace(/\/+$/, "");
  let base: string;
  if (protocol === "anthropic") {
    base = (opts.anthropicUpstream || unified || "https://api.anthropic.com").replace(/\/+$/, "");
  } else if (protocol === "gemini") {
    base = (opts.geminiUpstream || unified || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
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

function sniffSseUsageLine(
  line: string,
  protocol: ProtocolKind,
  engine: LiveCompactEngine,
  meta: { sessionKey: string; agent: string; model?: string },
): void {
  if (!line.startsWith("data:")) return;
  const raw = line.slice(5).trim();
  if (!raw || raw === "[DONE]") return;
  if (
    !raw.includes("usage") &&
    !raw.includes("usageMetadata") &&
    !raw.includes("input_tokens")
  ) {
    return;
  }
  try {
    const parsed = JSON.parse(raw);
    engine.observeResponse(protocol, parsed, meta);
  } catch {}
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

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = req.url || "/";
    const method = (req.method || "GET").toUpperCase();

    if (reqUrl === "/_live_compact/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          version: "0.1.0",
          enabled: engine.config.enabled,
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
    const targetUrl = resolveUpstreamUrl(reqUrl, protocol, options);

    let bodyBuf: Buffer | undefined;
    let modified = false;
    let sessionKey = "";
    let agent = inferAgentFromRequest(req, protocol);
    let model: string | undefined;

    try {
      if (method !== "GET" && method !== "HEAD") {
        bodyBuf = await readBodyBuffer(req);
      }

      if (protocol && bodyBuf && bodyBuf.byteLength > 0) {
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        if (contentType.includes("application/json") || contentType === "") {
          try {
            const decoded = decodeBody(bodyBuf, req.headers["content-encoding"]);
            const parsed = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
            if (typeof parsed.model === "string") model = parsed.model;
            const outcome = engine.processRequest(parsed, {
              protocol,
              sessionHint: inferSessionHint(req, parsed),
              agent,
              model,
              upstreamUrl: targetUrl,
            });
            sessionKey = outcome.sessionKey;
            if (outcome.modified) {
              bodyBuf = Buffer.from(JSON.stringify(outcome.body), "utf8");
              modified = true;
            }
          } catch {
            // Inspection failed: forward the original body and content encoding.
          }
        }
      }

      const forwardHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (!v || HOP_BY_HOP_HEADERS.has(lk)) continue;
        if (lk === "accept-encoding") continue;
        if (modified && lk === "content-encoding") continue;
        if (Array.isArray(v)) {
          for (const item of v) forwardHeaders.append(k, item);
        } else {
          forwardHeaders.set(k, v);
        }
      }

      const upstreamResp = await fetch(targetUrl, {
        method,
        headers: forwardHeaders,
        body: bodyBuf ? new Uint8Array(bodyBuf) : undefined,
        redirect: "manual",
      });

      const respHeaders: Record<string, string | string[]> = {};
      upstreamResp.headers.forEach((value, key) => {
        const lk = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk) || lk === "content-encoding") return;
        respHeaders[key] = value;
      });

      res.writeHead(upstreamResp.status, respHeaders);

      if (!upstreamResp.body) {
        res.end();
        return;
      }

      const respContentType = (upstreamResp.headers.get("content-type") || "").toLowerCase();
      const isStream = respContentType.includes("text/event-stream");

      if (isStream) {
        const reader = upstreamResp.body.getReader();
        const decoder = new TextDecoder();
        let lineBuf = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
          if (protocol) {
            lineBuf += decoder.decode(value, { stream: true });
            const lines = lineBuf.split("\n");
            lineBuf = lines.pop() ?? "";
            for (const line of lines) {
              sniffSseUsageLine(line.trim(), protocol, engine, { sessionKey, agent, model });
            }
          }
        }
        if (protocol && lineBuf.trim()) {
          sniffSseUsageLine(lineBuf.trim(), protocol, engine, { sessionKey, agent, model });
        }
        res.end();
      } else {
        const ab = await upstreamResp.arrayBuffer();
        const outBuf = Buffer.from(ab);
        res.end(outBuf);
        if (protocol && respContentType.includes("application/json")) {
          try {
            const parsedReply = JSON.parse(outBuf.toString("utf8"));
            engine.observeResponse(protocol, parsedReply, { sessionKey, agent, model });
          } catch {}
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `live-compact-proxy upstream error: ${message}` } }));
      } else {
        res.end();
      }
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
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({ host, port: actualPort });
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
