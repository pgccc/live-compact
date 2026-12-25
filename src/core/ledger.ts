import { existsSync, lstatSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { atomicWritePrivateFile, isRecord, readJsonRecord, withDirectoryLock } from "./private-files.js";
import { sha256Hex } from "./tokens.js";
import type { CutRecord, ProtocolKind, SessionLedger } from "./types.js";

export const BACKUP_NAME = /^[a-zA-Z0-9._-]+\.txt$/;

export function sanitizeSessionId(sessionKey: string): string {
  return sha256Hex(sessionKey).slice(0, 24);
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
    Number.isInteger(value.spanLength) && value.spanLength > 0 &&
    (value.mode === undefined || value.mode === "span" || (value.mode === "tool-slim" && value.spanLength === 1));
}

export function readLedgerFile(path: string, strict = false): SessionLedger | undefined {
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

export class LedgerStore {
  constructor(
    private readonly root: string,
    private readonly ledgerRoot: string,
    private readonly verified: (session: string, cut: CutRecord) => boolean,
  ) {}

  private readonly ledgerVersions = new WeakMap<SessionLedger, string | null>();

  private ledgerPath(sessionKey: string): string {
    return join(this.ledgerRoot, `${sanitizeSessionId(sessionKey)}.json`);
  }

  readLedger(sessionKey: string, protocol: ProtocolKind): SessionLedger {
    const path = this.ledgerPath(sessionKey);
    const ledger = readLedgerFile(path);
    if (ledger?.sessionKey === sessionKey && ledger.protocol === protocol) {
      // Replay is activity even if no new cut was saved. Keep the JSON timestamp
      // as the last commit, and lease via mtime at most once per hour.
      try {
        if (Date.now() - lstatSync(path).mtimeMs >= 3_600_000) {
          withDirectoryLock(this.root, ".shadow-lock", () => {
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
      return withDirectoryLock(this.root, ".shadow-lock", () => {
        // A concurrent compaction or cleanup must not be overwritten by a stale request.
        const path = this.ledgerPath(ledger.sessionKey);
        const expected = this.ledgerVersions.get(ledger);
        if (expected !== undefined) {
          const current = readLedgerFile(path);
          if ((current ? sha256Hex(JSON.stringify(current)) : null) !== expected) return false;
        }
        // Recheck under the rotation lock, including earlier cards in this batch.
        if (ledger.cuts.some(c => !this.verified(ledger.sessionKey, c))) {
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
}
