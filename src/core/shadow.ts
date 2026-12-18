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
  rmdirSync,
  utimesSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { modelLabel, sha256Hex } from "./tokens.js";
import { addModelCounts, readHistory, readModelCounts, recordStep, validModelName } from "./history.js";
import { compressionTotals } from "./statistics.js";
import type { CutRecord, DecisionDiagnostics, GlobalStats, ProtocolKind, SessionLedger, UsageObservation } from "./types.js";

const CUTS_LOG_MAX_BYTES = 1024 * 1024; // 1 MiB cap for cuts.jsonl

const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const SESSION_FOLDER = /^[0-9a-f]{24}$/;
const BACKUP_NAME = /^[a-zA-Z0-9._-]+\.txt$/;

interface BackupFile {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface CleanupReport {
  days: number;
  bytes: number;
  maxBytes: number;
  files: number;
  activeLedgers: number;
  expiredLedgers: number;
  reclaimableBytes: number;
  reclaimableFiles: number;
  removedBytes: number;
  removedFiles: number;
  removedLedgers: number;
}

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
  const bytes = prefix === "cut" || prefix === "agy" ? 16 : 4;
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(bytes).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJsonRecord(path: string): Record<string, unknown> | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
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
    typeof value.refId === "string" && typeof value.shadowFile === "string" && value.shadowFile === value.refId + ".txt" &&
    BACKUP_NAME.test(value.shadowFile) &&
    typeof value.shadowSha256 === "string" && /^[a-f0-9]{64}$/.test(value.shadowSha256) &&
    typeof value.shadowBytes === "number" && Number.isSafeInteger(value.shadowBytes) && value.shadowBytes >= 0 &&
    typeof value.spanLength === "number" &&
    Number.isInteger(value.spanLength) && value.spanLength > 0;
}

function readLedgerFile(path: string, strict = false): SessionLedger | undefined {
  const ledger = readJsonRecord(path);
  if (!ledger || ledger.version !== 1 || typeof ledger.sessionKey !== "string" ||
    typeof ledger.createdAt !== "string" || typeof ledger.updatedAt !== "string" ||
    !Array.isArray(ledger.cuts)) return undefined;

  if (strict && !ledger.cuts.every(isReplayableCut)) return undefined;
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

/** Persist only numeric scheduling signals and reason codes from host integrations. */
function normalizeDecision(value: unknown): DecisionDiagnostics | undefined {
  if (!isRecord(value)) return;
  const result: DecisionDiagnostics = {};
  if (typeof value.reason === "string" && /^[a-z0-9-]{1,64}$/.test(value.reason)) result.reason = value.reason;
  if (typeof value.predictive === "boolean") result.predictive = value.predictive;
  if (value.cleanupPending === true) result.cleanupPending = true;
  for (const key of ["total", "window", "growth", "projected", "cooldownRemaining", "keep", "target",
    "protectedTokens", "eligibleTokens", "plannedSavings", "pendingTokens", "inputMargin", "warmTokens", "cacheRatio", "recallTokens", "after"] as const) {
    const v = value[key];
    if (typeof v === "number" && Number.isFinite(v)) result[key] = v;
  }
  return result;
}

// Legacy modifiedRequests includes replay. Only complete new counters can supply
// a denominator, and rates are always derived from those counters.
function requestActivity(value: unknown, event?: { newCuts: number; recallTokens?: number }): GlobalStats["activity"] {
  const raw = isRecord(value) ? value : {};
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  let requests = 0, compactedRequests = 0, recallRequests = 0, recallTokens = 0;
  if (count(raw.requests) && count(raw.compactedRequests) && count(raw.recallRequests) && count(raw.recallTokens)
      && raw.compactedRequests <= raw.requests && raw.recallRequests <= raw.requests
      && raw.recallTokens >= raw.recallRequests && (!!raw.recallTokens === !!raw.recallRequests)) {
    ({ requests, compactedRequests, recallRequests, recallTokens } = raw);
  }
  if (event) {
    requests++;
    if (event.newCuts > 0) compactedRequests++;
    if (count(event.recallTokens) && event.recallTokens > 0) {
      recallRequests++;
      recallTokens += event.recallTokens;
    }
  }
  return {
    requests, compactedRequests, recallRequests, recallTokens,
    triggerRate: requests ? compactedRequests / requests : null,
    recallRate: requests ? recallRequests / requests : null,
  };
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

  // A batch passes the same protection set to each write. Cache only that
  // batch's total, invalidated by other writers and never reused for cleanup.
  private readonly batchTotals = new WeakMap<ReadonlySet<string>, { bytes: number; revision: string }>();
  private readonly verified = new Map<string, string>();
  private readonly ledgerVersions = new WeakMap<SessionLedger, string | null>();

  private revision(): string {
    return join(this.shadowRoot, ".revision");
  }

  // Serialize rotation, explicit cleanup and ledger publication across processes.
  // A contended writer simply declines the cut. An abandoned owner directory
  // is recoverable after its process exits, without polling or arbitrary TTLs.
  private exclusive<T>(operation: () => T): T {
    const lock = join(this.rootDir, ".shadow-lock");
    if (!ensurePrivateDir(this.rootDir)) throw new Error("Cannot initialize private storage");
    if (existsSync(lock)) {
      if (!lstatSync(lock).isDirectory()) throw new Error("Invalid shadow lock");
      const [pid] = readdirSync(lock);
      if (pid !== undefined) {
        if (!/^[1-9][0-9]*$/.test(pid)) throw new Error("Invalid shadow lock owner");
        try {
          process.kill(Number(pid), 0);
          throw new Error("Shadow storage busy");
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

  private inventory(): BackupFile[] {
    const files: BackupFile[] = [];
    if (!existsSync(this.shadowRoot)) return files;
    if (!lstatSync(this.shadowRoot).isDirectory()) throw new Error("Invalid shadow directory");
    for (const folder of readdirSync(this.shadowRoot, { withFileTypes: true })) {
      if (!folder.isDirectory() || !SESSION_FOLDER.test(folder.name)) continue;
      const dir = join(this.shadowRoot, folder.name);
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !BACKUP_NAME.test(file.name)) continue;
        const path = join(dir, file.name);
        const st = lstatSync(path);
        if (st.isFile()) files.push({ path, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
    return files;
  }

  private protection(cutoff: number, extra?: ReadonlySet<string>) {
    const refs = new Set(extra);
    const uncertain = new Set<string>();
    const expired: string[] = [];
    let active = 0;
    if (existsSync(this.ledgerRoot)) {
      if (!lstatSync(this.ledgerRoot).isDirectory()) throw new Error("Invalid ledger directory");
      for (const file of readdirSync(this.ledgerRoot, { withFileTypes: true })) {
        if (!/^[0-9a-f]{24}\.json$/.test(file.name)) continue;
        const id = basename(file.name, ".json");
        const path = join(this.ledgerRoot, file.name);
        const ledger = file.isFile() ? readLedgerFile(path, true) : undefined;
        if (!ledger || sanitizeSessionId(ledger.sessionKey) !== id) {
          // Without a valid ledger it is unsafe to infer which files are free.
          uncertain.add(join(this.shadowRoot, id));
          continue;
        }
        if (lstatSync(path).mtimeMs < cutoff) {
          expired.push(path);
          continue;
        }
        active++;
        for (const cut of ledger.cuts) {
          if (typeof cut.shadowFile === "string" && BACKUP_NAME.test(cut.shadowFile)) {
            refs.add(join(this.shadowRoot, id, cut.shadowFile));
          }
        }
      }
    }
    return { active, expired, protected: (f: BackupFile) => refs.has(f.path) || uncertain.has(dirname(f.path)) };
  }

  private removeBackup(path: string): void {
    unlinkSync(path);
    this.verified.delete(path);
    const sidecar = path.replace(/\.txt$/, ".meta.json");
    if (existsSync(sidecar)) unlinkSync(sidecar);
  }

  /** Preview is strictly read-only. Apply rescans under the writer lock. */
  cleanup(options: { apply?: boolean; days?: number } = {}): CleanupReport {
    const days = options.days ?? RETENTION_DAYS;
    if (!Number.isSafeInteger(days) || days < 1) throw new RangeError("days must be a positive integer");
    const run = () => {
      const cutoff = Date.now() - days * DAY_MS;
      const files = this.inventory();
      const policy = this.protection(cutoff);
      const candidates = files.filter(f => f.mtimeMs < cutoff && !policy.protected(f));
      const report: CleanupReport = {
        days, bytes: files.reduce((sum, f) => sum + f.size, 0), maxBytes: this.maxBytes, files: files.length,
        activeLedgers: policy.active, expiredLedgers: policy.expired.length,
        reclaimableBytes: candidates.reduce((sum, f) => sum + f.size, 0), reclaimableFiles: candidates.length,
        removedBytes: 0, removedFiles: 0, removedLedgers: 0,
      };
      if (options.apply) {
        for (const path of policy.expired) {
          unlinkSync(path);
          report.removedLedgers++;
        }
        for (const f of candidates) {
          this.removeBackup(f.path);
          report.removedFiles++;
          report.removedBytes += f.size;
        }
      }
      return report;
    };
    return options.apply ? this.exclusive(run) : run();
  }

  private reserve(incoming: number, extra?: ReadonlySet<string>): boolean {
    if (incoming > this.maxBytes) return false;
    const cached = extra && this.batchTotals.get(extra);
    let total: number;
    if (cached && readFileSync(this.revision(), "utf8") === cached.revision && cached.bytes + incoming <= this.maxBytes) {
      total = cached.bytes;
    } else {
      const files = this.inventory();
      total = files.reduce((sum, f) => sum + f.size, 0);
      if (total + incoming > this.maxBytes) {
        const policy = this.protection(Date.now() - RETENTION_DAYS * DAY_MS, extra);
        const reclaimable = files.filter(f => !policy.protected(f));
        // Check feasibility before deleting anything.
        if (total + incoming - reclaimable.reduce((sum, f) => sum + f.size, 0) > this.maxBytes) return false;
        const target = Math.floor(this.maxBytes * 0.8);
        for (const f of reclaimable.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
          if (total + incoming <= target) break;
          this.removeBackup(f.path);
          total -= f.size;
        }
      }
    }
    const revision = randomBytes(16).toString("hex");
    if (!atomicWritePrivateFile(this.revision(), revision)) return false;
    if (extra) this.batchTotals.set(extra, { bytes: total + incoming, revision });
    return true;
  }

  /** Only pass paths written by an unpublished batch, never the session's existing references. */
  discardBackups(paths: ReadonlySet<string>): boolean {
    if (!paths.size) return true;
    try {
      return this.exclusive(() => {
        for (const path of paths) {
          const dir = dirname(path);
          if (dirname(dir) !== this.shadowRoot || !SESSION_FOLDER.test(basename(dir)) ||
            !BACKUP_NAME.test(basename(path))) return false;
          if (!existsSync(path)) continue;
          if (!lstatSync(this.shadowRoot).isDirectory() || !lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) return false;
          this.removeBackup(path);
        }
        return true;
      });
    } catch {
      return false;
    }
  }

  /** Cache successful hashes for unchanged files only. No archived content stays in memory. */
  hasBackup(sessionKey: string, fileName: string | undefined, hash?: string, bytes?: number): boolean {
    if (!fileName || !BACKUP_NAME.test(fileName)) return false;
    const dir = this.sessionShadowDir(sessionKey);
    const path = join(dir, fileName);
    try {
      if (!lstatSync(this.shadowRoot).isDirectory() || !lstatSync(dir).isDirectory()) return false;
      const st = lstatSync(path, { bigint: true });
      if (!st.isFile() || (bytes !== undefined && Number(st.size) !== bytes)) return false;
      const sidecar = path.replace(/\.txt$/, ".meta.json");
      const metaStat = lstatSync(sidecar, { bigint: true });
      if (!metaStat.isFile()) return false;
      const stamp = [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size, hash,
        metaStat.ino, metaStat.ctimeNs, metaStat.mtimeNs, metaStat.size].join("/");
      if (this.verified.get(path) === stamp) return true;
      const meta = readJsonRecord(sidecar);
      if (!meta || meta.sessionKey !== basename(dir) || meta.refId !== basename(fileName, ".txt") ||
        meta.bytes !== Number(st.size) || (hash !== undefined && hash !== meta.sha256) ||
        sha256Hex(readFileSync(path)) !== meta.sha256) return false;
      if (this.verified.size >= 1024) this.verified.delete(this.verified.keys().next().value!);
      this.verified.set(path, stamp);
      return true;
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

    const result = { refId, fileName, fullPath, sha256: expectedHash, bytes: buf.byteLength };
    const fail = (error: string) => ({ ...result, ok: false, error });
    if (!sessionKey || !BACKUP_NAME.test(fileName)) return fail("invalid backup reference");

    try {
      const sidecar = JSON.stringify({
        createdAt: new Date().toISOString(), ...meta,
        refId, sessionKey: sanitizeSessionId(sessionKey), sha256: expectedHash, bytes: buf.byteLength,
      });
      return this.exclusive(() => {
        if (!ensurePrivateDir(this.shadowRoot) || !ensurePrivateDir(dir)) return fail("invalid shadow directory");
        if (existsSync(fullPath)) return fail("duplicate backup reference");
        if (!this.reserve(buf.byteLength, extraProtected)) return fail("shadow quota exceeded or unavailable");
        if (!atomicWritePrivateFile(fullPath, buf)) return fail("atomic backup write failed");
        if (!atomicWritePrivateFile(join(dir, refId + ".meta.json"), sidecar) ||
          !this.hasBackup(sessionKey, fileName, expectedHash, buf.byteLength)) {
          this.removeBackup(fullPath);
          return fail("backup verification or metadata write failed");
        }
        return { ...result, ok: true };
      });
    } catch {
      return fail("shadow storage busy or unavailable");
    }
  }

  /** Bound the read before loading data. Both sidecar and content must match the requested session. */
  readVerifiedBackup(sessionKey: string, refId: string, maxBytes: number):
      { body: string; meta: Record<string, unknown> } | undefined {
    if (!sessionKey || !refId || !BACKUP_NAME.test(refId + ".txt") ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) return;
    return this.readArchive(this.sessionShadowDir(sessionKey), refId, maxBytes);
  }

  private readArchive(dir: string, refId: string, maxBytes: number) {
    try {
      if (!lstatSync(this.shadowRoot).isDirectory() || !lstatSync(dir).isDirectory()) return;
      const path = join(dir, refId + ".txt");
      const st = lstatSync(path);
      if (!st.isFile() || st.size > maxBytes) return;
      const meta = readJsonRecord(join(dir, refId + ".meta.json"));
      if (!meta || meta.refId !== refId || meta.sessionKey !== basename(dir) || meta.bytes !== st.size) return;
      const buf = readFileSync(path);
      if (buf.byteLength !== st.size || meta.sha256 !== sha256Hex(buf)) return;
      return { body: buf.toString("utf8"), meta };
    } catch {
      return;
    }
  }

  readLedger(sessionKey: string, protocol: ProtocolKind): SessionLedger {
    const path = this.ledgerPath(sessionKey);
    const ledger = readLedgerFile(path);
    if (ledger?.sessionKey === sessionKey && ledger.protocol === protocol) {
      // Replay is activity even if no new cut was saved. Keep the JSON timestamp
      // as the last commit, and lease via mtime at most once per hour.
      try {
        if (Date.now() - lstatSync(path).mtimeMs >= DAY_MS / 24) {
          this.exclusive(() => {
            const now = new Date();
            if (lstatSync(path).isFile()) utimesSync(path, now, now);
          });
        }
        this.ledgerVersions.set(ledger, sha256Hex(JSON.stringify(ledger)));
        return ledger;
      } catch {
        // Never replay stale refs if a concurrent cleanup claimed this ledger.
      }
    }
    const now = new Date().toISOString();
    const empty: SessionLedger = { version: 1, sessionKey, protocol, createdAt: now, updatedAt: now, cuts: [] };
    this.ledgerVersions.set(empty, null);
    return empty;
  }

  saveLedger(ledger: SessionLedger): boolean {
    try {
      return this.exclusive(() => {
        // A concurrent compaction or cleanup must not be overwritten by a stale request.
        const path = this.ledgerPath(ledger.sessionKey);
        const expected = this.ledgerVersions.get(ledger);
        if (expected !== undefined) {
          const current = readLedgerFile(path);
          if ((current ? sha256Hex(JSON.stringify(current)) : null) !== expected) return false;
        }
        // Recheck under the rotation lock, including earlier cards in this batch.
        if (ledger.cuts.some(c => !this.hasBackup(ledger.sessionKey, c.shadowFile, c.shadowSha256, c.shadowBytes))) {
          return false;
        }
        const updatedAt = new Date().toISOString();
        const ok = atomicWritePrivateFile(path, JSON.stringify({ ...ledger, updatedAt }, null, 2));
        if (ok) {
          ledger.updatedAt = updatedAt;
          this.ledgerVersions.set(ledger, sha256Hex(JSON.stringify(ledger)));
        }
        return ok;
      });
    } catch {
      return false;
    }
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
  listRecentRefs(limit = 20, scope?: string): ShadowRefMetadata[] {
    let sessions;
    try {
      sessions = readdirSync(this.shadowRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const refs: Array<{ ref: ShadowRefMetadata; timestamp: number }> = [];
    for (const session of sessions) {
      if (!session.isDirectory() || !SESSION_FOLDER.test(session.name) ||
        (scope !== undefined && sanitizeSessionId(scope) !== session.name)) continue;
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
        if (typeof refId !== "string" || typeof sessionKey !== "string" || sessionKey !== session.name ||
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
    if (query.sessionKey !== undefined) {
      const candidate = join(this.sessionShadowDir(query.sessionKey), `${refId}.txt`);
      if (existsSync(candidate)) foundPath = candidate;
    } else if (existsSync(this.shadowRoot)) {
      // Locate exact refId across session subdirectories (refIds contain random entropy)
      try {
        for (const folder of readdirSync(this.shadowRoot)) {
          if (!SESSION_FOLDER.test(folder)) continue;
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

    const archive = this.readArchive(dirname(foundPath), refId, Number.MAX_SAFE_INTEGER);
    if (!archive) {
      return { ok: false, status: "unreadable", refId, message: "Backup failed integrity check" };
    }
    const raw = archive.body;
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

  readStats(strict = false, now = new Date()): GlobalStats {
    const stats = readJsonRecord(this.statsPath());
    if (strict && !stats && existsSync(this.statsPath())) throw Error("Unreadable stats.json");
    const activity = requestActivity(stats?.activity);
    const agents = isRecord(stats?.byAgent) ? Object.entries(stats.byAgent) : [];
    return {
      history: readHistory(stats?.history, now),
      byModel: readModelCounts(stats?.byModel),
      lastDecision: normalizeDecision(stats?.lastDecision),
      activity,
      totalBatches: Math.max(activity.compactedRequests, statNumber(stats?.totalBatches)),
      compression: compressionTotals(stats?.compression),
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
    decision?: DecisionDiagnostics;
    agent?: string;
    model?: string;
    modified: boolean;
    newCuts: number;
    replayedCuts: number;
    savedTokens: number;
    originalTokens?: number;
    rewriteTokens?: number;
    compactMs?: number;
  }): void {
    const now = new Date();
    const stats = this.readStats(false, now);
    const label = evt.newCuts && typeof evt.model === "string" ? modelLabel(evt.model.trim()) : "";
    const model = validModelName(label) ? label : undefined;
    stats.history = recordStep(stats.history, now, evt.newCuts, evt.savedTokens, model);
    const agentKey = evt.agent || "unknown";
    // Only integrations reporting every decision supply an unbiased request
    // count. The AGY tool hook records successful replacements alone.
    if (evt.decision) {
      stats.lastDecision = normalizeDecision(evt.decision);
      stats.activity = requestActivity(stats.activity, { newCuts: evt.newCuts, recallTokens: stats.lastDecision?.recallTokens });
    }
    stats.totalRequests += 1;
    if (evt.modified) stats.modifiedRequests += 1;
    if (evt.newCuts > 0) {
      stats.totalBatches++;
      if (model) addModelCounts(stats.byModel, model, { batches: 1, savedTokens: evt.savedTokens });
      const { originalTokens, savedTokens } = evt;
      if (originalTokens !== undefined && Number.isSafeInteger(originalTokens) && originalTokens > 0 &&
          Number.isSafeInteger(savedTokens) && savedTokens >= 0 && savedTokens <= originalTokens) {
        stats.compression.batches++;
        stats.compression.originalTokens += originalTokens;
        stats.compression.savedTokens += savedTokens;
      }
    }
    stats.totalNewCuts += evt.newCuts;
    stats.totalReplayedCuts += evt.replayedCuts;
    if (evt.newCuts > 0) stats.totalSavedTokens += evt.savedTokens;
    stats.totalRewriteTokens += evt.rewriteTokens ?? 0;
    stats.totalCompactMs += evt.compactMs ?? 0;

    const bucket = getAgentStats(stats, agentKey);
    bucket.requests += 1;
    bucket.cuts += evt.newCuts;
    if (evt.newCuts > 0) bucket.savedTokens += evt.savedTokens;
    stats.updatedAt = now.toISOString();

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
