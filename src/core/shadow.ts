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
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sha256Hex } from "./tokens.js";
import { StatsStore, type RequestStats } from "./stats-store.js";
import { ensurePrivateDir, atomicWritePrivateFile, readJsonRecord, withDirectoryLock } from "./private-files.js";
import { BACKUP_NAME, LedgerStore, sanitizeSessionId } from "./ledger.js";
import { ArchiveQuota, SESSION_FOLDER, type CleanupReport } from "./archive-quota.js";
import type { ProtocolKind, SessionLedger, UsageObservation } from "./types.js";

export { sanitizeSessionId };
export type { CleanupReport };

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

export function generateRefId(prefix = "cut"): string {
  const bytes = prefix === "cut" || prefix === "agy" ? 16 : 4;
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(bytes).toString("hex")}`;
}

export class ShadowStore {
  readonly rootDir: string;
  readonly shadowRoot: string;
  readonly ledgerRoot: string;
  readonly maxBytes: number;
  readonly stats: StatsStore;
  private readonly verified = new Map<string, string>();
  private readonly quota: ArchiveQuota;
  private readonly ledgers: LedgerStore;

  constructor(rootDir: string, maxBytes: number) {
    this.rootDir = resolve(rootDir);
    this.stats = new StatsStore(this.rootDir);
    this.shadowRoot = join(this.rootDir, "shadow");
    this.ledgerRoot = join(this.rootDir, "ledgers");
    this.maxBytes = Math.max(1024 * 1024, maxBytes);
    this.quota = new ArchiveQuota(this.rootDir, this.shadowRoot, this.ledgerRoot, this.maxBytes,
      path => this.verified.delete(path));
    this.ledgers = new LedgerStore(this.rootDir, this.ledgerRoot, (session, cut) =>
      this.hasBackup(session, cut.shadowFile, cut.shadowSha256, cut.shadowBytes));
  }

  private sessionShadowDir(sessionKey: string): string {
    return join(this.shadowRoot, sanitizeSessionId(sessionKey));
  }

  private cutsLogPath(): string {
    return join(this.rootDir, "cuts.jsonl");
  }

  // Serialize rotation, explicit cleanup and ledger publication across processes.
  // A contended writer simply declines the cut. An abandoned owner directory
  // is recoverable after its process exits, without polling or arbitrary TTLs.
  private exclusive<T>(operation: () => T): T {
    return withDirectoryLock(this.rootDir, ".shadow-lock", operation);
  }

  cleanup(options: { apply?: boolean; days?: number } = {}): CleanupReport {
    return this.quota.cleanup(options);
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
          this.quota.removeBackup(path);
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
        if (!this.quota.reserve(buf.byteLength, extraProtected)) return fail("shadow quota exceeded or unavailable");
        if (!atomicWritePrivateFile(fullPath, buf)) return fail("atomic backup write failed");
        if (!atomicWritePrivateFile(join(dir, refId + ".meta.json"), sidecar) ||
          !this.hasBackup(sessionKey, fileName, expectedHash, buf.byteLength)) {
          this.quota.removeBackup(fullPath);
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

  readLedger(session: string, protocol: ProtocolKind) { return this.ledgers.readLedger(session, protocol); }
  saveLedger(ledger: SessionLedger) { return this.ledgers.saveLedger(ledger); }
  listLedgers() { return this.ledgers.listLedgers(); }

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

  readStats(strict = false, now = new Date()) { return this.stats.readStats(strict, now); }
  recordRequestStats(event: RequestStats) { this.stats.recordRequestStats(event); }
  recordUsage(event: UsageObservation) { this.stats.recordUsage(event); }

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
