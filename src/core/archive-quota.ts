import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWritePrivateFile, withDirectoryLock } from "./private-files.js";
import { BACKUP_NAME, readLedgerFile, sanitizeSessionId } from "./ledger.js";

const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
export const SESSION_FOLDER = /^[0-9a-f]{24}$/;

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

export class ArchiveQuota {
  constructor(
    private readonly root: string,
    private readonly shadowRoot: string,
    private readonly ledgerRoot: string,
    private readonly maxBytes: number,
    private readonly invalidate: (path: string) => void,
  ) {}

  // Reuse totals briefly across batches. Every managed reservation publishes a
  // revision under the same lock. Only a fresh inventory may authorize eviction.
  private quotaSnapshot?: { bytes: number; revision: string; expires: number };

  private revision(): string {
    return join(this.shadowRoot, ".revision");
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

  removeBackup(path: string): void {
    this.quotaSnapshot = undefined;
    unlinkSync(path);
    this.invalidate(path);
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
    return options.apply ? withDirectoryLock(this.root, ".shadow-lock", run) : run();
  }

  /** Called under .shadow-lock before publishing the corresponding backup. */
  reserve(incoming: number, extra?: ReadonlySet<string>): boolean {
    if (incoming > this.maxBytes) return false;
    const cached = this.quotaSnapshot;
    let expires = performance.now() + 5000;
    let total: number;
    if (cached && cached.expires > performance.now() && existsSync(this.revision()) &&
        readFileSync(this.revision(), "utf8") === cached.revision && cached.bytes + incoming <= this.maxBytes) {
      total = cached.bytes;
      expires = cached.expires;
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
    this.quotaSnapshot = { bytes: total + incoming, revision, expires };
    return true;
  }
}
