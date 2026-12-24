/**
 * Cross-platform user background service manager for live-compact-proxy.
 * Uses a launchd agent on macOS and a systemd user service on Linux.
 *
 * Pure template builders + dry-run support + strict health verification.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const LAUNCHD_LABEL = "com.live-compact.proxy";
export const SYSTEMD_UNIT_NAME = "live-compact.service";

export interface ServicePaths {
  homeDir: string;
  shadowDir: string;
  cliEntryPath: string;
  nodePath: string;
  proxyConfigPath: string;
  logDir: string;
  launchdPlistPath: string;
  systemdUnitPath: string;
}

export interface ServiceOperationResult {
  ok: boolean;
  platform: string;
  servicePath: string;
  dryRun: boolean;
  installed: boolean;
  running?: boolean;
  message: string;
  content?: string;
}

export function resolveServicePaths(opts: {
  homeDir?: string;
  shadowDir?: string;
  cliEntryPath: string;
  nodePath?: string;
}): ServicePaths {
  const homeDir = resolve(opts.homeDir || homedir());
  const shadowDir = resolve(opts.shadowDir || join(homeDir, ".live-compact"));
  return {
    homeDir,
    shadowDir,
    cliEntryPath: resolve(opts.cliEntryPath),
    nodePath: opts.nodePath || process.execPath,
    proxyConfigPath: join(shadowDir, "proxy.json"),
    logDir: join(shadowDir, "logs"),
    launchdPlistPath: join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
    systemdUnitPath: join(homeDir, ".config", "systemd", "user", SYSTEMD_UNIT_NAME),
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function escapeSystemdValue(value: string): string {
  // Escape percent signs (systemd specifiers), backslashes, quotes, and control chars
  const safe = value
    .replaceAll("%", "%%")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", " ")
    .replaceAll("\r", " ");
  return `"${safe}"`;
}

export function buildLaunchdPlist(paths: ServicePaths): string {
  const args = [paths.nodePath, paths.cliEntryPath, "start", "--config", paths.proxyConfigPath];
  const stdoutLog = join(paths.logDir, "proxy.stdout.log");
  const stderrLog = join(paths.logDir, "proxy.stderr.log");
  const envPath = process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LIVE_COMPACT_DIR</key>
    <string>${escapeXml(paths.shadowDir)}</string>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrLog)}</string>
</dict>
</plist>
`;
}

export function buildSystemdUnit(paths: ServicePaths): string {
  const execStart = [
    paths.nodePath,
    paths.cliEntryPath,
    "start",
    "--config",
    paths.proxyConfigPath,
  ]
    .map(escapeSystemdValue)
    .join(" ");

  return `[Unit]
Description=Live Compact local HTTP/SSE proxy
After=network-online.target

[Service]
Type=simple
Environment=${escapeSystemdValue(`LIVE_COMPACT_DIR=${paths.shadowDir}`)}
ExecStart=${execStart}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
}

function runCmd(cmd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000 });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

export interface ServiceSnapshot {
  platform: NodeJS.Platform;
  rawDefinition: Buffer | null;
  wasLoaded: boolean;
  wasEnabled: boolean;
  wasActive: boolean;
}

export function snapshotServiceState(
  paths: ServicePaths,
  platform: NodeJS.Platform = process.platform,
): ServiceSnapshot {
  const defPath =
    platform === "darwin"
      ? paths.launchdPlistPath
      : platform === "linux"
        ? paths.systemdUnitPath
        : null;
  const rawDefinition = defPath && existsSync(defPath) ? readFileSync(defPath) : null;
  if (platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const printed = runCmd("launchctl", ["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
    return {
      platform,
      rawDefinition,
      wasLoaded: printed.status === 0,
      wasEnabled: printed.status === 0,
      wasActive: printed.status === 0,
    };
  }
  if (platform === "linux") {
    const enabled = runCmd("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT_NAME]);
    const active = runCmd("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME]);
    return {
      platform,
      rawDefinition,
      wasLoaded: active.status === 0,
      wasEnabled: enabled.status === 0,
      wasActive: active.status === 0,
    };
  }
  return { platform, rawDefinition: null, wasLoaded: false, wasEnabled: false, wasActive: false };
}

export function restoreServiceSnapshot(
  paths: ServicePaths,
  snap: ServiceSnapshot,
  platform: NodeJS.Platform = snap.platform,
): ServiceOperationResult {
  if (snap.rawDefinition === null) {
    // If another unit with the same name was already active/enabled elsewhere, only remove our newly created file
    if (platform === "linux" && (snap.wasActive || snap.wasEnabled)) {
      if (existsSync(paths.systemdUnitPath)) {
        try { unlinkSync(paths.systemdUnitPath); } catch {}
      }
      runCmd("systemctl", ["--user", "daemon-reload"]);
      return {
        ok: true,
        platform,
        servicePath: paths.systemdUnitPath,
        dryRun: false,
        installed: false,
        running: snap.wasActive,
        message: `Removed newly created systemd unit while preserving pre-existing ${SYSTEMD_UNIT_NAME}`,
      };
    }
    return uninstallService(paths, { platform });
  }
  if (platform === "darwin") {
    mkdirSync(dirname(paths.launchdPlistPath), { recursive: true });
    writeFileSync(paths.launchdPlistPath, snap.rawDefinition, { mode: 0o644 });
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const domain = `gui/${uid}`;
    runCmd("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`]);
    if (!snap.wasLoaded) {
      return {
        ok: true,
        platform,
        servicePath: paths.launchdPlistPath,
        dryRun: false,
        installed: true,
        running: false,
        message: `Restored previous launchd plist (kept unloaded as before)`,
      };
    }
    const boot = runCmd("launchctl", ["bootstrap", domain, paths.launchdPlistPath]);
    if (boot.status !== 0) {
      const legacy = runCmd("launchctl", ["load", "-w", paths.launchdPlistPath]);
      if (legacy.status !== 0) {
        return {
          ok: false,
          platform,
          servicePath: paths.launchdPlistPath,
          dryRun: false,
          installed: true,
          running: false,
          message: `Restored previous plist, but launchctl failed: ${boot.stderr || legacy.stderr}`,
        };
      }
    }
    return {
      ok: true,
      platform,
      servicePath: paths.launchdPlistPath,
      dryRun: false,
      installed: true,
      running: true,
      message: `Restored and reloaded previous launchd agent ${LAUNCHD_LABEL}`,
    };
  }
  if (platform === "linux") {
    mkdirSync(dirname(paths.systemdUnitPath), { recursive: true });
    writeFileSync(paths.systemdUnitPath, snap.rawDefinition, { mode: 0o644 });
    runCmd("systemctl", ["--user", "daemon-reload"]);
    const enableStep = runCmd("systemctl", [
      "--user",
      snap.wasEnabled ? "enable" : "disable",
      SYSTEMD_UNIT_NAME,
    ]);
    const activeStep = runCmd("systemctl", [
      "--user",
      snap.wasActive ? "restart" : "stop",
      SYSTEMD_UNIT_NAME,
    ]);
    const ok = enableStep.status === 0 && activeStep.status === 0;
    return {
      ok,
      platform,
      servicePath: paths.systemdUnitPath,
      dryRun: false,
      installed: true,
      running: snap.wasActive && activeStep.status === 0,
      message: ok
        ? `Restored previous systemd unit ${SYSTEMD_UNIT_NAME} (enabled=${snap.wasEnabled}, active=${snap.wasActive})`
        : `Restored previous systemd unit, but systemctl rollback failed: ${activeStep.stderr || enableStep.stderr}`,
    };
  }
  return {
    ok: false,
    platform,
    servicePath: "",
    dryRun: false,
    installed: false,
    message: `Unsupported platform for service restore: ${platform}`,
  };
}

export function installService(
  paths: ServicePaths,
  opts: { dryRun?: boolean; platform?: NodeJS.Platform } = {},
): ServiceOperationResult {
  const platform = opts.platform ?? process.platform;
  const dryRun = Boolean(opts.dryRun);

  if (platform === "darwin") {
    const content = buildLaunchdPlist(paths);
    if (dryRun) {
      return {
        ok: true,
        platform,
        servicePath: paths.launchdPlistPath,
        dryRun: true,
        installed: false,
        message: `[dry-run] Would write ${paths.launchdPlistPath} and bootstrap ${LAUNCHD_LABEL}`,
        content,
      };
    }

    mkdirSync(dirname(paths.launchdPlistPath), { recursive: true });
    mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.launchdPlistPath, content, { mode: 0o644 });

    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const domain = `gui/${uid}`;
    runCmd("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`]);
    const boot = runCmd("launchctl", ["bootstrap", domain, paths.launchdPlistPath]);
    if (boot.status !== 0) {
      const legacy = runCmd("launchctl", ["load", "-w", paths.launchdPlistPath]);
      if (legacy.status !== 0) {
        return {
          ok: false,
          platform,
          servicePath: paths.launchdPlistPath,
          dryRun: false,
          installed: true,
          running: false,
          message: `Plist written, but launchctl failed: ${boot.stderr || legacy.stderr}`,
        };
      }
    }

    return {
      ok: true,
      platform,
      servicePath: paths.launchdPlistPath,
      dryRun: false,
      installed: true,
      running: true,
      message: `Installed and started launchd agent ${LAUNCHD_LABEL}`,
    };
  }

  if (platform === "linux") {
    const content = buildSystemdUnit(paths);
    if (dryRun) {
      return {
        ok: true,
        platform,
        servicePath: paths.systemdUnitPath,
        dryRun: true,
        installed: false,
        message: `[dry-run] Would write ${paths.systemdUnitPath} and enable/restart ${SYSTEMD_UNIT_NAME}`,
        content,
      };
    }

    mkdirSync(dirname(paths.systemdUnitPath), { recursive: true });
    mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.systemdUnitPath, content, { mode: 0o644 });

    runCmd("systemctl", ["--user", "daemon-reload"]);
    const enable = runCmd("systemctl", ["--user", "enable", SYSTEMD_UNIT_NAME]);
    const restart = runCmd("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
    if (enable.status !== 0 || restart.status !== 0) {
      return {
        ok: false,
        platform,
        servicePath: paths.systemdUnitPath,
        dryRun: false,
        installed: true,
        running: false,
        message: `Unit written, but systemctl failed: ${restart.stderr || enable.stderr}`,
      };
    }

    return {
      ok: true,
      platform,
      servicePath: paths.systemdUnitPath,
      dryRun: false,
      installed: true,
      running: true,
      message: `Installed and restarted systemd user service ${SYSTEMD_UNIT_NAME}`,
    };
  }

  return {
    ok: false,
    platform,
    servicePath: "",
    dryRun,
    installed: false,
    message: `Automatic background service install is not yet supported on ${platform}. Run "live-compact start --config ${paths.proxyConfigPath}" or use "live-compact run <client>".`,
  };
}

export function uninstallService(
  paths: ServicePaths,
  opts: { dryRun?: boolean; platform?: NodeJS.Platform } = {},
): ServiceOperationResult {
  const platform = opts.platform ?? process.platform;
  const dryRun = Boolean(opts.dryRun);

  if (platform === "darwin") {
    const exists = existsSync(paths.launchdPlistPath);
    if (dryRun) {
      return {
        ok: true,
        platform,
        servicePath: paths.launchdPlistPath,
        dryRun: true,
        installed: exists,
        message: exists
          ? `[dry-run] Would bootout ${LAUNCHD_LABEL} and remove ${paths.launchdPlistPath}`
          : `[dry-run] LaunchAgent not present`,
      };
    }

    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const bootout = runCmd("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
    if (exists && bootout.status !== 0) {
      runCmd("launchctl", ["unload", "-w", paths.launchdPlistPath]);
    }
    if (exists) {
      try {
        unlinkSync(paths.launchdPlistPath);
      } catch (err) {
        return {
          ok: false,
          platform,
          servicePath: paths.launchdPlistPath,
          dryRun: false,
          installed: true,
          message: `Failed to remove ${paths.launchdPlistPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    return {
      ok: true,
      platform,
      servicePath: paths.launchdPlistPath,
      dryRun: false,
      installed: false,
      running: false,
      message: `Stopped and removed launchd agent ${LAUNCHD_LABEL}`,
    };
  }

  if (platform === "linux") {
    const exists = existsSync(paths.systemdUnitPath);
    if (dryRun) {
      return {
        ok: true,
        platform,
        servicePath: paths.systemdUnitPath,
        dryRun: true,
        installed: exists,
        message: exists
          ? `[dry-run] Would disable ${SYSTEMD_UNIT_NAME} and remove ${paths.systemdUnitPath}`
          : `[dry-run] Systemd unit not present`,
      };
    }

    const disable = runCmd("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME]);
    if (exists) {
      try {
        unlinkSync(paths.systemdUnitPath);
      } catch (err) {
        return {
          ok: false,
          platform,
          servicePath: paths.systemdUnitPath,
          dryRun: false,
          installed: true,
          message: `Failed to remove ${paths.systemdUnitPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      runCmd("systemctl", ["--user", "daemon-reload"]);
    }
    if (exists && disable.status !== 0 && !/not loaded|does not exist/i.test(disable.stderr)) {
      return {
        ok: false,
        platform,
        servicePath: paths.systemdUnitPath,
        dryRun: false,
        installed: false,
        message: `Removed unit file, but systemctl disable reported: ${disable.stderr}`,
      };
    }
    return {
      ok: true,
      platform,
      servicePath: paths.systemdUnitPath,
      dryRun: false,
      installed: false,
      running: false,
      message: `Stopped and removed systemd user service ${SYSTEMD_UNIT_NAME}`,
    };
  }

  return {
    ok: true,
    platform,
    servicePath: "",
    dryRun,
    installed: false,
    message: `No managed background service on ${platform}`,
  };
}

export async function waitForLiveCompactHealth(
  host = "127.0.0.1",
  port = 3426,
  timeoutMs = 3000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const healthUrl = `http://${host}:${port}/_live_compact/health`;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(healthUrl, { signal: AbortSignal.timeout(400) });
      if (resp.ok) {
        const body = (await resp.json()) as { ok?: unknown; service?: unknown };
        if (body?.ok === true && body?.service === "live-compact-proxy") {
          return true;
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

export async function getServiceStatus(
  paths: ServicePaths,
  port?: number,
  platform: NodeJS.Platform = process.platform,
): Promise<{
  platform: string;
  servicePath: string;
  installed: boolean;
  healthy: boolean;
  healthUrl: string;
  proxyConfigExists: boolean;
  statsWriter?: {pending: number; dropped: number};
}> {
  let cfgHost = "127.0.0.1";
  let cfgPort = port ?? 3426;
  let proxyConfigExists = false;

  if (existsSync(paths.proxyConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.proxyConfigPath, "utf8")) as {
        host?: unknown;
        port?: unknown;
      };
      proxyConfigExists = true;
      if (typeof parsed.host === "string" && parsed.host) cfgHost = parsed.host;
      if (port === undefined && typeof parsed.port === "number" && parsed.port > 0) {
        cfgPort = parsed.port;
      }
    } catch {}
  }

  const servicePath =
    platform === "darwin"
      ? paths.launchdPlistPath
      : platform === "linux"
        ? paths.systemdUnitPath
        : "";
  const installed = Boolean(servicePath && existsSync(servicePath));
  const healthUrl = `http://${cfgHost}:${cfgPort}/_live_compact/health`;
  let healthy = false;
  let statsWriter: {pending: number; dropped: number} | undefined;
  try {
    const resp = await fetch(healthUrl, { signal: AbortSignal.timeout(500) });
    if (resp.ok) {
      const body = (await resp.json()) as { ok?: unknown; service?: unknown; statsWriter?: typeof statsWriter };
      healthy = body?.ok === true && body?.service === "live-compact-proxy";
      const writer = body?.statsWriter;
      if (healthy && writer && Number.isSafeInteger(writer.pending) && writer.pending >= 0 &&
          Number.isSafeInteger(writer.dropped) && writer.dropped >= 0) {
        statsWriter = { pending: writer.pending, dropped: writer.dropped };
      }
    }
  } catch {}

  return {
    platform,
    servicePath,
    installed,
    healthy,
    healthUrl,
    proxyConfigExists,
    ...(statsWriter && { statsWriter }),
  };
}
