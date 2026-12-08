#!/usr/bin/env node
/**
 * Unified CLI for live-compact:
 *   live-compact start [--port 3426] [--upstream http://127.0.0.1:3425]
 *                      [--anthropic-upstream URL] [--openai-upstream URL] [--gemini-upstream URL]
 *   live-compact mcp
 *   live-compact stats [--json]
 *   live-compact recall <ref_id> [--pattern REGEX] [--start N] [--limit N]
 *   live-compact setup
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "./core/config.js";
import { ShadowStore } from "./core/shadow.js";
import { startMcpStdioServer } from "./mcp/server.js";
import { createLiveCompactProxy } from "./proxy/server.js";

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function packageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..");
}

function printHelp(): void {
  process.stdout.write(`live-compact — Prefix-cache-preserving Live Compact for Codex, Claude, AGY & Magpie

Usage:
  live-compact start [options]        Start standalone HTTP/SSE reverse proxy
  live-compact mcp                    Run MCP stdio server (live_compact_recall & live_compact_status)
  live-compact stats [--json]         Show compaction & prompt-cache statistics
  live-compact recall <ref_id>        Inspect backed-up original text from terminal
  live-compact setup                  Print copy-paste integration commands for Magpie & standalone clients

Proxy options:
  --host <addr>                       Bind address (default: 127.0.0.1)
  --port <num>                        Listen port (default: 3426)
  --upstream <url>                    Unified upstream (e.g. http://127.0.0.1:3425 for Magpie)
  --anthropic-upstream <url>          Upstream for /v1/messages
  --openai-upstream <url>             Upstream for /v1/responses, /backend-api/codex/responses, /v1/chat/completions
  --gemini-upstream <url>             Upstream for Gemini :generateContent / :streamGenerateContent
  --agents <csv>                      Compact only these agents (empty: all agents)
  --min-tokens <num>                  Minimum context tokens to start cutting (default: 20000)
  --keep-rounds <num>                 Recent completed tool rounds kept verbatim (default: 3)
  --engine <auto|cloud|local>         Cut policy mode (default: auto)
`);
}

async function cmdStart(flags: Record<string, string | boolean>): Promise<void> {
  const host = typeof flags.host === "string" ? flags.host : process.env.LIVE_COMPACT_HOST || "127.0.0.1";
  const port = Number(typeof flags.port === "string" ? flags.port : process.env.LIVE_COMPACT_PORT || "3426");
  const upstream = typeof flags.upstream === "string" ? flags.upstream : process.env.LIVE_COMPACT_UPSTREAM;
  const anthropicUpstream =
    typeof flags["anthropic-upstream"] === "string"
      ? flags["anthropic-upstream"]
      : process.env.LIVE_COMPACT_ANTHROPIC_UPSTREAM;
  const openaiUpstream =
    typeof flags["openai-upstream"] === "string"
      ? flags["openai-upstream"]
      : process.env.LIVE_COMPACT_OPENAI_UPSTREAM;
  const geminiUpstream =
    typeof flags["gemini-upstream"] === "string"
      ? flags["gemini-upstream"]
      : process.env.LIVE_COMPACT_GEMINI_UPSTREAM;

  const proxy = createLiveCompactProxy({
    host,
    port,
    upstream,
    anthropicUpstream,
    openaiUpstream,
    geminiUpstream,
    compactOptions: {
      agents: typeof flags.agents === "string" ? flags.agents : undefined,
      minTokens: typeof flags["min-tokens"] === "string" ? Number(flags["min-tokens"]) : undefined,
      keepRounds: typeof flags["keep-rounds"] === "string" ? Number(flags["keep-rounds"]) : undefined,
      engine: typeof flags.engine === "string" ? flags.engine : undefined,
    },
  });

  const bound = await proxy.listen();
  process.stdout.write(
    `live-compact-proxy listening on http://${bound.host}:${bound.port}\n` +
      `  shadow dir : ${proxy.engine.config.shadowDir}\n` +
      `  minTokens  : ${proxy.engine.config.minTokens} | keepRounds: ${proxy.engine.config.keepRounds} | engine: ${proxy.engine.config.engine}\n` +
      `  health     : http://${bound.host}:${bound.port}/_live_compact/health\n` +
      `  stats      : http://${bound.host}:${bound.port}/_live_compact/stats\n`,
  );

  const shutdown = () => {
    void proxy.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function cmdStats(flags: Record<string, string | boolean>): void {
  const cfg = resolveConfig();
  const store = new ShadowStore(cfg.shadowDir, cfg.shadowMaxBytes);
  const stats = store.readStats();
  const ledgers = store.listLedgers();

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ stats, sessions: ledgers.length }, null, 2)}\n`);
    return;
  }

  const hitRate =
    stats.totalInputTokens > 0
      ? `${((stats.totalCacheReadTokens / stats.totalInputTokens) * 100).toFixed(1)}%`
      : "N/A";

  process.stdout.write(
    `Live Compact Stats (${cfg.shadowDir})\n` +
      `  Requests       : ${stats.totalRequests} (${stats.modifiedRequests} compacted)\n` +
      `  New cuts       : ${stats.totalNewCuts} | Replayed cuts: ${stats.totalReplayedCuts}\n` +
      `  Saved tokens   : ${stats.totalSavedTokens.toLocaleString()}\n` +
      `  Rewrite tokens : ${stats.totalRewriteTokens.toLocaleString()}\n` +
      `  Compact time   : ${stats.totalCompactMs.toFixed(2)} ms\n` +
      `  Upstream input : ${stats.totalInputTokens.toLocaleString()} | Cache read: ${stats.totalCacheReadTokens.toLocaleString()} (${hitRate})\n` +
      `  Active ledgers : ${ledgers.length}\n`,
  );

  const agents = Object.entries(stats.byAgent);
  if (agents.length > 0) {
    process.stdout.write("\nBy Agent:\n");
    for (const [name, b] of agents) {
      const rate = b.inputTokens > 0 ? `${((b.cacheReadTokens / b.inputTokens) * 100).toFixed(1)}%` : "N/A";
      process.stdout.write(
        `  - ${name}: reqs=${b.requests}, cuts=${b.cuts}, saved=${b.savedTokens.toLocaleString()}, cache=${rate}\n`,
      );
    }
  }
}

function cmdRecall(positional: string[], flags: Record<string, string | boolean>): void {
  const refId = positional[0];
  if (!refId) {
    process.stderr.write("Usage: live-compact recall <ref_id> [--pattern REGEX] [--start N] [--limit N]\n");
    process.exit(1);
  }
  const cfg = resolveConfig();
  const store = new ShadowStore(cfg.shadowDir, cfg.shadowMaxBytes);
  const res = store.recall({
    refId,
    pattern: typeof flags.pattern === "string" ? flags.pattern : undefined,
    startLine: typeof flags.start === "string" ? Number(flags.start) : undefined,
    limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
  });
  if (!res.ok) {
    process.stderr.write(`[${res.status}] ${res.message || "recall failed"}\n`);
    process.exit(1);
  }
  process.stdout.write(`${res.content || ""}\n`);
}

function cmdSetup(): void {
  const root = packageRoot();
  process.stdout.write(`=== 1. Magpie 原生集成（推荐：覆盖 Codex / Codex Desktop / Claude / Claude Desktop / AGY 网关模式）===
magpie plugin add ${root}
# 可选：自定义参数
magpie plugin options live-compact '{"minTokens":20000,"keepRounds":3,"engine":"auto"}'

=== 2. 独立运行模式（不依赖 Magpie，或串联在 Magpie 之前）===
node ${root}/dist/cli.js start --port 3426 \\
  --anthropic-upstream https://api.anthropic.com \\
  --openai-upstream https://api.openai.com \\
  --gemini-upstream https://generativelanguage.googleapis.com
# 如串联到本机 Magpie：
# node ${root}/dist/cli.js start --port 3426 --upstream http://127.0.0.1:3425

# 客户端指向独立代理：
# - Claude Code / Claude Desktop (Code Tab): 设置 ANTHROPIC_BASE_URL=http://127.0.0.1:3426
# - Codex CLI / Codex Desktop: Codex 配置文件 中 openai_base_url="http://127.0.0.1:3426/backend-api/codex"
# - AGY CLI: GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:3426

=== 3. MCP Recall 服务（全 5 端共享，按需回查被压缩原文）===
# Claude Code:
claude mcp add live-compact -- node ${root}/dist/mcp/server.js
# Codex / Claude Desktop / AGY mcp_config.json:
{
  "mcpServers": {
    "live-compact": {
      "command": "node",
      "args": ["${root}/dist/mcp/server.js"]
    }
  }
}

=== 4. AGY 1P 模式（未走 Magpie/网关时的入口大输出压缩插件）===
# 将 ${root}/agy-plugin 链接或配置到 AGY 插件目录
`);
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseFlags(rest);

  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    printHelp();
    return;
  }

  switch (sub) {
    case "start":
    case "proxy":
      if (flags.help) {
        printHelp();
        break;
      }
      await cmdStart(flags);
      break;
    case "mcp":
      startMcpStdioServer();
      break;
    case "stats":
      cmdStats(flags);
      break;
    case "recall":
      cmdRecall(positional, flags);
      break;
    case "setup":
      cmdSetup();
      break;
    default:
      process.stderr.write(`Unknown command: ${sub}\n`);
      printHelp();
      process.exit(1);
  }
}

void main();
