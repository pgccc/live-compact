/**
 * Fail-closed private shadow storage, append-only session ledger,
 * quota rotation (default 256 MiB), stats persistence, and recall search.
 *
 * Security invariants (inspired by dsh-live-compact/shadow.js):
 * - POSIX directories created with 0700, files with 0600; verified after write.
 * - Atomic write via temp file + rename so readers never observe half-written JSON/text.
 * - SHA-256 read-back verification before any cut is allowed to commit.
 * - Quota rotation evicts oldest unreferenced files first; active ledger refs are protected.
 */

import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "./tokens.js";
import type { CutRecord, GlobalStats, ProtocolKind, SessionLedger, UsageObservation } from "./types.js";

const CUTS_LOG_MAX_BYTES = 1024 * 1024; // 1 MiB cap for cuts.jsonl

export interface ShadowWriteResult {
  ok: boolean;
  refId: string;
  fileName: string;
  fullPath: string;
  sha256: string;
  bytes: number;
  error?: string;
}

export interface ShadowRefMetadata {
  refId: string;
  sessionKey: string;
  protocol: string | null;
  agent: string | null;
  originalTokens: number | null;
  bytes: number;
  createdAt: string;
}

export interface RecallQuery {
  refId: string;
  sessionKey?: string;
  pattern?: string;
  startLine?: number;
  limit?: number;
}

export interface RecallResult {
  ok: boolean;
  status: "ok" | "missing" | "unreadable" | "invalid";
  refId: string;
  totalLines?: number;
  returnedLines?: number;
  startLine?: number;
  content?: string;
  message?: string;
}

function isPosix(): boolean {
  return process.platform !== "win32";
}

function ensurePrivateDir(dir: string): boolean {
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

function atomicWritePrivateFile(targetPath: string, data: string | Buffer): boolean {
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

export function sanitizeSessionId(sessionKey: string): string {
  return sha256Hex(sessionKey).slice(0, 24);
}

export function generateRefId(prefix = "cut"): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJsonRecord(path: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isReplayableCut(value: unknown): value is CutRecord {
  return isRecord(value) &&
    typeof value.spanHash === "string" &&
    typeof value.prevAnchorHash === "string" &&
    typeof value.cardText === "string" &&
    typeof value.spanLength === "number" &&
    Number.isInteger(value.spanLength) && value.spanLength > 0;
}

function readLedgerFile(path: string): SessionLedger | undefined {
  const ledger = readJsonRecord(path);
  if (!ledger || ledger.version !== 1 || typeof ledger.sessionKey !== "string" ||
    typeof ledger.createdAt !== "string" || typeof ledger.updatedAt !== "string" ||
    !Array.isArray(ledger.cuts)) return undefined;

  const { protocol } = ledger;
  if (protocol !== "anthropic" && protocol !== "responses" &&
    protocol !== "chat" && protocol !== "gemini") return undefined;

  return {
    version: 1,
    sessionKey: ledger.sessionKey,
    protocol,
    createdAt: ledger.createdAt,
    updatedAt: ledger.updatedAt,
    cuts: ledger.cuts.filter(isReplayableCut),
  };
}

function statNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeAgentStats(stats?: Record<string, unknown>): GlobalStats["byAgent"][string] {
  return {
    requests: statNumber(stats?.requests),
    cuts: statNumber(stats?.cuts),
    savedTokens: statNumber(stats?.savedTokens),
    inputTokens: statNumber(stats?.inputTokens),
    cacheReadTokens: statNumber(stats?.cacheReadTokens),
  };
}

function getAgentStats(stats: GlobalStats, agent: string) {
  if (Object.hasOwn(stats.byAgent, agent)) return stats.byAgent[agent]!;
  const bucket = normalizeAgentStats();
  stats.byAgent = { ...stats.byAgent, [agent]: bucket };
  return bucket;
}

export class ShadowStore {
  readonly rootDir: string;
  readonly shadowRoot: string;
  readonly ledgerRoot: string;
  readonly maxBytes: number;

  constructor(rootDir: string, maxBytes: number) {
    this.rootDir = resolve(rootDir);
    this.shadowRoot = join(this.rootDir, "shadow");
    this.ledgerRoot = join(this.rootDir, "ledgers");
    this.maxBytes = Math.max(1024 * 1024, maxBytes);
  }

  private sessionShadowDir(sessionKey: string): string {
    return join(this.shadowRoot, sanitizeSessionId(sessionKey));
  }

  private ledgerPath(sessionKey: string): string {
    return join(this.ledgerRoot, `${sanitizeSessionId(sessionKey)}.json`);
  }

  private statsPath(): string {
    return join(this.rootDir, "stats.json");
  }

  private cutsLogPath(): string {
    return join(this.rootDir, "cuts.jsonl");
  }

  /**
   * Collect every shadow filename still referenced by any ledger so rotation never deletes active refs.
   */
  private collectActiveRefs(): Set<string> {
    const active = new Set<string>();
    for (const ledger of this.listLedgers()) {
      const dir = this.sessionShadowDir(ledger.sessionKey);
      for (const cut of ledger.cuts) {
        if (typeof cut.shadowFile === "string" && cut.shadowFile) active.add(join(dir, cut.shadowFile));
      }
    }
    return active;
  }

  /**
   * Enforce shadowMaxBytes budget before committing a new backup.
   * Returns false (fail-closed) if enough space cannot be freed without deleting active refs.
   */
  private enforceQuota(incomingBytes: number, extraProtected?: ReadonlySet<string>): boolean {
    if (incomingBytes > this.maxBytes) return false;
    if (!existsSync(this.shadowRoot)) return true;
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let total = 0;

    try {
      for (const sessionFolder of readdirSync(this.shadowRoot)) {
        const sdir = join(this.shadowRoot, sessionFolder);
        let st;
        try { st = lstatSync(sdir); } catch { continue; }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        for (const fname of readdirSync(sdir)) {
          if (!fname.endsWith(".txt")) continue;
          const fpath = join(sdir, fname);
          try {
            const fst = lstatSync(fpath);
            if (!fst.isFile() || fst.isSymbolicLink()) continue;
            files.push({ path: fpath, size: fst.size, mtimeMs: fst.mtimeMs });
            total += fst.size;
          } catch {}
        }
      }
    } catch {
      return false;
    }

    if (total + incomingBytes <= this.maxBytes) return true;

    const activeRefs = this.collectActiveRefs();
    if (extraProtected) {
      for (const p of extraProtected) activeRefs.add(p);
    }
    // Feasibility check BEFORE deleting anything: never evict old backups if incoming still cannot fit
    let activeTotal = 0;
    for (const f of files) {
      if (activeRefs.has(f.path)) activeTotal += f.size;
    }
    if (activeTotal + incomingBytes > this.maxBytes) return false;

    const targetBytes = Math.floor(this.maxBytes * 0.8);
    // Evict oldest unreferenced backups first
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of files) {
      if (total + incomingBytes <= targetBytes) break;
      if (activeRefs.has(f.path)) continue;
      try {
        unlinkSync(f.path);
        const metaPath = f.path.replace(/\.txt$/, ".meta.json");
        if (existsSync(metaPath)) {
          try { unlinkSync(metaPath); } catch {}
        }
        total -= f.size;
      } catch {}
    }

    return total + incomingBytes <= this.maxBytes;
  }

  /**
   * Verify that a session's shadow backup file is still present and readable as a regular file.
   */
  hasBackup(sessionKey: string, fileName: string | undefined): boolean {
    if (!fileName || !/^[a-zA-Z0-9._-]+$/.test(fileName)) return false;
    const fullPath = join(this.sessionShadowDir(sessionKey), fileName);
    try {
      const st = lstatSync(fullPath);
      return st.isFile() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  }

  /**
   * Fail-closed backup write with SHA-256 read-back verification.
   */
  writeBackup(
    sessionKey: string,
    refId: string,
    body: string,
    meta: Record<string, unknown> = {},
    extraProtected?: ReadonlySet<string>,
  ): ShadowWriteResult {
    const buf = Buffer.from(body, "utf8");
    const expectedHash = sha256Hex(buf);
    const fileName = `${refId}.txt`;
    const dir = this.sessionShadowDir(sessionKey);
    const fullPath = join(dir, fileName);

    if (!ensurePrivateDir(this.rootDir) || !ensurePrivateDir(this.shadowRoot) || !ensurePrivateDir(dir)) {
      return {
        ok: false,
        refId,
        fileName,
        fullPath,
        sha256: expectedHash,
        bytes: buf.byteLength,
        error: "failed to initialize private shadow directory (0700)",
      };
    }

    if (!this.enforceQuota(buf.byteLength, extraProtected)) {
      return {
        ok: false,
        refId,
        fileName,
        fullPath,
        sha256: expectedHash,
        bytes: buf.byteLength,
        error: "shadow quota exceeded and active backups cannot be evicted",
      };
    }

    if (!atomicWritePrivateFile(fullPath, buf)) {
      return {
        ok: false,
        refId,
        fileName,
        fullPath,
        sha256: expectedHash,
        bytes: buf.byteLength,
        error: "atomic backup write failed",
      };
    }

    // Read-back SHA-256 verification
    try {
      const readBack = readFileSync(fullPath);
      if (readBack.byteLength !== buf.byteLength || sha256Hex(readBack) !== expectedHash) {
        try { unlinkSync(fullPath); } catch {}
        return {
          ok: false,
          refId,
          fileName,
          fullPath,
          sha256: expectedHash,
          bytes: buf.byteLength,
          error: "backup read-back SHA-256 mismatch",
        };
      }
    } catch {
      return {
        ok: false,
        refId,
        fileName,
        fullPath,
        sha256: expectedHash,
        bytes: buf.byteLength,
        error: "backup read-back failed",
      };
    }

    const metaPath = join(dir, `${refId}.meta.json`);
    atomicWritePrivateFile(
      metaPath,
      JSON.stringify(
        {
          refId,
          sessionKey: sanitizeSessionId(sessionKey),
          sha256: expectedHash,
          bytes: buf.byteLength,
          createdAt: new Date().toISOString(),
          ...meta,
        },
        null,
        2,
      ),
    );

    return {
      ok: true,
      refId,
      fileName,
      fullPath,
      sha256: expectedHash,
      bytes: buf.byteLength,
    };
  }

  readLedger(sessionKey: string, protocol: ProtocolKind): SessionLedger {
    const ledger = readLedgerFile(this.ledgerPath(sessionKey));
    if (ledger?.sessionKey === sessionKey && ledger.protocol === protocol) return ledger;
    const now = new Date().toISOString();
    return {
      version: 1,
      sessionKey,
      protocol,
      createdAt: now,
      updatedAt: now,
      cuts: [],
    };
  }

  saveLedger(ledger: SessionLedger): boolean {
    ledger.updatedAt = new Date().toISOString();
    return atomicWritePrivateFile(
      this.ledgerPath(ledger.sessionKey),
      JSON.stringify(ledger, null, 2),
    );
  }

  listLedgers(): SessionLedger[] {
    if (!existsSync(this.ledgerRoot)) return [];
    const out: SessionLedger[] = [];
    try {
      for (const name of readdirSync(this.ledgerRoot)) {
        if (!name.endsWith(".json")) continue;
        const ledger = readLedgerFile(join(this.ledgerRoot, name));
        if (ledger) out.push(ledger);
      }
    } catch {}
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  }

  /** List metadata sidecars across sessions without loading archived text. */
  listRecentRefs(limit = 20): ShadowRefMetadata[] {
    let sessions;
    try {
      sessions = readdirSync(this.shadowRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const refs: Array<{ ref: ShadowRefMetadata; timestamp: number }> = [];
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const dir = join(this.shadowRoot, session.name);
      let files;
      try {
        files = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith(".meta.json")) continue;
        const meta = readJsonRecord(join(dir, file.name));
        if (!meta) continue;
        const { refId, sessionKey, protocol, agent, originalTokens, bytes, createdAt } = meta;
        if (typeof refId !== "string" || typeof sessionKey !== "string" ||
          typeof bytes !== "number" || !Number.isFinite(bytes) || typeof createdAt !== "string") continue;
        const timestamp = Date.parse(createdAt);
        if (!Number.isFinite(timestamp)) continue;

        refs.push({
          timestamp,
          ref: {
            refId,
            sessionKey,
            protocol: typeof protocol === "string" ? protocol : null,
            agent: typeof agent === "string" ? agent : null,
            originalTokens: typeof originalTokens === "number" && Number.isFinite(originalTokens)
              ? originalTokens
              : null,
            bytes,
            createdAt,
          },
        });
      }
    }

    refs.sort((a, b) => b.timestamp - a.timestamp);
    return refs.slice(0, Math.max(0, limit)).map(({ ref }) => ref);
  }

  /**
   * Recall original text by refId, optionally scoped to a session and filtered by regex or line range.
   */
  recall(query: RecallQuery): RecallResult {
    const refId = String(query.refId || "").trim();
    if (!refId || !/^[a-zA-Z0-9._-]+$/.test(refId)) {
      return { ok: false, status: "invalid", refId, message: "Invalid ref_id format" };
    }

    let foundPath: string | null = null;
    if (query.sessionKey) {
      const candidate = join(this.sessionShadowDir(query.sessionKey), `${refId}.txt`);
      if (existsSync(candidate)) foundPath = candidate;
    } else if (existsSync(this.shadowRoot)) {
      // Locate exact refId across session subdirectories (refIds contain random entropy)
      try {
        for (const folder of readdirSync(this.shadowRoot)) {
          const candidate = join(this.shadowRoot, folder, `${refId}.txt`);
          if (existsSync(candidate)) {
            foundPath = candidate;
            break;
          }
        }
      } catch {}
    }

    if (!foundPath) {
      return {
        ok: false,
        status: "missing",
        refId,
        message: `Backup ${refId} not found (missing or expired). Re-read source directly.`,
      };
    }

    let raw: string;
    try {
      const st = lstatSync(foundPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, status: "unreadable", refId, message: "Refusing non-regular backup file" };
      }
      raw = readFileSync(foundPath, "utf8");
    } catch {
      return { ok: false, status: "unreadable", refId, message: "Failed to read backup file" };
    }

    const lines = raw.split("\n");
    const totalLines = lines.length;
    // A NaN limit would make every bound comparison false and return all
    // matching lines; fractional values would produce fractional line numbers.
    const limit =
      query.limit !== undefined && Number.isFinite(query.limit)
        ? Math.max(1, Math.min(400, Math.trunc(query.limit)))
        : query.limit !== undefined && query.limit > 0
          ? 400
          : 120;

    if (query.pattern) {
      let re: RegExp;
      try {
        re = new RegExp(query.pattern, "i");
      } catch {
        return { ok: false, status: "invalid", refId, message: "Invalid regex pattern" };
      }
      const matched: string[] = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (re.test(lines[i]!)) {
          matched.push(`${i + 1}: ${lines[i]}`);
          if (matched.length >= limit) break;
        }
      }
      return {
        ok: true,
        status: "ok",
        refId,
        totalLines,
        returnedLines: matched.length,
        startLine: 1,
        content: matched.length > 0 ? matched.join("\n") : "(no matching lines)",
      };
    }

    const startLine =
      query.startLine !== undefined && Number.isFinite(query.startLine)
        ? Math.max(1, Math.trunc(query.startLine))
        : 1;
    const slice = lines.slice(startLine - 1, startLine - 1 + limit);
    const numbered = slice.map((line, idx) => `${startLine + idx}: ${line}`);
    return {
      ok: true,
      status: "ok",
      refId,
      totalLines,
      returnedLines: slice.length,
      startLine,
      content: numbered.join("\n"),
    };
  }

  readStats(): GlobalStats {
    const stats = readJsonRecord(this.statsPath());
    const agents = isRecord(stats?.byAgent) ? Object.entries(stats.byAgent) : [];
    return {
      totalRequests: statNumber(stats?.totalRequests),
      modifiedRequests: statNumber(stats?.modifiedRequests),
      totalNewCuts: statNumber(stats?.totalNewCuts),
      totalReplayedCuts: statNumber(stats?.totalReplayedCuts),
      totalSavedTokens: statNumber(stats?.totalSavedTokens),
      totalRewriteTokens: statNumber(stats?.totalRewriteTokens),
      totalCompactMs: statNumber(stats?.totalCompactMs),
      totalInputTokens: statNumber(stats?.totalInputTokens),
      totalCacheReadTokens: statNumber(stats?.totalCacheReadTokens),
      totalCacheWriteTokens: statNumber(stats?.totalCacheWriteTokens),
      byAgent: Object.fromEntries(agents.flatMap(([agent, bucket]) =>
        isRecord(bucket) ? [[agent, normalizeAgentStats(bucket)]] : [],
      )),
      updatedAt: typeof stats?.updatedAt === "string" ? stats.updatedAt : new Date().toISOString(),
    };
  }

  recordRequestStats(evt: {
    agent?: string;
    modified: boolean;
    newCuts: number;
    replayedCuts: number;
    savedTokens: number;
    rewriteTokens?: number;
    compactMs?: number;
  }): void {
    const stats = this.readStats();
    const agentKey = evt.agent || "unknown";
    stats.totalRequests += 1;
    if (evt.modified) stats.modifiedRequests += 1;
    stats.totalNewCuts += evt.newCuts;
    stats.totalReplayedCuts += evt.replayedCuts;
    stats.totalSavedTokens += evt.savedTokens;
    stats.totalRewriteTokens += evt.rewriteTokens ?? 0;
    stats.totalCompactMs += evt.compactMs ?? 0;

    const bucket = getAgentStats(stats, agentKey);
    bucket.requests += 1;
    bucket.cuts += evt.newCuts;
    bucket.savedTokens += evt.savedTokens;
    stats.updatedAt = new Date().toISOString();

    atomicWritePrivateFile(this.statsPath(), JSON.stringify(stats, null, 2));
  }

  recordUsage(obs: UsageObservation): void {
    const stats = this.readStats();
    const agentKey = obs.agent || "unknown";
    const input = obs.inputTokens ?? 0;
    const cacheRead = obs.cacheReadTokens ?? 0;
    const cacheWrite = obs.cacheWriteTokens ?? 0;

    stats.totalInputTokens += input;
    stats.totalCacheReadTokens += cacheRead;
    stats.totalCacheWriteTokens += cacheWrite;

    const bucket = getAgentStats(stats, agentKey);
    bucket.inputTokens += input;
    bucket.cacheReadTokens += cacheRead;
    stats.updatedAt = new Date().toISOString();

    atomicWritePrivateFile(this.statsPath(), JSON.stringify(stats, null, 2));
  }

  appendCutLog(entry: Record<string, unknown>): void {
    if (!ensurePrivateDir(this.rootDir)) return;
    const logPath = this.cutsLogPath();
    try {
      if (existsSync(logPath) && statSync(logPath).size > CUTS_LOG_MAX_BYTES) {
        const lines = readFileSync(logPath, "utf8").trim().split("\n");
        atomicWritePrivateFile(logPath, `${lines.slice(-500).join("\n")}\n`);
      }
      appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, {
        mode: 0o600,
      });
    } catch {}
  }
}
