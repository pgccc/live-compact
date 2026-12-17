#!/usr/bin/env node
/**
 * Zero-dependency JSON-RPC 2.0 MCP stdio server for Live Compact.
 *
 * Works identically across all 5 clients:
 * - Claude Code CLI, Claude Desktop (Code / Chat / Cowork)
 * - Codex CLI, Codex Desktop
 * - Antigravity (AGY App / CLI / IDE)
 * - Magpie Library / MCP Router
 *
 * Tools exposed:
 * - live_compact_recall(ref_id, pattern?, start_line?, limit?)
 * - live_compact_status()
 * - live_compact_list(limit?)
 */

import { VERSION, SINGLE_FILE } from "../version.js";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "../core/config.js";
import { sanitizeSessionId, ShadowStore } from "../core/shadow.js";

const MAX_LIST_LIMIT = 50;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    name: "live_compact_recall",
    description:
      "Recall exact archived original text omitted by a live-compact checkpoint card. Supports regex filtering and line pagination so large outputs do not flood context again.",
    inputSchema: {
      type: "object",
      properties: {
        ref_id: {
          type: "string",
          description: "The reference ID shown in the live-compact checkpoint card (e.g. cut_xxx or agy_xxx).",
        },
        pattern: {
          type: "string",
          description: "Optional case-insensitive regular expression to filter matching lines.",
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "1-based starting line number when paginating (default: 1).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 400,
          description: "Maximum number of lines to return (default: 120, max: 400).",
        },
      },
      required: ["ref_id"],
    },
  },
  {
    name: "live_compact_status",
    description:
      "Inspect Live Compact access scope and statistics available to this session.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "live_compact_list",
    description: "List accessible backup metadata and reference IDs for live_compact_recall, newest first.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          default: 20,
          description: "Maximum number of backups to return.",
        },
      },
    },
  },
];

function formatJsonRpcResult(id: string | number | null, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function formatJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

/** Supplied by the embedding host, never by MCP tool arguments. */
export type McpAccess = { sessionKey: string } | { allSessions: true } | { cardAccess: true };

export function handleMcpRequest(req: JsonRpcRequest, store: ShadowStore, access?: McpAccess): string | null {
  const sessionKey = access && "sessionKey" in access ? access.sessionKey.trim() : undefined;
  const all = access && "allSessions" in access && access.allSessions;
  const cards = access && "cardAccess" in access && access.cardAccess;
  const id = req.id ?? null;
  const method = req.method || "";

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "initialize") {
    return formatJsonRpcResult(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "live-compact-mcp", version: VERSION },
    });
  }

  if (method === "ping") {
    return formatJsonRpcResult(id, {});
  }

  if (method === "tools/list") {
    const tools = all || sessionKey ? TOOL_DEFINITIONS : TOOL_DEFINITIONS.filter(t =>
      t.name === "live_compact_status" || (cards && t.name === "live_compact_recall"));
    return formatJsonRpcResult(id, { tools });
  }

  if (method === "tools/call") {
    const params = req.params ?? {};
    const name = String(params.name || "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    if (name === "live_compact_recall") {
      const refId = String(args.ref_id || "");
      const pattern = typeof args.pattern === "string" && args.pattern.trim() ? args.pattern : undefined;
      const startLine = typeof args.start_line === "number" ? args.start_line : undefined;
      const limit = typeof args.limit === "number" ? args.limit : undefined;

      // A non-session-aware host may explicitly opt into bearer references.
      // Never admit the old short IDs in this mode.
      if (!all && !sessionKey && !(cards && /^(?:cut|agy)_[a-z0-9]+_[a-f0-9]{32}$/.test(refId))) {
        return formatJsonRpcResult(id, { isError: true, content: [{ type: "text", text: "No access to this session." }] });
      }
      const res = store.recall({ refId, sessionKey, pattern, startLine, limit });
      if (!res.ok) {
        return formatJsonRpcResult(id, {
          isError: true,
          content: [{ type: "text", text: `[live_compact_recall:${res.status}] ${res.message || "not found"}` }],
        });
      }

      const header = `[live_compact_recall ref_id=${res.refId} lines=${res.returnedLines}/${res.totalLines} start=${res.startLine}]`;
      return formatJsonRpcResult(id, {
        content: [{ type: "text", text: `${header}\n${res.content || ""}` }],
      });
    }

    if (name === "live_compact_status") {
      if (!all && !sessionKey) {
        const scope = cards ? "card" : "unbound";
        const message = cards ? "Only new high-entropy card IDs can be queried."
          : "No trusted session binding. Archive access is disabled.";
        return formatJsonRpcResult(id, { content: [{ type: "text", text: JSON.stringify({ scope, message }) }] });
      }
      const stats = store.readStats();
      const ledgers = store.listLedgers()
        .filter(l => all || l.sessionKey === sessionKey).slice(0, 10).map((l) => ({
        sessionKey: sanitizeSessionId(l.sessionKey),
        protocol: l.protocol,
        cuts: l.cuts.length,
        savedTokens: l.cuts.reduce((acc, c) => acc + c.savedTokens, 0),
        updatedAt: l.updatedAt,
      }));
      const cacheHitRate =
        stats.totalInputTokens > 0
          ? `${((stats.totalCacheReadTokens / stats.totalInputTokens) * 100).toFixed(1)}%`
          : "N/A";

      return formatJsonRpcResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...(all ? { shadowDir: store.rootDir, cacheHitRate, stats } : {
                  scope: "session",
                }),
                recentSessions: ledgers,
              },
              null,
              2,
            ),
          },
        ],
      });
    }

    if (name === "live_compact_list") {
      if (!all && !sessionKey) {
        return formatJsonRpcResult(id, { isError: true, content: [{ type: "text", text: "No session bound." }] });
      }
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(args.limit)))
        : undefined;
      return formatJsonRpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(store.listRecentRefs(limit, sessionKey), null, 2) }],
      });
    }

    return formatJsonRpcError(id, -32601, `Unknown tool: ${name}`);
  }

  if (req.id === undefined) return null;
  return formatJsonRpcError(id, -32601, `Method not found: ${method}`);
}

export function startMcpStdioServer(): void {
  const cfg = resolveConfig();
  const store = new ShadowStore(cfg.shadowDir, cfg.shadowMaxBytes);

  const sessionKey = process.env.LIVE_COMPACT_SESSION_KEY?.trim();
  const access: McpAccess | undefined = sessionKey ? { sessionKey }
    : process.env.LIVE_COMPACT_MCP_CARD_ACCESS === "true" ? { cardAccess: true } : undefined;
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const response = handleMcpRequest(req, store, access);
      if (response) process.stdout.write(`${response}\n`);
    } catch {
      process.stdout.write(`${formatJsonRpcError(null, -32700, "Parse error")}\n`);
    }
  });
}

// Execute only when this exact module is invoked directly as CLI binary (never on library import)
function isDirectEntry(): boolean {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (!SINGLE_FILE && isDirectEntry()) {
  startMcpStdioServer();
}
