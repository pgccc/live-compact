import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { resolveConfig } from "../core/config.js";
import { SINGLE_FILE, VERSION } from "../version.js";
import { listEnabledClients, readProxyConfig, resolveClientPaths } from "./clients.js";
import { resolveServicePaths } from "./service.js";

const HEADER = "// live-compact standalone runtime v";

// Homebrew upgrades may delete the versioned Cellar path in process.execPath.
export function runtimeNode(): string {
  for (const bin of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
    try {
      if (realpathSync(bin) === realpathSync(process.execPath)) return bin;
    } catch {}
  }
  return process.execPath;
}

function checkPath(path: string, directory = false): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !(directory ? st.isDirectory() : st.isFile())) {
    throw Error(`拒绝替换链接或非普通路径 ${path}`);
  }
}

function availablePort(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", err => {
      if (port && (err as NodeJS.ErrnoException).code === "EADDRINUSE") resolve(availablePort(0));
      else reject(err);
    });
    server.listen(port, "127.0.0.1", () => {
      const selected = server.address();
      server.close(() => {
        if (selected && typeof selected === "object") resolve(selected.port);
        else reject(Error("没有可用的本机端口"));
      });
    });
  });
}

function replaceRuntime(path: string, data: Buffer): void {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, data, { flag:"wx", mode:0o700 });
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function invoke(entry: string, args: string[]): void {
  const result = spawnSync(process.execPath, [entry, ...args], { stdio:"inherit", timeout:120_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error("操作未成功，请检查上方提示。");
}

/** Explicit user action only. No install-time hook runs when used as a dependency. */
export async function setupCodex(entry: string, uninstall: boolean, dryRun: boolean): Promise<void> {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major! < 22 || (major === 22 && minor! < 18)) throw Error("请使用 Node.js 22.18 或更新版本。");
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw Error("常驻安装支持 macOS 和 Linux。其他系统可使用 run codex。");
  }

  const {shadowDir} = resolveConfig();
  const source = SINGLE_FILE ? entry : join(dirname(entry), "live-compact.mjs");
  const dest = join(shadowDir, "live-compact.mjs");
  const paths = resolveClientPaths({shadowDir, cliEntryPath:dest});
  const service = resolveServicePaths({shadowDir, cliEntryPath:dest});
  const unit = process.platform === "darwin" ? service.launchdPlistPath : service.systemdUnitPath;
  checkPath(shadowDir, true);
  checkPath(paths.stateDir, true);
  checkPath(dirname(paths.codexConfigPath), true);
  for (const path of [dest, unit, paths.codexConfigPath, paths.proxyConfigPath, paths.stateFilePath]) checkPath(path);

  const previous = existsSync(dest) ? readFileSync(dest) : null;
  if (previous && !previous.subarray(0,128).toString().includes(HEADER)) {
    throw Error(`已有非本程序文件，未覆盖 ${dest}`);
  }
  const clients = listEnabledClients(paths);
  if (uninstall && !previous) {
    console.log("没有单文件安装记录，未修改任何配置。");
    return;
  }
  if (!previous && (existsSync(unit) || clients.length)) {
    throw Error("已有独立接入，请使用原来的 live-compact disable 撤销后再安装。");
  }
  if (uninstall && clients.some(c => c !== "codex")) {
    throw Error("其他客户端仍在使用此运行文件，请先用 disable 撤销对应接入。");
  }
  const proxy = readProxyConfig(paths.proxyConfigPath);
  const port = previous ? proxy.port ?? 3426 : await availablePort(proxy.port ?? 3426);
  const args = uninstall ? ["disable","codex"] : ["enable","codex","--host","127.0.0.1","--port",String(port)];
  if (dryRun) {
    console.log(`[dry-run] ${uninstall ? "移除" : "安装"} ${dest}`);
    invoke(source, [...args,"--dry-run"]);
    return;
  }

  const artifact = readFileSync(source);
  if (!artifact.subarray(0,128).toString().includes(HEADER)) throw Error("单文件安装包无效。");
  mkdirSync(shadowDir, {recursive:true,mode:0o700});
  const lock = join(shadowDir, "install.lock");
  writeFileSync(lock, String(process.pid), {flag:"wx",mode:0o600});
  try {
    if (uninstall) {
      invoke(source, args);
      if (listEnabledClients(paths).length || existsSync(unit)) throw Error("撤销未完成，已保留运行文件。");
      unlinkSync(dest);
      console.log("已撤销 Codex 接入并移除自启，保留本地历史与统计。");
      return;
    }
    console.log(`Live Compact ${VERSION} · 仅接入 Codex，保留原模型和上游。`);
    const changed = !previous?.equals(artifact);
    if (changed) replaceRuntime(dest, artifact);
    try {
      invoke(dest, args);
    } catch (err) {
      if (changed && previous) replaceRuntime(dest, previous);
      else if (!previous && !existsSync(unit) && !listEnabledClients(paths).length) unlinkSync(dest);
      throw err;
    }
    console.log("安装完成。重新打开 Codex 后照常使用，登录时会自动启动。");
    console.log(`状态    node "${dest}" status\n卸载    node "${dest}" uninstall`);
  } finally {
    unlinkSync(lock);
  }
}
