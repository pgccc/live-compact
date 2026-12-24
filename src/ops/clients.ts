/**
 * Idempotent, snapshot-backed client enable/disable manager for:
 * - claude (Claude Code & Claude Desktop Code Tab)
 * - codex  (Codex CLI & Codex Desktop)
 * - agy    (Antigravity 1P plugin bundle)
 *
 * Safety invariants:
 * 1. Anti-self-loop: never stores http://127.0.0.1:<proxyPort> as an upstream.
 * 2. Idempotent enable: re-running enable preserves the pre-enable snapshot & original upstreams,
 *    and never overwrites afterSha256 if the user has edited the file since initial enable.
 * 3. Section-aware line-by-line TOML editing (no cross-table regex mutation), tracks `addedMcp`
 *    so pre-existing user MCP entries are never removed on disable.
 * 4. Two-tier rollback on disable:
 *    - If file matches post-enable SHA-256 -> exact byte-for-byte restore from snapshot.
 *    - If user edited unrelated settings after enabling -> surgical revert of ONLY live-compact fields.
 * 5. AGY uninstall removes ONLY managed plugin files and removes directory only if empty.
 */

import { VERSION } from "../version.js";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "../core/tokens.js";

import { inspectCodexToml, patchCodexToml, revertCodexTomlSurgically } from "./codex-toml.js";
export { inspectCodexToml };

export type ManagedClient = "claude" | "codex" | "agy";

export interface ProxyConfigFile {
  strategy?: import("../core/types.js").Strategy;
  modelPrices?: import("../core/model-prices.js").PriceTable;
  version: 1;
  host: string;
  port: number;
  upstream?: string;
  anthropicUpstream?: string;
  codexUpstream?: string;
  openaiUpstream?: string;
  geminiUpstream?: string;
  agents?: string[];
  continuity?: boolean;
  predictive?: boolean;
  batchMinSavings?: number;
  cooldownSteps?: number;
  contextWindow?: number;
  minTokens?: number;
  keepRounds?: number;
  adaptive?: boolean;
  autoRecall?: boolean;
  outputPriceRatio?: number;
  recallOutputTokens?: number;
  cacheReadRatio?: number;
  cachePaybackRequests?: number;
  engine?: "auto" | "cloud" | "local";
}

interface ClientEnableRecord {
  client: ManagedClient;
  targetPath: string;
  enabledAt: string;
  proxyPort: number;
  existedBefore: boolean;
  beforeSha256?: string;
  /** Undefined once user has edited the file after enable (forces surgical revert on disable). */
  afterSha256?: string;
  backupFile?: string;
  addedMcp?: boolean;
  managedFiles?: string[];
  /** Original client upstream values captured prior to enabling. */
  originalValues: Record<string, string | null>;
}

interface EnableStateFile {
  version: 1;
  clients: Partial<Record<ManagedClient, ClientEnableRecord>>;
}

export interface ClientManagerPaths {
  homeDir: string;
  shadowDir: string;
  proxyConfigPath: string;
  stateDir: string;
  stateFilePath: string;
  backupsDir: string;
  claudeSettingsPath: string;
  codexConfigPath: string;
  agyPluginDir: string;
  cliEntryPath: string;
  nodePath: string;
}

export interface ClientOpResult {
  client: ManagedClient;
  ok: boolean;
  changed: boolean;
  mode:
    | "exact-restore"
    | "surgical-revert"
    | "enabled"
    | "already-enabled"
    | "not-enabled"
    | "dry-run"
    | "skipped";
  targetPath: string;
  message: string;
  detectedUpstream?: string;
}

export const DEFAULT_ANTHROPIC_UPSTREAM = "https://api.anthropic.com";
export const DEFAULT_OPENAI_UPSTREAM = "https://api.openai.com";
export const DEFAULT_CODEX_ORIGIN = "https://chatgpt.com";
export const DEFAULT_GEMINI_UPSTREAM = "https://generativelanguage.googleapis.com";

export function resolveClientPaths(opts: {
  homeDir?: string;
  shadowDir?: string;
  cliEntryPath: string;
  nodePath?: string;
}): ClientManagerPaths {
  const homeDir = resolve(opts.homeDir || homedir());
  const shadowDir = resolve(opts.shadowDir || join(homeDir, ".live-compact"));
  const stateDir = join(shadowDir, "state");
  return {
    homeDir,
    shadowDir,
    proxyConfigPath: join(shadowDir, "proxy.json"),
    stateDir,
    stateFilePath: join(stateDir, "clients.json"),
    backupsDir: join(stateDir, "backups"),
    claudeSettingsPath: join(homeDir, ".claude", "settings.json"),
    codexConfigPath: join(homeDir, ".codex", "config.toml"),
    agyPluginDir: join(homeDir, ".gemini", "config", "plugins", "live-compact"),
    cliEntryPath: resolve(opts.cliEntryPath),
    nodePath: opts.nodePath || process.execPath,
  };
}

export function isSelfProxyUrl(url: string | undefined, proxyPort: number): boolean {
  if (!url || proxyPort <= 0) return false;
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return (host === "127.0.0.1" || host === "localhost" || host === "::1") && port === proxyPort;
  } catch {
    return false;
  }
}

/**
 * Strip query string / credentials from a URL before printing to user logs.
 */
export function redactUrlForDisplay(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "[invalid-url]";
  }
}

function shellQuotePosix(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function atomicWriteFile(path: string, data: string, mode = 0o600): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(path);
  } catch {
    existingStat = null;
  }
  if (existingStat?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symlink: ${path}`);
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode, flag: "wx" });
  if (process.platform !== "win32") {
    try {
      chmodSync(tmp, mode);
    } catch {}
  }
  renameSync(tmp, path);
}

export function readProxyConfig(path: string): ProxyConfigFile {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ProxyConfigFile>;
      if (parsed && typeof parsed === "object") {
        return {
          version: 1,
          host: typeof parsed.host === "string" && parsed.host ? parsed.host : "127.0.0.1",
          port: typeof parsed.port === "number" && parsed.port > 0 ? parsed.port : 3426,
          upstream: typeof parsed.upstream === "string" ? parsed.upstream : undefined,
          anthropicUpstream:
            typeof parsed.anthropicUpstream === "string" ? parsed.anthropicUpstream : undefined,
          codexUpstream:
            typeof parsed.codexUpstream === "string" ? parsed.codexUpstream : undefined,
          openaiUpstream:
            typeof parsed.openaiUpstream === "string" ? parsed.openaiUpstream : undefined,
          geminiUpstream:
            typeof parsed.geminiUpstream === "string" ? parsed.geminiUpstream : undefined,
          agents: Array.isArray(parsed.agents) ? parsed.agents : undefined,
          strategy: parsed.strategy, modelPrices: parsed.modelPrices,
          predictive: typeof parsed.predictive === "boolean" ? parsed.predictive : undefined,
          continuity: typeof parsed.continuity === "boolean" ? parsed.continuity : undefined,
          batchMinSavings: typeof parsed.batchMinSavings === "number" ? parsed.batchMinSavings : undefined,
          cooldownSteps: typeof parsed.cooldownSteps === "number" ? parsed.cooldownSteps : undefined,
          contextWindow: typeof parsed.contextWindow === "number" ? parsed.contextWindow : undefined,
          minTokens: typeof parsed.minTokens === "number" ? parsed.minTokens : undefined,
          adaptive: typeof parsed.adaptive === "boolean" ? parsed.adaptive : undefined,
          autoRecall: typeof parsed.autoRecall === "boolean" ? parsed.autoRecall : undefined,
          outputPriceRatio: typeof parsed.outputPriceRatio === "number" ? parsed.outputPriceRatio : undefined,
          recallOutputTokens: typeof parsed.recallOutputTokens === "number" ? parsed.recallOutputTokens : undefined,
          cacheReadRatio: typeof parsed.cacheReadRatio === "number" ? parsed.cacheReadRatio : undefined,
          cachePaybackRequests: typeof parsed.cachePaybackRequests === "number" ? parsed.cachePaybackRequests : undefined,
          keepRounds: typeof parsed.keepRounds === "number" ? parsed.keepRounds : undefined,
          engine:
            parsed.engine === "auto" || parsed.engine === "cloud" || parsed.engine === "local"
              ? parsed.engine
              : undefined,
        };
      }
    } catch {}
  }
  return { version: 1, host: "127.0.0.1", port: 3426 };
}

export function writeProxyConfig(path: string, config: ProxyConfigFile): void {
  atomicWriteFile(path, `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

function readEnableState(path: string): EnableStateFile {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as EnableStateFile;
      if (parsed && parsed.version === 1 && parsed.clients && typeof parsed.clients === "object") {
        return parsed;
      }
    } catch {}
  }
  return { version: 1, clients: {} };
}

function writeEnableState(path: string, state: EnableStateFile): void {
  atomicWriteFile(path, `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

/**
 * Strip path suffixes like `/backend-api/codex` or `/v1` to derive proxy upstream base.
 */
export function normalizeCodexUpstreamBase(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  for (const suffix of ["/backend-api/codex", "/v1"]) {
    if (trimmed.endsWith(suffix)) {
      return trimmed.slice(0, -suffix.length);
    }
  }
  return trimmed;
}

export function detectClaudeUpstream(
  paths: ClientManagerPaths,
  proxyPort: number,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envUrl = env.ANTHROPIC_BASE_URL?.trim();
  if (envUrl && !isSelfProxyUrl(envUrl, proxyPort)) return envUrl;

  if (existsSync(paths.claudeSettingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.claudeSettingsPath, "utf8")) as {
        env?: Record<string, unknown>;
      };
      const fileUrl =
        typeof parsed?.env?.ANTHROPIC_BASE_URL === "string"
          ? parsed.env.ANTHROPIC_BASE_URL.trim()
          : "";
      if (fileUrl && !isSelfProxyUrl(fileUrl, proxyPort)) return fileUrl;
    } catch {}
  }

  return DEFAULT_ANTHROPIC_UPSTREAM;
}

export function detectCodexUpstreams(
  paths: ClientManagerPaths,
  proxyPort: number,
  env: NodeJS.ProcessEnv = process.env,
): { codexUpstream: string; openaiUpstream: string } {
  let codexUpstream = DEFAULT_CODEX_ORIGIN;
  let openaiUpstream = DEFAULT_OPENAI_UPSTREAM;

  if (existsSync(paths.codexConfigPath)) {
    try {
      const inspected = inspectCodexToml(readFileSync(paths.codexConfigPath, "utf8"));
      if (inspected.openaiBaseUrl && !isSelfProxyUrl(inspected.openaiBaseUrl, proxyPort)) {
        codexUpstream = normalizeCodexUpstreamBase(inspected.openaiBaseUrl);
      }
      if (inspected.magpieBaseUrl && !isSelfProxyUrl(inspected.magpieBaseUrl, proxyPort)) {
        openaiUpstream = normalizeCodexUpstreamBase(inspected.magpieBaseUrl);
      }
    } catch {}
  }

  const envOpenai = env.OPENAI_BASE_URL?.trim();
  if (openaiUpstream === DEFAULT_OPENAI_UPSTREAM && envOpenai && !isSelfProxyUrl(envOpenai, proxyPort)) {
    openaiUpstream = normalizeCodexUpstreamBase(envOpenai);
  }

  return { codexUpstream, openaiUpstream };
}

export function detectCodexUpstream(
  paths: ClientManagerPaths,
  proxyPort: number,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return detectCodexUpstreams(paths, proxyPort, env).codexUpstream;
}

export function enableClient(
  client: ManagedClient,
  paths: ClientManagerPaths,
  opts: { port?: number; host?: string; dryRun?: boolean; env?: NodeJS.ProcessEnv } = {},
): ClientOpResult {
  const proxyCfg = readProxyConfig(paths.proxyConfigPath);
  const host = opts.host || proxyCfg.host || "127.0.0.1";
  const port = opts.port ?? proxyCfg.port ?? 3426;
  const dryRun = Boolean(opts.dryRun);
  const env = opts.env ?? process.env;
  const proxyOrigin = `http://${host}:${port}`;

  const state = readEnableState(paths.stateFilePath);
  proxyCfg.host = host;
  proxyCfg.port = port;

  if (client === "claude") {
    const existing = state.clients.claude;
    const existedBefore = existsSync(paths.claudeSettingsPath);
    const rawBefore = existedBefore ? readFileSync(paths.claudeSettingsPath, "utf8") : "";

    let parsed: Record<string, unknown> = {};
    if (existedBefore && rawBefore.trim()) {
      try {
        parsed = JSON.parse(rawBefore) as Record<string, unknown>;
      } catch {
        return {
          client,
          ok: false,
          changed: false,
          mode: "skipped",
          targetPath: paths.claudeSettingsPath,
          message: `Refusing to edit malformed JSON: ${paths.claudeSettingsPath}`,
        };
      }
    }

    const envObj =
      parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)
        ? { ...(parsed.env as Record<string, unknown>) }
        : {};
    const currentBase =
      typeof envObj.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL.trim() : null;

    const origAnthropic =
      existing?.originalValues?.ANTHROPIC_BASE_URL !== undefined
        ? existing.originalValues.ANTHROPIC_BASE_URL
        : currentBase && !isSelfProxyUrl(currentBase, port)
          ? currentBase
          : null;

    const explicitClientUpstream =
      origAnthropic ||
      (env.ANTHROPIC_BASE_URL && !isSelfProxyUrl(env.ANTHROPIC_BASE_URL, port)
        ? env.ANTHROPIC_BASE_URL.trim()
        : null);
    const resolvedUpstream =
      explicitClientUpstream ||
      proxyCfg.anthropicUpstream ||
      proxyCfg.upstream ||
      DEFAULT_ANTHROPIC_UPSTREAM;

    envObj.ANTHROPIC_BASE_URL = proxyOrigin;
    const updatedObj = { ...parsed, env: envObj };
    const nextRaw = `${JSON.stringify(updatedObj, null, 2)}\n`;

    if (dryRun) {
      return {
        client,
        ok: true,
        changed: currentBase !== proxyOrigin,
        mode: "dry-run",
        targetPath: paths.claudeSettingsPath,
        detectedUpstream: resolvedUpstream,
        message: `[dry-run] Would set ANTHROPIC_BASE_URL=${proxyOrigin} (upstream -> ${redactUrlForDisplay(resolvedUpstream)})`,
      };
    }

    if (explicitClientUpstream) {
      proxyCfg.anthropicUpstream = explicitClientUpstream;
    } else if (!proxyCfg.anthropicUpstream && !proxyCfg.upstream) {
      proxyCfg.anthropicUpstream = DEFAULT_ANTHROPIC_UPSTREAM;
    }
    // Persist proxy.json BEFORE mutating client config so write failure never leaves client pointing at broken proxy config
    writeProxyConfig(paths.proxyConfigPath, proxyCfg);

    if (!existing) {
      const backupFile = join(paths.backupsDir, `claude.settings.${Date.now().toString(36)}.orig`);
      if (existedBefore) atomicWriteFile(backupFile, rawBefore, 0o600);
      // Persist recovery state BEFORE mutating client file so an interrupted write is still recoverable
      state.clients.claude = {
        client: "claude",
        targetPath: paths.claudeSettingsPath,
        enabledAt: new Date().toISOString(),
        proxyPort: port,
        existedBefore,
        beforeSha256: existedBefore ? sha256Hex(rawBefore) : undefined,
        afterSha256: sha256Hex(nextRaw),
        backupFile: existedBefore ? backupFile : undefined,
        originalValues: { ANTHROPIC_BASE_URL: origAnthropic },
      };
      writeEnableState(paths.stateFilePath, state);
      atomicWriteFile(paths.claudeSettingsPath, nextRaw, 0o600);
    } else {
      // Preserve surgical-revert mode if user modified the file after initial enable
      const stillUntouched =
        Boolean(existing.afterSha256) && sha256Hex(rawBefore) === existing.afterSha256;
      atomicWriteFile(paths.claudeSettingsPath, nextRaw, 0o600);
      existing.proxyPort = port;
      existing.afterSha256 = stillUntouched ? sha256Hex(nextRaw) : undefined;
      writeEnableState(paths.stateFilePath, state);
    }

    return {
      client,
      ok: true,
      changed: true,
      mode: existing ? "already-enabled" : "enabled",
      targetPath: paths.claudeSettingsPath,
      detectedUpstream: resolvedUpstream,
      message: `Enabled live-compact for Claude (upstream -> ${redactUrlForDisplay(resolvedUpstream)})`,
    };
  }

  if (client === "codex") {
    const existing = state.clients.codex;
    const existedBefore = existsSync(paths.codexConfigPath);
    const rawBefore = existedBefore ? readFileSync(paths.codexConfigPath, "utf8") : "";
    const inspected = inspectCodexToml(rawBefore);

    if (inspected.hasInlineMcpServersTable && !inspected.hasLiveCompactMcp) {
      return {
        client,
        ok: false,
        changed: false,
        mode: "skipped",
        targetPath: paths.codexConfigPath,
        message:
          "Top-level inline `mcp_servers = { ... }` table cannot be safely extended with `[mcp_servers.live_compact]`; convert it to a `[mcp_servers]` table or add `live_compact` manually.",
      };
    }

    const origOpenai =
      existing?.originalValues?.openaiBaseUrl !== undefined
        ? existing.originalValues.openaiBaseUrl
        : inspected.openaiBaseUrl && !isSelfProxyUrl(inspected.openaiBaseUrl, port)
          ? inspected.openaiBaseUrl
          : null;

    const origMagpie =
      existing?.originalValues?.magpieBaseUrl !== undefined
        ? existing.originalValues.magpieBaseUrl
        : inspected.magpieBaseUrl && !isSelfProxyUrl(inspected.magpieBaseUrl, port)
          ? inspected.magpieBaseUrl
          : null;

    const explicitCodexUpstream = origOpenai ? normalizeCodexUpstreamBase(origOpenai) : null;
    const explicitOpenaiUpstream = origMagpie ? normalizeCodexUpstreamBase(origMagpie) : null;
    const resolvedCodexUpstream =
      explicitCodexUpstream || proxyCfg.codexUpstream || proxyCfg.upstream || DEFAULT_CODEX_ORIGIN;
    const resolvedOpenaiUpstream =
      explicitOpenaiUpstream || proxyCfg.openaiUpstream || proxyCfg.upstream || DEFAULT_OPENAI_UPSTREAM;

    const patched = patchCodexToml(rawBefore, proxyOrigin, paths.nodePath, paths.cliEntryPath);
    const nextRaw = patched.text;

    if (dryRun) {
      return {
        client,
        ok: true,
        changed: nextRaw !== rawBefore,
        mode: "dry-run",
        targetPath: paths.codexConfigPath,
        detectedUpstream: resolvedCodexUpstream,
        message: `[dry-run] Would route Codex to ${proxyOrigin} + register live_compact MCP (codex -> ${redactUrlForDisplay(resolvedCodexUpstream)}, openai -> ${redactUrlForDisplay(resolvedOpenaiUpstream)})`,
      };
    }

    if (explicitCodexUpstream) {
      proxyCfg.codexUpstream = explicitCodexUpstream;
    } else if (!proxyCfg.codexUpstream && !proxyCfg.upstream) {
      proxyCfg.codexUpstream = DEFAULT_CODEX_ORIGIN;
    }
    if (explicitOpenaiUpstream) {
      proxyCfg.openaiUpstream = explicitOpenaiUpstream;
    } else if (!proxyCfg.openaiUpstream && !proxyCfg.upstream) {
      proxyCfg.openaiUpstream = DEFAULT_OPENAI_UPSTREAM;
    }
    // Persist proxy.json BEFORE mutating Codex config so write failure never leaves Codex pointing at broken proxy config
    writeProxyConfig(paths.proxyConfigPath, proxyCfg);

    if (!existing) {
      const backupFile = join(paths.backupsDir, `codex.config.${Date.now().toString(36)}.orig`);
      if (existedBefore) atomicWriteFile(backupFile, rawBefore, 0o600);
      state.clients.codex = {
        client: "codex",
        targetPath: paths.codexConfigPath,
        enabledAt: new Date().toISOString(),
        proxyPort: port,
        existedBefore,
        beforeSha256: existedBefore ? sha256Hex(rawBefore) : undefined,
        afterSha256: sha256Hex(nextRaw),
        backupFile: existedBefore ? backupFile : undefined,
        addedMcp: patched.addedMcp,
        originalValues: {
          openaiBaseUrl: origOpenai,
          magpieBaseUrl: origMagpie,
        },
      };
      writeEnableState(paths.stateFilePath, state);
      atomicWriteFile(paths.codexConfigPath, nextRaw, 0o600);
    } else {
      const stillUntouched =
        Boolean(existing.afterSha256) && sha256Hex(rawBefore) === existing.afterSha256;
      atomicWriteFile(paths.codexConfigPath, nextRaw, 0o600);
      existing.proxyPort = port;
      existing.afterSha256 = stillUntouched ? sha256Hex(nextRaw) : undefined;
      writeEnableState(paths.stateFilePath, state);
    }

    return {
      client,
      ok: true,
      changed: true,
      mode: existing ? "already-enabled" : "enabled",
      targetPath: paths.codexConfigPath,
      detectedUpstream: resolvedCodexUpstream,
      message: `Enabled live-compact for Codex CLI & Desktop (codex -> ${redactUrlForDisplay(resolvedCodexUpstream)})`,
    };
  }

  // AGY 1P plugin installation (refuses symlinks including dangling ones & pre-existing unmanaged directories)
  const existing = state.clients.agy;
  let existingAgyStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingAgyStat = lstatSync(paths.agyPluginDir);
  } catch {
    existingAgyStat = null;
  }
  if (existingAgyStat) {
    if (existingAgyStat.isSymbolicLink() || !existingAgyStat.isDirectory()) {
      return {
        client,
        ok: false,
        changed: false,
        mode: "skipped",
        targetPath: paths.agyPluginDir,
        message: `Refusing to write into symlink or non-directory: ${paths.agyPluginDir}`,
      };
    }
    if (!existing) {
      return {
        client,
        ok: false,
        changed: false,
        mode: "skipped",
        targetPath: paths.agyPluginDir,
        message: `Refusing to overwrite existing unmanaged directory: ${paths.agyPluginDir}`,
      };
    }
  }

  const hookCommand =
    process.platform === "win32"
      ? `${JSON.stringify(paths.nodePath)} ${JSON.stringify(paths.cliEntryPath)} agy-hook`
      : `${shellQuotePosix(paths.nodePath)} ${shellQuotePosix(paths.cliEntryPath)} agy-hook`;

  const pluginJson = JSON.stringify(
    {
      name: "live-compact",
      version: VERSION,
      description:
        "Ingress compaction for oversized tool outputs + live_compact_recall MCP tool for Antigravity (AGY).",
      hooks: "./hooks.json",
      mcp: "./mcp_config.json",
    },
    null,
    2,
  );
  const hooksJson = JSON.stringify(
    {
      "live-compact-ingress": {
        enabled: true,
        PostToolUse: [
          {
            matcher: "run_command|read_file|view_file|grep_search|find_by_name",
            hooks: [
              {
                type: "command",
                command: hookCommand,
                timeout: 10,
              },
            ],
          },
        ],
      },
    },
    null,
    2,
  );
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        "live-compact": {
          command: paths.nodePath,
          args: [paths.cliEntryPath, "mcp"],
        },
      },
    },
    null,
    2,
  );

  if (dryRun) {
    return {
      client,
      ok: true,
      changed: true,
      mode: "dry-run",
      targetPath: paths.agyPluginDir,
      message: `[dry-run] Would install decoupled AGY plugin into ${paths.agyPluginDir}`,
    };
  }

  const managedFiles = ["plugin.json", "hooks.json", "mcp_config.json"];
  mkdirSync(paths.agyPluginDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(join(paths.agyPluginDir, "plugin.json"), `${pluginJson}\n`, 0o644);
  atomicWriteFile(join(paths.agyPluginDir, "hooks.json"), `${hooksJson}\n`, 0o644);
  atomicWriteFile(join(paths.agyPluginDir, "mcp_config.json"), `${mcpJson}\n`, 0o644);

  state.clients.agy = {
    client: "agy",
    targetPath: paths.agyPluginDir,
    enabledAt: new Date().toISOString(),
    proxyPort: port,
    existedBefore: false,
    managedFiles,
    originalValues: {},
  };
  writeEnableState(paths.stateFilePath, state);

  return {
    client,
    ok: true,
    changed: true,
    mode: existing ? "already-enabled" : "enabled",
    targetPath: paths.agyPluginDir,
    message: `Installed AGY 1P plugin (PostToolUse ingress hook + MCP recall) at ${paths.agyPluginDir}`,
  };
}

export function disableClient(
  client: ManagedClient,
  paths: ClientManagerPaths,
  opts: { dryRun?: boolean } = {},
): ClientOpResult {
  const dryRun = Boolean(opts.dryRun);
  const state = readEnableState(paths.stateFilePath);
  const record = state.clients[client];

  if (!record) {
    return {
      client,
      ok: true,
      changed: false,
      mode: "not-enabled",
      targetPath:
        client === "claude"
          ? paths.claudeSettingsPath
          : client === "codex"
            ? paths.codexConfigPath
            : paths.agyPluginDir,
      message: `${client} is not currently managed by live-compact enable`,
    };
  }

  if (dryRun) {
    return {
      client,
      ok: true,
      changed: true,
      mode: "dry-run",
      targetPath: record.targetPath,
      message: `[dry-run] Would restore ${record.targetPath}`,
    };
  }

  if (client === "agy") {
    // Only touch files within the verified AGY plugin dir; never rm -rf arbitrary paths!
    const expectedDir = resolve(paths.agyPluginDir);
    if (resolve(record.targetPath) !== expectedDir) {
      return {
        client,
        ok: false,
        changed: false,
        mode: "skipped",
        targetPath: record.targetPath,
        message: `Refusing to remove unexpected AGY path: ${record.targetPath}`,
      };
    }
    let dirStat: ReturnType<typeof lstatSync> | null = null;
    try {
      dirStat = lstatSync(expectedDir);
    } catch {
      dirStat = null;
    }
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      return {
        client,
        ok: false,
        changed: false,
        mode: "skipped",
        targetPath: expectedDir,
        message: `Refusing to uninstall through symlink or non-directory: ${expectedDir}`,
      };
    }
    const managed = record.managedFiles ?? ["plugin.json", "hooks.json", "mcp_config.json"];
    for (const file of managed) {
      const full = join(expectedDir, file);
      if (existsSync(full)) {
        try {
          unlinkSync(full);
        } catch {}
      }
    }
    if (existsSync(expectedDir)) {
      try {
        if (readdirSync(expectedDir).length === 0) rmdirSync(expectedDir);
      } catch {}
    }
    delete state.clients.agy;
    writeEnableState(paths.stateFilePath, state);
    return {
      client,
      ok: true,
      changed: true,
      mode: "exact-restore",
      targetPath: expectedDir,
      message: `Removed managed AGY plugin files from ${expectedDir}`,
    };
  }

  const targetExists = existsSync(record.targetPath);
  const currentRaw = targetExists ? readFileSync(record.targetPath, "utf8") : "";
  const unchangedSinceEnable =
    targetExists && Boolean(record.afterSha256) && sha256Hex(currentRaw) === record.afterSha256;

  let mode: ClientOpResult["mode"] = "exact-restore";

  if (!record.existedBefore && unchangedSinceEnable) {
    unlinkSync(record.targetPath);
  } else if (unchangedSinceEnable && record.backupFile && existsSync(record.backupFile)) {
    const origRaw = readFileSync(record.backupFile, "utf8");
    if (record.beforeSha256 && sha256Hex(origRaw) !== record.beforeSha256) {
      return {
        client,
        ok: false,
        changed: false,
        mode: "skipped",
        targetPath: record.targetPath,
        message: `Backup SHA-256 mismatch for ${record.backupFile}; refusing to overwrite ${record.targetPath}`,
      };
    }
    atomicWriteFile(record.targetPath, origRaw, 0o600);
  } else if (targetExists) {
    mode = "surgical-revert";
    if (client === "claude") {
      try {
        const parsed = JSON.parse(currentRaw) as Record<string, unknown>;
        const envObj =
          parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)
            ? { ...(parsed.env as Record<string, unknown>) }
            : {};
        const origBase = record.originalValues.ANTHROPIC_BASE_URL;
        if (origBase) {
          envObj.ANTHROPIC_BASE_URL = origBase;
        } else {
          delete envObj.ANTHROPIC_BASE_URL;
        }
        const nextObj: Record<string, unknown> = { ...parsed, env: envObj };
        if (Object.keys(envObj).length === 0) delete nextObj.env;
        atomicWriteFile(record.targetPath, `${JSON.stringify(nextObj, null, 2)}\n`, 0o600);
      } catch {
        return {
          client,
          ok: false,
          changed: false,
          mode: "skipped",
          targetPath: record.targetPath,
          message: `Current ${record.targetPath} is invalid JSON; keeping recovery snapshot intact at ${record.backupFile || "none"}`,
        };
      }
    } else if (client === "codex") {
      const reverted = revertCodexTomlSurgically(
        currentRaw,
        record.originalValues,
        record.addedMcp !== false,
      );
      atomicWriteFile(record.targetPath, reverted, 0o600);
    }
  }

  // Commit state removal BEFORE deleting backup snapshot
  const backupToDelete = record.backupFile;
  delete state.clients[client];
  writeEnableState(paths.stateFilePath, state);

  if (backupToDelete && existsSync(backupToDelete)) {
    try {
      unlinkSync(backupToDelete);
    } catch {}
  }

  return {
    client,
    ok: true,
    changed: true,
    mode,
    targetPath: record.targetPath,
    message:
      mode === "exact-restore"
        ? `Restored ${record.targetPath} byte-for-byte from pre-enable snapshot`
        : `Surgically reverted live-compact settings in ${record.targetPath} while preserving newer user edits`,
  };
}

export function listEnabledClients(paths: ClientManagerPaths): ManagedClient[] {
  const state = readEnableState(paths.stateFilePath);
  return Object.keys(state.clients) as ManagedClient[];
}
