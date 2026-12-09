/**
 * Zero-config, zero-daemon ephemeral wrapper:
 *   live-compact run claude [claude args...]
 *   live-compact run codex  [codex args...]
 *   live-compact run agy    [agy args...]
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { PartialConfigInput } from "../core/config.js";
import { createLiveCompactProxy } from "../proxy/server.js";
import {
  DEFAULT_GEMINI_UPSTREAM,
  detectClaudeUpstream,
  detectCodexUpstreams,
  inspectCodexToml,
  isSelfProxyUrl,
  resolveClientPaths,
  type ManagedClient,
} from "./clients.js";

export interface RunCommandOptions {
  client: ManagedClient;
  clientArgs: string[];
  cliEntryPath: string;
  nodePath?: string;
  homeDir?: string;
  shadowDir?: string;
  noMcp?: boolean;
  upstreamOverride?: string;
  compactOptions?: PartialConfigInput;
  env?: NodeJS.ProcessEnv;
}

export interface RunLaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  upstream: {
    anthropicUpstream?: string;
    codexUpstream?: string;
    openaiUpstream?: string;
    geminiUpstream?: string;
  };
  tempFiles: string[];
}

function commandExistsInPath(bin: string): boolean {
  const probe = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probe, [bin], { stdio: "ignore", timeout: 3000 });
  return res.status === 0;
}

export function resolveClientBinary(client: ManagedClient, homeDir = homedir()): string {
  if (commandExistsInPath(client)) return client;

  if (client === "codex") {
    const macAppCodex =
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    if (existsSync(macAppCodex)) return macAppCodex;
  }

  if (client === "claude") {
    const localClaude = join(homeDir, ".local", "bin", "claude");
    if (existsSync(localClaude)) return localClaude;
  }

  return client;
}

function isHelpOrVersionArgs(args: string[]): boolean {
  return args.some((a) => a === "-h" || a === "--help" || a === "-V" || a === "--version");
}

export function buildRunLaunchSpec(
  opts: RunCommandOptions,
  proxyOrigin: string,
  proxyPort: number,
): RunLaunchSpec {
  const env = { ...(opts.env ?? process.env) };
  const nodePath = opts.nodePath || process.execPath;
  const paths = resolveClientPaths({
    homeDir: opts.homeDir,
    shadowDir: opts.shadowDir,
    cliEntryPath: opts.cliEntryPath,
    nodePath,
  });
  const command = resolveClientBinary(opts.client, paths.homeDir);
  const skipMcp = Boolean(opts.noMcp) || isHelpOrVersionArgs(opts.clientArgs);
  const tempFiles: string[] = [];

  if (opts.client === "claude") {
    const upstream = opts.upstreamOverride || detectClaudeUpstream(paths, proxyPort, env);
    env.ANTHROPIC_BASE_URL = proxyOrigin;

    const args = [...opts.clientArgs];
    const hasExplicitMcpConfig = args.some(
      (a) => a === "--mcp-config" || a.startsWith("--mcp-config="),
    );
    if (!skipMcp && !hasExplicitMcpConfig) {
      const mcpFile = join(
        tmpdir(),
        `live-compact-mcp-${process.pid}-${randomBytes(4).toString("hex")}.json`,
      );
      writeFileSync(
        mcpFile,
        JSON.stringify({
          mcpServers: {
            "live-compact": {
              command: nodePath,
              args: [paths.cliEntryPath, "mcp"],
            },
          },
        }),
        { mode: 0o600 },
      );
      tempFiles.push(mcpFile);
      args.unshift("--mcp-config", mcpFile);
    }

    return {
      command,
      args,
      env,
      upstream: { anthropicUpstream: upstream },
      tempFiles,
    };
  }

  if (opts.client === "codex") {
    const detected = detectCodexUpstreams(paths, proxyPort, env);
    const codexUpstream = opts.upstreamOverride || detected.codexUpstream;
    const openaiUpstream = opts.upstreamOverride || detected.openaiUpstream;

    let hasMagpieProvider = false;
    if (existsSync(paths.codexConfigPath)) {
      try {
        hasMagpieProvider = Boolean(
          inspectCodexToml(readFileSync(paths.codexConfigPath, "utf8")).magpieBaseUrl,
        );
      } catch {}
    }

    const overrides: string[] = [];
    if (!isHelpOrVersionArgs(opts.clientArgs)) {
      overrides.push(
        "-c",
        `openai_base_url=${JSON.stringify(`${proxyOrigin}/backend-api/codex`)}`,
      );
      if (hasMagpieProvider) {
        overrides.push(
          "-c",
          `model_providers.magpie.base_url=${JSON.stringify(`${proxyOrigin}/v1`)}`,
        );
      }
      if (!skipMcp) {
        overrides.push(
          "-c",
          `mcp_servers.live_compact.command=${JSON.stringify(nodePath)}`,
          "-c",
          `mcp_servers.live_compact.args=${JSON.stringify([paths.cliEntryPath, "mcp"])}`,
        );
      }
    }

    env.OPENAI_BASE_URL = `${proxyOrigin}/v1`;
    return {
      command,
      args: [...overrides, ...opts.clientArgs],
      env,
      upstream: { codexUpstream, openaiUpstream },
      tempFiles,
    };
  }

  // agy CLI via GOOGLE_GEMINI_BASE_URL
  const rawGemini = env.GOOGLE_GEMINI_BASE_URL?.trim();
  const upstream =
    opts.upstreamOverride ||
    (rawGemini && !isSelfProxyUrl(rawGemini, proxyPort) ? rawGemini : DEFAULT_GEMINI_UPSTREAM);
  env.GOOGLE_GEMINI_BASE_URL = proxyOrigin;

  return {
    command,
    args: [...opts.clientArgs],
    env,
    upstream: { geminiUpstream: upstream },
    tempFiles,
  };
}

export async function runWrappedClient(opts: RunCommandOptions): Promise<number> {
  const prePaths = resolveClientPaths({
    homeDir: opts.homeDir,
    shadowDir: opts.shadowDir,
    cliEntryPath: opts.cliEntryPath,
    nodePath: opts.nodePath,
  });
  const env = opts.env ?? process.env;
  const codexDetected = opts.client === "codex" ? detectCodexUpstreams(prePaths, 0, env) : undefined;

  const proxy = createLiveCompactProxy({
    host: "127.0.0.1",
    port: 0,
    anthropicUpstream:
      opts.client === "claude"
        ? opts.upstreamOverride || detectClaudeUpstream(prePaths, 0, env)
        : undefined,
    codexUpstream:
      opts.client === "codex"
        ? opts.upstreamOverride || codexDetected?.codexUpstream
        : undefined,
    openaiUpstream:
      opts.client === "codex"
        ? opts.upstreamOverride || codexDetected?.openaiUpstream
        : undefined,
    geminiUpstream:
      opts.client === "agy"
        ? opts.upstreamOverride || env.GOOGLE_GEMINI_BASE_URL?.trim() || DEFAULT_GEMINI_UPSTREAM
        : undefined,
    compactOptions: {
      ...opts.compactOptions,
      agents: opts.compactOptions?.agents ?? [opts.client],
    },
  });

  const bound = await proxy.listen();
  const proxyOrigin = `http://${bound.host}:${bound.port}`;
  const spec = buildRunLaunchSpec(opts, proxyOrigin, bound.port);

  const cleanup = async () => {
    for (const f of spec.tempFiles) {
      try {
        unlinkSync(f);
      } catch {}
    }
    await proxy.close().catch(() => {});
  };

  try {
    return await new Promise<number>((resolveExit, rejectExit) => {
      const child = spawn(spec.command, spec.args, {
        env: spec.env,
        stdio: "inherit",
        shell: process.platform === "win32",
      });

      const forwardSig = (sig: NodeJS.Signals) => {
        if (!child.killed) child.kill(sig);
      };
      process.on("SIGINT", forwardSig);
      process.on("SIGTERM", forwardSig);

      child.once("error", (err) => {
        process.off("SIGINT", forwardSig);
        process.off("SIGTERM", forwardSig);
        rejectExit(err);
      });

      child.once("exit", (code, signal) => {
        process.off("SIGINT", forwardSig);
        process.off("SIGTERM", forwardSig);
        if (typeof code === "number") {
          resolveExit(code);
        } else if (signal) {
          resolveExit(128);
        } else {
          resolveExit(0);
        }
      });
    });
  } finally {
    await cleanup();
  }
}
