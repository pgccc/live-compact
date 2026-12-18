#!/usr/bin/env node
/**
 * Unified CLI for live-compact:
 *   live-compact run <claude|codex|agy> [--no-mcp] [--upstream URL] [-- ...args]
 *   live-compact enable [all|claude|codex|agy] [--port 3426] [--no-service] [--dry-run]
 *   live-compact disable [all|claude|codex|agy] [--keep-service] [--dry-run]
 *   live-compact service <install|uninstall|status> [--port 3426] [--dry-run]
 *   live-compact start [--config proxy.json] [--port 3426] [--upstream URL] ...
 *   live-compact mcp
 *   live-compact agy-hook
 *   live-compact stats [--json]
 *   live-compact doctor [--json]
 *   live-compact recall <ref_id> [--pattern REGEX] [--start N] [--limit N]
 *   live-compact setup
 */

import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";
import { runAgyHookFromStdin } from "./adapters/agy-hook.js";
import { resolveConfig } from "./core/config.js";
import { periods, type Period } from "./core/history.js";
import { formatCount, formatRate, summarizeStats } from "./core/statistics.js";
import { ShadowStore } from "./core/shadow.js";
import { modelLabel } from "./core/tokens.js";
import { parseCatalog } from "./proxy/prices.js";
import { startMcpStdioServer } from "./mcp/server.js";
import {
  disableClient,
  enableClient,
  listEnabledClients,
  readProxyConfig,
  resolveClientPaths,
  writeProxyConfig,
  type ManagedClient,
} from "./ops/clients.js";
import { SINGLE_FILE, VERSION } from "./version.js";
import { runtimeNode, setupCodex } from "./ops/installer.js";
import { runWrappedClient } from "./ops/runner.js";
import {
  getServiceStatus,
  installService,
  resolveServicePaths,
  restoreServiceSnapshot,
  snapshotServiceState,
  type ServiceSnapshot,
  uninstallService,
  waitForLiveCompactHealth,
} from "./ops/service.js";

const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "uninstall",
  "no-service",
  "keep-service",
  "no-mcp",
  "auto-recall",
  "no-adaptive",
  "no-predictive",
  "apply",
  "json",
  "help",
]);

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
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

function cliEntryPath(): string {
  return fileURLToPath(import.meta.url);
}

function packageRoot(): string {
  return resolve(dirname(cliEntryPath()), "..");
}

function parseClientTargets(positional: string[], homeDir = homedir()): ManagedClient[] {
  if (positional.length === 0 || (positional.length === 1 && positional[0] === "all")) {
    // Auto-detect installed clients when "all" or omitted
    const detected: ManagedClient[] = [];
    if (existsSync(join(homeDir, ".codex"))) detected.push("codex");
    if (existsSync(join(homeDir, ".claude"))) detected.push("claude");
    if (existsSync(join(homeDir, ".gemini", "antigravity"))) detected.push("agy");
    return detected;
  }
  const out: ManagedClient[] = [];
  for (const raw of positional) {
    const c = raw.trim().toLowerCase();
    if (c === "claude" || c === "codex" || c === "agy") {
      if (!out.includes(c)) out.push(c);
    } else {
      process.stderr.write(`Unknown client target: ${raw} (expected: claude, codex, agy, or all)\n`);
      process.exit(1);
    }
  }
  return out;
}

function printHelp(): void {
  process.stdout.write(`live-compact — Prefix-cache-preserving Live Compact for Codex, Claude, AGY & Magpie

Quick Start (No Magpie required):
  live-compact init [--dry-run]                   Install persistent Codex integration for this user
  live-compact status [--period today|7d|30d] [--json]  Show compression totals, trends and service health
  live-compact uninstall [--dry-run]              Remove the Codex integration created by init
  live-compact run <claude|codex|agy> [args...]   Zero-config wrapper (ephemeral proxy, zero config edits)
  live-compact enable [all|codex|claude|agy]      Install auto-start daemon + safe snapshot-backed client setup
  live-compact disable [all|codex|claude|agy]     Stop daemon + restore original client configs byte-for-byte

All Commands:
  live-compact run <client> [--no-mcp] [--upstream URL] [-- <client args...>]
  live-compact enable [targets...] [--port 3426] [--no-service] [--dry-run]
  live-compact disable [targets...] [--keep-service] [--dry-run]
  live-compact service <install|uninstall|status> [--port 3426] [--dry-run]
  live-compact start [options]                    Start standalone HTTP/SSE reverse proxy in foreground
  live-compact mcp                                Run MCP stdio server (recall, status & backup list)
  live-compact agy-hook                           Run Antigravity PostToolUse ingress hook (stdin/stdout JSON)
  live-compact stats [--json]                     Show compaction, automatic recall, cache stats and storage
  live-compact cleanup [--days N] [--apply] [--json] Preview expired data, --apply removes it (default 30 days)
  live-compact list [--limit N] [--json]           Inspect recent backup references across sessions
  live-compact doctor [--json] [--model ID]       Check runtime, storage, Magpie prices & client paths
  live-compact recall <ref_id>                    Inspect backed-up original text from terminal
  live-compact setup [targets...]                 Preview detected clients and print integration commands

Proxy options (for \`start\`):
  --config <path>                     Load proxy settings JSON (default used by background service)
  --host <addr>                       Bind address (default: 127.0.0.1)
  --port <num>                        Listen port (default: 3426)
  --upstream <url>                    Unified upstream (e.g. http://127.0.0.1:3425 for Magpie)
  --anthropic-upstream <url>          Upstream for /v1/messages
  --openai-upstream <url>             Upstream for /v1/responses, /backend-api/codex/responses, /v1/chat/completions
  --gemini-upstream <url>             Upstream for Gemini :generateContent / :streamGenerateContent
  --agents <csv>                      Compact only these agents (empty: all agents)
  --context-window <num>              Override model context capacity (fallback: 128000)
  --min-tokens <num>                  Minimum context tokens to start cutting (default: 20000)
  --keep-rounds <num>                 Minimum recent tool rounds (dynamic protection: 5–15)
  --no-predictive                     Use fixed window pressure thresholds
  --no-adaptive                       Disable automatic Responses pricing and cache feedback
  --auto-recall                       Insert matching historical tool evidence on Responses turns
  --output-price-ratio <number>       Output / uncached input price (default: 4)
  --recall-output-tokens <number>     Reserve output including reasoning per cut (default: 256)
  --cache-read-ratio <0..1>           Gate cloud cuts on cached / uncached input price (also for run)
  --cache-payback-requests <num>      Payback window including current request (default: 6)
  --engine <auto|cloud|local>         Cut policy mode (default: auto)
`);
}

function validCostFlag(flag: string, raw: unknown): boolean {
  const n = Number(raw);
  const ratio = flag === "--cache-read-ratio";
  if (typeof raw === "string" && raw.trim() &&
      (ratio ? n >= 0 && n <= 1 : Number.isSafeInteger(n) && n >= 1)) return true;
  process.stderr.write(`Expected ${flag} to be ${ratio ? "between 0 and 1" : "a positive integer"}.\n`);
  process.exitCode = 1;
  return false;
}

async function cmdRun(rest: string[]): Promise<void> {
  const clientRaw = rest[0]?.trim().toLowerCase();
  if (!clientRaw || clientRaw === "-h" || clientRaw === "--help") {
    process.stdout.write(
      "Usage: live-compact run <claude|codex|agy> [--no-mcp] [--no-predictive] [--upstream URL] [--min-tokens N] [-- <client args...>]\n",
    );
    return;
  }
  if (clientRaw !== "claude" && clientRaw !== "codex" && clientRaw !== "agy") {
    process.stderr.write(`Unknown client: ${clientRaw} (expected: claude, codex, or agy)\n`);
    process.exit(1);
  }

  let noMcp = false;
  let upstreamOverride: string | undefined;
  let contextWindow: number | undefined;
  let minTokens: number | undefined;
  let keepRounds: number | undefined;
  let predictive: boolean | undefined;
  let adaptive: boolean | undefined;
  let autoRecall: boolean | undefined;
  let outputPriceRatio: string | undefined;
  let recallOutputTokens: string | undefined;
  let cacheReadRatio: number | undefined;
  let cachePaybackRequests: number | undefined;
  let engine: string | undefined;
  const clientArgs: string[] = [];

  for (let i = 1; i < rest.length; i += 1) {
    const tok = rest[i]!;
    if (tok === "--") {
      clientArgs.push(...rest.slice(i + 1));
      break;
    }
    if (tok === "--no-mcp") {
      noMcp = true;
    } else if (tok === "--upstream" && rest[i + 1]) {
      upstreamOverride = rest[++i];
    } else if (tok === "--context-window" && rest[i + 1]) {
      contextWindow = Number(rest[++i]);
    } else if (tok === "--min-tokens" && rest[i + 1]) {
      minTokens = Number(rest[++i]);
    } else if (tok === "--keep-rounds" && rest[i + 1]) {
      keepRounds = Number(rest[++i]);
    } else if (tok === "--no-predictive") {
      predictive = false;
    } else if (tok === "--no-adaptive") {
      adaptive = false;
    } else if (tok === "--auto-recall") {
      autoRecall = true;
    } else if (tok === "--output-price-ratio" || tok === "--recall-output-tokens") {
      const raw = rest[++i] ?? "";
      if (tok === "--output-price-ratio") outputPriceRatio = raw;
      else recallOutputTokens = raw;
    } else if (tok === "--cache-read-ratio" || tok === "--cache-payback-requests") {
      const raw = rest[++i];
      if (!validCostFlag(tok, raw)) return;
      if (tok === "--cache-read-ratio") cacheReadRatio = Number(raw);
      else cachePaybackRequests = Number(raw);
    } else if (tok === "--engine" && rest[i + 1]) {
      engine = rest[++i];
    } else {
      // First unrecognized flag/positional starts the wrapped client's own argv
      clientArgs.push(...rest.slice(i));
      break;
    }
  }

  try {
    const code = await runWrappedClient({
      client: clientRaw,
      clientArgs,
      cliEntryPath: cliEntryPath(),
      noMcp,
      upstreamOverride,
      compactOptions: { predictive, contextWindow, minTokens, keepRounds, engine, adaptive, cacheReadRatio, cachePaybackRequests, autoRecall, outputPriceRatio, recallOutputTokens },
    });
    process.exit(code);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`live-compact run ${clientRaw} failed: ${msg}\n`);
    process.exit(1);
  }
}

async function cmdEnable(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const dryRun = Boolean(flags["dry-run"]);
  const noService = Boolean(flags["no-service"]);
  const cfg = resolveConfig();
  const paths = resolveClientPaths({ shadowDir: cfg.shadowDir, cliEntryPath: cliEntryPath(), nodePath: runtimeNode() });
  const targets = parseClientTargets(positional, paths.homeDir);
  if (!targets.length) {
    process.stderr.write("No client configuration directories detected. Specify a client, e.g. live-compact enable codex --dry-run\n");
    process.exitCode = 1;
    return;
  }
  const acquireEnableLock = (lockPath: string): (() => void) => {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    const tryLock = (): number => openSync(lockPath, "wx", 0o600);
    let fd: number;
    try {
      fd = tryLock();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      // Check if holding PID is stale
      let stale = false;
      try {
        const pid = Number(readFileSync(lockPath, "utf8").trim());
        if (!Number.isInteger(pid) || pid <= 0) {
          stale = true;
        } else {
          try {
            process.kill(pid, 0);
          } catch (kerr) {
            if ((kerr as NodeJS.ErrnoException).code === "ESRCH") stale = true;
          }
        }
      } catch {
        stale = true;
      }
      if (!stale) {
        throw new Error(`Another live-compact enable command is already running (${lockPath})`);
      }
      try { unlinkSync(lockPath); } catch {}
      fd = tryLock();
    }
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    return () => {
      try { unlinkSync(lockPath); } catch {}
    };
  };

  const releaseLock = dryRun ? () => {} : acquireEnableLock(join(paths.shadowDir, "enable.lock"));
  try {
    const snapshotFile = (filePath: string): { path: string; existed: boolean; bytes: Buffer | null; mode: number; skip: boolean } => {
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { path: filePath, existed: false, bytes: null, mode: 0o600, skip: false };
        }
        return { path: filePath, existed: true, bytes: null, mode: 0o600, skip: true };
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        return { path: filePath, existed: true, bytes: null, mode: 0o600, skip: true };
      }
      try {
        return { path: filePath, existed: true, bytes: readFileSync(filePath), mode: st.mode & 0o777, skip: false };
      } catch {
        return { path: filePath, existed: true, bytes: null, mode: st.mode & 0o777, skip: true };
      }
    };

    const restoreFile = (snap: { path: string; existed: boolean; bytes: Buffer | null; mode: number; skip: boolean }): void => {
      if (snap.skip) return;
      if (snap.existed && snap.bytes !== null) {
        writeFileSync(snap.path, snap.bytes, { mode: snap.mode || 0o600 });
      } else if (!snap.existed && existsSync(snap.path)) {
        const st = lstatSync(snap.path);
        if (!st.isSymbolicLink() && st.isFile()) unlinkSync(snap.path);
      }
    };

    const proxySnap = snapshotFile(paths.proxyConfigPath);
    const stateSnap = snapshotFile(paths.stateFilePath);
    const existingProxyCfg = readProxyConfig(paths.proxyConfigPath);
    const host = typeof flags.host === "string" ? flags.host : existingProxyCfg.host || "127.0.0.1";
    const port = typeof flags.port === "string" ? Number(flags.port) : existingProxyCfg.port || 3426;

    const clientFileSnaps: Array<{ path: string; existed: boolean; bytes: Buffer | null; mode: number; skip: boolean }> = [];
    let agyDirExistedBefore = false;
    let agyTouched = false;
    if (!dryRun) {
      for (const client of targets) {
        if (client === "claude") {
          clientFileSnaps.push(snapshotFile(paths.claudeSettingsPath));
        } else if (client === "codex") {
          clientFileSnaps.push(snapshotFile(paths.codexConfigPath));
        } else if (client === "agy") {
          let agyIsSafeDir = false;
          try {
            const st = lstatSync(paths.agyPluginDir);
            agyDirExistedBefore = true;
            agyIsSafeDir = st.isDirectory() && !st.isSymbolicLink();
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              agyDirExistedBefore = false;
              agyIsSafeDir = true;
            }
          }
          if (agyIsSafeDir) {
            agyTouched = true;
            for (const fname of ["plugin.json", "hooks.json", "mcp_config.json"]) {
              clientFileSnaps.push(snapshotFile(join(paths.agyPluginDir, fname)));
            }
          }
        }
      }
    }

    const svcPaths = resolveServicePaths({ shadowDir: cfg.shadowDir, cliEntryPath: cliEntryPath(), nodePath: runtimeNode() });
    let serviceSnap: ServiceSnapshot | null = null;
    let serviceMutated = false;

    const rollbackAll = (): void => {
      for (const snap of clientFileSnaps) {
        try {
          restoreFile(snap);
        } catch (err) {
          process.stderr.write(
            `[rollback-err] ${snap.path}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
      if (agyTouched && !agyDirExistedBefore && existsSync(paths.agyPluginDir)) {
        try {
          const st = lstatSync(paths.agyPluginDir);
          if (st.isDirectory() && !st.isSymbolicLink() && readdirSync(paths.agyPluginDir).length === 0) {
            rmdirSync(paths.agyPluginDir);
          }
        } catch {}
      }
      for (const [label, snap] of [
        ["enable-state.json", stateSnap],
        ["proxy.json", proxySnap],
      ] as const) {
        try {
          restoreFile(snap);
        } catch (err) {
          process.stderr.write(
            `[rollback-err] ${label}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
      if (serviceMutated && serviceSnap) {
        try {
          const svcRb = restoreServiceSnapshot(svcPaths, serviceSnap);
          process.stderr.write(`[rollback] service: ${svcRb.message}\n`);
        } catch (err) {
          process.stderr.write(
            `[rollback-err] service: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    };

    let needsProxyService = false;
    try {
      for (const client of targets) {
        const res = enableClient(client, paths, { host, port, dryRun });
        process.stdout.write(`[${res.ok ? "ok" : "err"}] ${res.client}: ${res.message}\n`);
        if (!res.ok) {
          if (!dryRun) rollbackAll();
          releaseLock();
          process.exit(1);
        }
        if (client === "claude" || client === "codex") {
          needsProxyService = true;
        }
      }
    } catch (error) {
      process.stderr.write(
        `[err] enable aborted: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      if (!dryRun) rollbackAll();
      releaseLock();
      process.exit(1);
    }

    if (needsProxyService && !noService) {
      let svcOk = false;
      let svcMsg = "";
      try {
        if (!dryRun) {
          serviceSnap = snapshotServiceState(svcPaths);
          serviceMutated = true;
        }
        const svcRes = installService(svcPaths, { dryRun });
        svcOk = svcRes.ok;
        svcMsg = svcRes.message;
        if (svcOk && !dryRun) {
          const healthy = await waitForLiveCompactHealth(host, port, 3000);
          if (!healthy) {
            svcOk = false;
            svcMsg = `Service started, but health check failed on http://${host}:${port}/_live_compact/health`;
          }
        }
      } catch (error) {
        svcOk = false;
        svcMsg = error instanceof Error ? error.message : String(error);
      }
      process.stdout.write(`[${svcOk ? "ok" : "err"}] service: ${svcMsg}\n`);
      if (!svcOk) {
        if (!dryRun) rollbackAll();
        process.exitCode = 1;
        return;
      }
    }
  } finally {
    releaseLock();
  }
}

async function cmdDisable(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const dryRun = Boolean(flags["dry-run"]);
  const keepService = Boolean(flags["keep-service"]);
  const cfg = resolveConfig();
  const paths = resolveClientPaths({ shadowDir: cfg.shadowDir, cliEntryPath: cliEntryPath(), nodePath: runtimeNode() });

  const targets: ManagedClient[] =
    positional.length === 0 || (positional.length === 1 && positional[0] === "all")
      ? listEnabledClients(paths)
      : parseClientTargets(positional, paths.homeDir);

  let failed = false;
  if (targets.length === 0) {
    process.stdout.write("No clients are currently enabled via live-compact.\n");
  } else {
    for (const client of targets) {
      const res = disableClient(client, paths, { dryRun });
      if (!res.ok) failed = true;
      process.stdout.write(`[${res.ok ? "ok" : "err"}] ${res.client}: ${res.message}\n`);
    }
  }

  if (failed) {
    process.exitCode = 1;
    return;
  }
  const remainingProxyClients = listEnabledClients(paths).filter(
    (c) => c === "claude" || c === "codex",
  );
  if (!keepService && (remainingProxyClients.length === 0 || positional.length === 0 || positional.includes("all"))) {
    const svcPaths = resolveServicePaths({ shadowDir: cfg.shadowDir, cliEntryPath: cliEntryPath(), nodePath: runtimeNode() });
    const svcRes = uninstallService(svcPaths, { dryRun });
    if (!svcRes.ok) process.exitCode = 1;
    process.stdout.write(`[${svcRes.ok ? "ok" : "warn"}] service: ${svcRes.message}\n`);
  }
}

function compressionStatus(period?: Period) {
  const cfg = resolveConfig();
  const dsh = resolve(process.env.DSH_HOME || join(homedir(), ".dsh"), "dsh-live-compact-pro");
  const local = resolve(cfg.shadowDir);
  const sources = { dsh, default: local };
  return (["dsh", "default"] as const).flatMap(source => {
    const dir = sources[source];
    if (source === "default" && dir === dsh) return [];
    if (!existsSync(join(dir, "stats.json"))) return [];
    let stats;
    try {
      stats = summarizeStats(new ShadowStore(dir, cfg.shadowMaxBytes).readStats(true), source);
      if (period) stats.periods = stats.periods.filter(item => item.period === period);
    } catch {
      stats = null;
    }
    return [{ source, dir, stats }];
  });
}

function sparkline(values: number[]) {
  const peak = Math.max(...values);
  const levels = "▁▂▃▄▅▆▇█";
  return values.map(n => n ? levels[Math.ceil(n * levels.length / peak) - 1] : "·").join("");
}

function printTrends(stats: ReturnType<typeof summarizeStats>, detail: boolean) {
  if (!stats.trackingSince) {
    console.log("  Trends          : No dated statistics yet. Tracking starts with the updated plugin or CLI.");
    return;
  }
  const labels = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };
  const row = (label: string, batches: number, tokens: number) =>
    `    ${label.padEnd(13)} ${formatCount(batches).padStart(6)} ${batches === 1 ? "batch  " : "batches"}  ${formatCount(tokens).padStart(12)} saved tokens`;
  console.log(`  Trends          : Local time, tracking since ${stats.trackingSince.replace("T", " ")}`);
  for (const { period, batches, savedTokens, points } of stats.periods) {
    console.log(row(labels[period], batches, savedTokens));
    if (!detail && period !== "30d") continue;
    if (points.length > 1) {
      console.log(`    Batches       ${sparkline(points.map(p => p.batches))}  (${period === "today" ? "hourly" : "daily"})`);
      console.log(`    Saved tokens  ${sparkline(points.map(p => p.savedTokens))}`);
    }
    if (detail) for (const p of points) {
      const time = period === "today" ? p.time.slice(11) + ":00" : p.time;
      console.log(row(time, p.batches, p.savedTokens));
    }
  }
}

function printModels(rows: ReturnType<typeof summarizeStats>["models"], period = "all time") {
  if (!rows.length) return;
  console.log(`  By model (${period})`);
  for (const { model, batches, savedTokens } of rows) {
    console.log(`    ${model ?? "Unattributed"}  ${formatCount(batches)} ${batches === 1 ? "batch" : "batches"}  ${formatCount(savedTokens)} saved tokens`);
  }
}

function printCompression(reports: ReturnType<typeof compressionStatus>) {
  if (!reports.length) console.log("Live Compact · No local or DSH statistics recorded yet.\n");
  for (const { source, dir, stats } of reports) {
    console.log(`Live Compact · ${source === "dsh" ? "DSH" : "Default"} (${dir})`);
    if (!stats) {
      console.log("  Unable to read stats.json.\n");
      continue;
    }
    const m = stats.measured;
    const sample = m.batches
      ? `${formatCount(m.originalTokens)} → ${formatCount(m.cardTokens)} tokens across ${formatCount(m.batches)} measured batches`
      : "requires a batch measured by the updated plugin or CLI";
    const scope = source === "dsh" ? "batches" : "tracked batches";
    console.log(`  Compactions     : ${formatCount(stats.batches)} ${scope} | ${formatCount(stats.cards)} cards`);
    console.log(`  Saved tokens    : ${formatCount(stats.savedTokens)} (estimated)`);
    console.log(`  Compression rate: ${formatRate(stats.compressionRate)} (${sample})`);
    console.log(`  Trigger rate    : ${formatRate(stats.triggerRate)} (${formatCount(stats.triggered)}/${formatCount(stats.tracked)} tracked steps)`);
    console.log(`  Cache read      : ${formatRate(stats.cacheReadRate)}`);
    const selected = stats.periods.length === 1 ? stats.periods[0] : undefined;
    printTrends(stats, !!selected);
    printModels(selected?.models ?? stats.models, selected?.period);
    if (stats.updatedAt) console.log(`  Last updated    : ${stats.updatedAt}`);
    console.log();
  }
}

async function cmdService(positional: string[], flags: Record<string, string | boolean>, reports?: ReturnType<typeof compressionStatus>): Promise<void> {
  const action = positional[0]?.toLowerCase();
  const dryRun = Boolean(flags["dry-run"]);
  const port = typeof flags.port === "string" ? Number(flags.port) : undefined;
  const cfg = resolveConfig();
  const svcPaths = resolveServicePaths({ shadowDir: cfg.shadowDir, cliEntryPath: cliEntryPath(), nodePath: runtimeNode() });

  if (!action || action === "status") {
    const status = await getServiceStatus(svcPaths, port);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ...status, compression: reports }, null, 2)}\n`);
    } else {
      if (reports) printCompression(reports);
      process.stdout.write(
        `Service (${status.platform}): ${status.installed ? "installed" : "not installed"}\n` +
          `  path   : ${status.servicePath || "(unsupported platform)"}\n` +
          `  health : ${status.healthy ? `OK (${status.healthUrl})` : `unreachable (${status.healthUrl})`}\n` +
          `  config : ${status.proxyConfigExists ? svcPaths.proxyConfigPath : "not created"}\n`,
      );
    }
    return;
  }

  if (action === "install" || action === "restart") {
    if (!existsSync(svcPaths.proxyConfigPath) && !dryRun) {
      writeProxyConfig(svcPaths.proxyConfigPath, { version: 1, host: "127.0.0.1", port: port ?? 3426 });
    }
    const res = installService(svcPaths, { dryRun });
    process.stdout.write(`${res.message}\n`);
    if (dryRun && res.content) process.stdout.write(`\n${res.content}`);
    if (!res.ok) process.exit(1);
    return;
  }

  if (action === "uninstall") {
    const res = uninstallService(svcPaths, { dryRun });
    process.stdout.write(`${res.message}\n`);
    if (!res.ok) process.exit(1);
    return;
  }

  process.stderr.write(`Unknown service action: ${action} (expected: install, uninstall, restart, status)\n`);
  process.exit(1);
}

async function cmdStart(flags: Record<string, string | boolean>): Promise<void> {
  for (const key of ["cache-read-ratio", "cache-payback-requests"]) {
    if (flags[key] !== undefined && !validCostFlag("--" + key, flags[key])) return;
  }
  const { createLiveCompactProxy } = await import("./proxy/server.js");
  const fileCfg =
    typeof flags.config === "string" ? readProxyConfig(resolve(flags.config)) : undefined;

  const host =
    typeof flags.host === "string"
      ? flags.host
      : process.env.LIVE_COMPACT_HOST || fileCfg?.host || "127.0.0.1";
  const port = Number(
    typeof flags.port === "string"
      ? flags.port
      : process.env.LIVE_COMPACT_PORT || String(fileCfg?.port ?? 3426),
  );
  const upstream =
    typeof flags.upstream === "string"
      ? flags.upstream
      : process.env.LIVE_COMPACT_UPSTREAM || fileCfg?.upstream;
  const anthropicUpstream =
    typeof flags["anthropic-upstream"] === "string"
      ? flags["anthropic-upstream"]
      : process.env.LIVE_COMPACT_ANTHROPIC_UPSTREAM || fileCfg?.anthropicUpstream;
  const codexUpstream =
    typeof flags["codex-upstream"] === "string"
      ? flags["codex-upstream"]
      : process.env.LIVE_COMPACT_CODEX_UPSTREAM || fileCfg?.codexUpstream;
  const openaiUpstream =
    typeof flags["openai-upstream"] === "string"
      ? flags["openai-upstream"]
      : process.env.LIVE_COMPACT_OPENAI_UPSTREAM || fileCfg?.openaiUpstream;
  const geminiUpstream =
    typeof flags["gemini-upstream"] === "string"
      ? flags["gemini-upstream"]
      : process.env.LIVE_COMPACT_GEMINI_UPSTREAM || fileCfg?.geminiUpstream;

  const proxy = createLiveCompactProxy({
    host,
    port,
    upstream,
    anthropicUpstream,
    codexUpstream,
    openaiUpstream,
    geminiUpstream,
    compactOptions: {
      agents: typeof flags.agents === "string" ? flags.agents : fileCfg?.agents,
      continuity: fileCfg?.continuity,
      predictive: flags["no-predictive"] ? false : fileCfg?.predictive,
      batchMinSavings: fileCfg?.batchMinSavings,
      cooldownSteps: fileCfg?.cooldownSteps,
      contextWindow: flags["context-window"] ?? fileCfg?.contextWindow,
      minTokens:
        typeof flags["min-tokens"] === "string" ? Number(flags["min-tokens"]) : fileCfg?.minTokens,
      keepRounds:
        typeof flags["keep-rounds"] === "string"
          ? Number(flags["keep-rounds"])
          : fileCfg?.keepRounds,
      engine: typeof flags.engine === "string" ? flags.engine : fileCfg?.engine,
      adaptive: flags["no-adaptive"] ? false : fileCfg?.adaptive,
      autoRecall: flags["auto-recall"] ?? fileCfg?.autoRecall,
      outputPriceRatio: flags["output-price-ratio"] ?? fileCfg?.outputPriceRatio,
      recallOutputTokens: flags["recall-output-tokens"] ?? fileCfg?.recallOutputTokens,
      cacheReadRatio: flags["cache-read-ratio"] ?? fileCfg?.cacheReadRatio,
      cachePaybackRequests: flags["cache-payback-requests"] ?? fileCfg?.cachePaybackRequests,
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

async function cmdDoctor(flags: Record<string, string | boolean>): Promise<void> {
  const { shadowDir } = resolveConfig();
  let shadowStat;
  try {
    shadowStat = lstatSync(shadowDir, { throwIfNoEntry: false });
  } catch {
    // The directory may be inaccessible to the current user.
  }
  const mode = shadowStat && process.platform !== "win32" ? shadowStat.mode & 0o7777 : null;
  const shadow = {
    path: shadowDir,
    exists: shadowStat !== undefined,
    isDirectory: shadowStat?.isDirectory() ?? false,
    mode: mode === null ? null : mode.toString(8).padStart(4, "0"),
    privateMode: mode === null ? null : shadowStat?.isDirectory() === true && mode === 0o700,
  };
  const paths = {
    codex: [".codex", "config.toml"],
    claude: [".claude", "settings.json"],
    antigravity: [".gemini", "antigravity"],
  };
  const home = homedir();
  const clients = Object.fromEntries(
    Object.entries(paths).map(([client, parts]) => {
      const path = join(home, ...parts);
      return [client, { path, exists: existsSync(path) }];
    }),
  );

  const url = "http://127.0.0.1:3425/v1/models";
  let httpStatus: number | null = null;
  const model = typeof flags.model === "string" ? flags.model : undefined;
  let pricedModels = 0;
  let ratios: { cacheReadRatio: number; outputPriceRatio: number } | undefined;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(500), redirect: "manual" });
    httpStatus = response.status;
    if (response.ok) {
      const entries = parseCatalog(await response.json());
      pricedModels = entries.size;
      const rate = model && entries.get(model);
      if (rate) ratios = { cacheReadRatio: rate.cached / rate.input, outputPriceRatio: rate.output / rate.input };
    } else {
      await response.body?.cancel();
    }
  } catch {
    // Magpie is optional. Any HTTP response confirms reachability.
  }
  const magpie = { url, reachable: httpStatus !== null, httpStatus, pricedModels, model: model && modelLabel(model), ratios };
  const node = {
    version: process.version,
    zstdDecompressSync: typeof zlib.zstdDecompressSync === "function",
  };

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ node, shadow, magpie, clients }, null, 2)}\n`);
    return;
  }

  const shadowStatus = !shadow.exists
    ? "missing or inaccessible"
    : !shadow.isDirectory
      ? "not a directory"
      : shadow.mode === null
        ? "present"
        : shadow.privateMode
          ? "0700"
          : `${shadow.mode}, expected 0700`;
  process.stdout.write(
    `Node ${node.version} (zstdDecompressSync: ${node.zstdDecompressSync ? "available" : "unavailable"})\n` +
      `Shadow directory: ${shadow.path} (${shadowStatus})\n` +
      `Magpie: ${magpie.url} (${magpie.reachable ? `HTTP ${magpie.httpStatus}` : "unreachable"})\n` +
      `Models with pricing: ${pricedModels}\n` +
      (model ? `Selected model: ${magpie.model} (${ratios ? "cache/input=" + ratios.cacheReadRatio +
        ", output/input=" + ratios.outputPriceRatio : "no exact price match"})\n` : "") +
      Object.entries(clients)
        .map(([client, { path, exists }]) => `${client}: ${path} (${exists ? "present" : "missing"})\n`)
        .join(""),
  );
}

function positiveInteger(flag: string, value: string | boolean | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw Error("Expected --" + flag + " to be a positive integer");
  }
  return Number(value);
}

function cmdArchives(sub: "cleanup" | "list", flags: Record<string, string | boolean>): void {
  const cfg = resolveConfig();
  const store = new ShadowStore(cfg.shadowDir, cfg.shadowMaxBytes);
  if (sub === "list") {
    const refs = store.listRecentRefs(positiveInteger("limit", flags.limit, 20));
    if (flags.json) console.log(JSON.stringify(refs, null, 2));
    else for (const ref of refs) console.log(ref.createdAt, ref.refId, ref.protocol ?? "-", ref.bytes, "bytes");
    return;
  }
  const apply = flags.apply === true;
  const report = store.cleanup({ days: positiveInteger("days", flags.days, 30), apply });
  if (flags.json) console.log(JSON.stringify({ apply, ...report }, null, 2));
  else {
    console.log(apply ? "Cleanup completed" : "Preview only. Pass --apply to remove expired archives.");
    console.log("Retention (days)", report.days, "| Expired ledgers", report.expiredLedgers,
      "| Reclaimable archives", report.reclaimableFiles, "| Bytes", report.reclaimableBytes);
    if (apply) console.log("Removed ledgers", report.removedLedgers, "| Archives", report.removedFiles, "| Bytes", report.removedBytes);
  }
}

function cmdStats(flags: Record<string, string | boolean>): void {
  const cfg = resolveConfig();
  const store = new ShadowStore(cfg.shadowDir, cfg.shadowMaxBytes);
  const stats = store.readStats();
  const storage = store.cleanup();

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ stats, sessions: storage.activeLedgers + storage.expiredLedgers, storage }, null, 2)}\n`);
    return;
  }

  const summary = summarizeStats(stats, "default");
  const a = stats.activity;
  const frequency = (n: number, rate: number | null) =>
    rate === null ? "N/A" : `${formatCount(n)}/${formatCount(a.requests)} (${(rate * 100).toFixed(1)}%)`;
  const hitRate =
    stats.totalInputTokens > 0
      ? `${((stats.totalCacheReadTokens / stats.totalInputTokens) * 100).toFixed(1)}%`
      : "N/A";

  process.stdout.write(
    `Live Compact Stats (${cfg.shadowDir})\n` +
      `  Requests       : ${formatCount(stats.totalRequests)} (${formatCount(stats.modifiedRequests)} modified)\n` +
      `  New compaction : ${frequency(a.compactedRequests, a.triggerRate)} tracked requests\n` +
      `  Auto recall    : ${frequency(a.recallRequests, a.recallRate)} tracked requests | Inserted tokens (est.): ${formatCount(a.recallTokens)}\n` +
      `  New cuts       : ${formatCount(stats.totalNewCuts)} | Replayed cuts: ${formatCount(stats.totalReplayedCuts)}\n` +
      `  Compression    : ${formatRate(summary.compressionRate)} (${formatCount(summary.measured.batches)} measured batches)\n` +
      `  Saved tokens   : ${formatCount(stats.totalSavedTokens)}\n` +
      `  Rewrite tokens : ${formatCount(stats.totalRewriteTokens)}\n` +
      `  Compact time   : ${stats.totalCompactMs.toFixed(2)} ms\n` +
      `  Upstream input : ${formatCount(stats.totalInputTokens)} | Cache read: ${formatCount(stats.totalCacheReadTokens)} (${hitRate})\n` +
      "  Active ledgers : " + formatCount(storage.activeLedgers) + " | Expired: " + formatCount(storage.expiredLedgers) + "\n" +
      "  Archive bytes  : " + formatCount(storage.bytes) + " / " + formatCount(storage.maxBytes) + " | Reclaimable: " + formatCount(storage.reclaimableBytes) + "\n",
  );

  if (storage.bytes >= storage.maxBytes * .8) console.log("Storage above 80%. Preview with live-compact cleanup.");
  const d = stats.lastDecision;
  if (d) {
    const tokens = (value?: number) => value === undefined ? "-" : formatCount(value);
    console.log("  Last decision  :", d.reason, "| Context:", tokens(d.total), "/", tokens(d.window), "| After:", tokens(d.after));
    if (d.projected !== undefined) console.log("  Growth/round   :", tokens(d.growth), "| Projected:", tokens(d.projected),
      "| Cooldown left:", d.cooldownRemaining, "| Prediction changed plan:", d.predictive);
    if (d.keep !== undefined) console.log("  Keep rounds    :", d.keep, "| Protected tokens:", tokens(d.protectedTokens),
      "| Eligible:", tokens(d.eligibleTokens), "| Target:", tokens(d.target), "| Planned savings:", tokens(d.plannedSavings));
    if (d.cleanupPending) console.log("  Uncommitted archives remain. Preview with live-compact cleanup.");
    if (d.recallTokens) console.log("  Recall tokens  :", tokens(d.recallTokens));
  }
  printModels(summary.models);
  const agents = Object.entries(stats.byAgent);
  if (agents.length > 0) {
    process.stdout.write("\nBy Agent:\n");
    for (const [name, b] of agents) {
      const rate =
        b.inputTokens > 0 ? `${((b.cacheReadTokens / b.inputTokens) * 100).toFixed(1)}%` : "N/A";
      process.stdout.write(
        `  - ${name}: reqs=${formatCount(b.requests)}, cuts=${formatCount(b.cuts)}, saved=${formatCount(b.savedTokens)}, cache=${rate}\n`,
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

async function cmdSetup(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const targets = parseClientTargets(positional);
  process.stdout.write("接入预览（只读，未修改配置）\n");
  if (targets.length) {
    await cmdEnable(targets, { ...flags, "dry-run": true, "no-service": process.platform === "win32" });
    if (process.exitCode) return;
  } else {
    process.stdout.write("未检测到客户端配置目录。可用 live-compact setup codex 指定客户端。\n");
  }
  const cli = existsSync(join(packageRoot(), "tsconfig.json")) ? "node dist/cli.js" : "live-compact";
  for (const client of targets.length ? targets : ["codex", "claude", "agy"]) {
    process.stdout.write(`\n# ${client} 临时试用\n${cli} run ${client}\n`);
    if (!targets.length || process.platform === "win32") continue;
    const port = flags.port ? ` --port ${Number(flags.port)}` : "";
    process.stdout.write(`# 常驻接入及撤销\n${cli} enable ${client}${port}\n${cli} disable ${client}\n`);
  }
  process.stdout.write(`\n# Magpie 插件（可选）\nmagpie plugin add ${JSON.stringify(packageRoot())}\n`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (SINGLE_FILE && (!args.length || args[0] === "--dry-run" || args[0] === "--uninstall")) args.unshift("init");
  const [sub, ...rest] = args;
  if (sub === "-V" || sub === "--version") {
    console.log(VERSION);
    return;
  }

  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    printHelp();
    return;
  }

  if (sub === "run") {
    await cmdRun(rest);
    return;
  }

  const { positional, flags } = parseFlags(rest);
  if (flags.help || positional.includes("-h")) {
    printHelp();
    return;
  }
  const options: Record<string, string[]> = {
    init: ["dry-run","uninstall"],
    uninstall: ["dry-run"],
    status: ["json", "period"],
    cleanup: ["days", "apply", "json"],
    list: ["limit", "json"],
    setup: ["port", "dry-run"],
    enable: ["port", "host", "dry-run", "no-service"],
    disable: ["keep-service", "dry-run"],
    service: ["port", "dry-run", "json"],
  };
  if (Object.hasOwn(options, sub)) {
    const port = Number(flags.port);
    if (flags.port !== undefined &&
        (typeof flags.port !== "string" || !Number.isInteger(port) || port < 1 || port > 65535)) {
      process.stderr.write("Expected --port to be an integer from 1 to 65535.\n");
      process.exitCode = 1;
      return;
    }
    for (const [key, value] of Object.entries(flags)) {
      if (!options[sub]!.includes(key) || (BOOLEAN_FLAGS.has(key) && value !== true)) {
        process.stderr.write(`Invalid option for ${sub}: --${key}. See live-compact --help.\n`);
        process.exitCode = 1;
        return;
      }
    }
  }

  switch (sub) {
    case "init":
    case "uninstall":
      if (positional.length) throw Error("Usage: live-compact init [--uninstall] [--dry-run]");
      await setupCodex(cliEntryPath(), sub === "uninstall" || Boolean(flags.uninstall), Boolean(flags["dry-run"]));
      break;
    case "status":
      if (flags.period !== undefined && !periods.some(p => p === flags.period)) {
        throw Error("Expected --period today, 7d or 30d.");
      }
      await cmdService(["status"], flags, compressionStatus(flags.period as Period | undefined));
      break;
    case "enable":
      await cmdEnable(positional, flags);
      break;
    case "disable":
      await cmdDisable(positional, flags);
      break;
    case "service":
      await cmdService(positional, flags);
      break;
    case "start":
    case "proxy":
      await cmdStart(flags);
      break;
    case "mcp":
      startMcpStdioServer();
      break;
    case "agy-hook":
      await runAgyHookFromStdin();
      break;
    case "list":
    case "cleanup":
      if (positional.length) throw Error("Unexpected argument for " + sub);
      cmdArchives(sub, flags);
      break;
    case "stats":
      cmdStats(flags);
      break;
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "recall":
      cmdRecall(positional, flags);
      break;
    case "setup":
      await cmdSetup(positional, flags);
      break;
    default:
      process.stderr.write(`Unknown command: ${sub}\n`);
      printHelp();
      process.exit(1);
  }
}

// Importing the single-file artifact must never activate a background service.
if (!SINGLE_FILE || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === cliEntryPath())) {
  void main().catch(error => {
    process.stderr.write(`live-compact: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
