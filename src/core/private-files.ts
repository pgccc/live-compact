import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync,
  rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function isPosix(): boolean {
  return process.platform !== "win32";
}

export function ensurePrivateDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (isPosix()) {
      chmodSync(dir, 0o700);
      const mode = statSync(dir).mode & 0o777;
      if ((mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function atomicWritePrivateFile(targetPath: string, data: string | Buffer): boolean {
  const dir = dirname(targetPath);
  if (!ensurePrivateDir(dir)) return false;
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600, flag: "wx" });
    if (isPosix()) {
      chmodSync(tmpPath, 0o600);
      const mode = statSync(tmpPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        try { unlinkSync(tmpPath); } catch {}
        return false;
      }
    }
    renameSync(tmpPath, targetPath);
    return true;
  } catch {
    try { unlinkSync(tmpPath); } catch {}
    return false;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readJsonRecord(path: string, failOnIo = false): Record<string, unknown> | undefined {
  try {
    if (!lstatSync(path).isFile()) {
      if (failOnIo) throw Error("Expected regular file");
      return undefined;
    }
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch (error) {
    // A genuinely missing or malformed legacy file can be initialized again.
    // Never replace a valid file with zero counters after a transient read error.
    if (failOnIo && !(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export class LockBusy extends Error {}

// Publish a populated directory so contenders can identify and recover dead owners.
export function withDirectoryLock<T>(root: string, name: string, operation: () => T): T {
  const lock = join(root, name);
  if (!ensurePrivateDir(root)) throw new Error("Cannot initialize private storage");
  if (existsSync(lock)) {
    if (!lstatSync(lock).isDirectory()) throw new Error("Invalid storage lock");
    const [pid] = readdirSync(lock);
    if (pid !== undefined) {
      if (!/^[1-9][0-9]*$/.test(pid)) throw new Error("Invalid storage lock owner");
      try {
        process.kill(Number(pid), 0);
        throw new LockBusy();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      rmdirSync(join(lock, pid));
    }
    rmdirSync(lock);
  }
  // Publish an already populated directory. Renaming over a non-empty
  // directory fails atomically even if two processes observed no lock.
  const staged = lock + "." + process.pid + "." + randomBytes(8).toString("hex");
  const owner = join(staged, String(process.pid));
  mkdirSync(staged, { mode: 0o700 });
  try {
    mkdirSync(owner, { mode: 0o700 });
    try {
      renameSync(staged, lock);
      try {
        return operation();
      } finally {
        renameSync(lock, staged);
      }
    } finally {
      rmdirSync(owner);
    }
  } finally {
    rmdirSync(staged);
  }
}
