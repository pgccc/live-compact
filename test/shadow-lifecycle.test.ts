import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { generateRefId, sanitizeSessionId, ShadowStore, type ShadowWriteResult } from "../src/core/shadow.js";

const MB = 1024 * 1024;
const old = new Date(Date.now() - 60 * 86_400_000);

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "live-compact-storage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return new ShadowStore(root, MB);
}

function commit(store: ShadowStore, session: string, backup: ShadowWriteResult) {
  assert.equal(backup.ok, true);
  const ledger = store.readLedger(session, "chat");
  ledger.cuts.push({
    cutId: backup.refId, refId: backup.refId, createdAt: ledger.createdAt,
    prevAnchorHash: "START", spanHash: "hash", spanLength: 2, cardText: "checkpoint",
    originalTokens: 100, cardTokens: 10, savedTokens: 90, pointerOnly: false,
    shadowFile: backup.fileName, shadowSha256: backup.sha256, shadowBytes: backup.bytes,
  });
  assert.equal(store.saveLedger(ledger), true);
  return join(store.ledgerRoot, sanitizeSessionId(session) + ".json");
}

test("cleanup previews aged unreferenced backups and rechecks live session leases at apply", t => {
  const store = setup(t);
  const a = store.writeBackup("a", "a", "first");
  const b = store.writeBackup("b", "b", "second");
  const c = store.writeBackup("c", "c", "third");
  const ledgerA = commit(store, "a", a);
  const ledgerB = commit(store, "b", b);
  for (const path of [ledgerA, ledgerB, a.fullPath, b.fullPath]) utimesSync(path, old, old);

  const preview = store.cleanup();
  assert.equal(preview.days, 30);
  assert.equal(preview.expiredLedgers, 2);
  assert.equal(preview.reclaimableBytes, 11);
  assert.equal(preview.removedFiles, 0);
  assert.equal(existsSync(a.fullPath), true);
  assert.equal(existsSync(ledgerB), true);
  assert.throws(() => store.cleanup({ days: 0, apply: true }), RangeError);
  assert.equal(store.cleanup({ days: 90 }).reclaimableFiles, 0);

  assert.equal(store.readLedger("a", "chat").cuts.length, 1);
  const applied = store.cleanup({ apply: true });
  assert.equal(applied.activeLedgers, 1);
  assert.equal(applied.removedLedgers, 1);
  assert.equal(applied.removedFiles, 1);
  assert.equal(applied.removedBytes, 6);
  assert.equal(existsSync(ledgerA), true);
  assert.equal(existsSync(ledgerB), false);
  assert.equal(existsSync(b.fullPath), false);
  assert.equal(existsSync(c.fullPath), true);
  assert.deepEqual(store.listRecentRefs(10, "b"), []);
  assert.deepEqual(store.listRecentRefs(10, "a").map(r => r.refId), ["a"]);
  assert.equal(store.cleanup().bytes, 10);
});

test("rotation respects active ledger leases, expiry and protected DSH references", t => {
  const store = setup(t);
  const body = "x".repeat(600 * 1024);
  const a = store.writeBackup("one", "one", body);
  const ledger = commit(store, "one", a);
  assert.equal(store.writeBackup("two", "two", body).ok, false);
  utimesSync(ledger, old, old);
  const b = store.writeBackup("two", "two", body);
  assert.equal(b.ok, true);
  assert.equal(existsSync(a.fullPath), false);
  assert.equal(store.writeBackup("two", "three", body, {}, new Set([b.fullPath])).ok, false);
  assert.equal(existsSync(b.fullPath), true);
});

test("another writer invalidates the batch quota snapshot and rejected batches can be discarded", t => {
  const store = setup(t);
  const other = new ShadowStore(store.rootDir, MB);
  const batch = new Set<string>();
  const a = store.writeBackup("s", "a", "a".repeat(400_000), {}, batch);
  assert.equal(a.ok, true);
  batch.add(a.fullPath);
  const b = other.writeBackup("other", "b", "b".repeat(400_000));
  commit(other, "other", b);
  assert.equal(store.writeBackup("s", "c", "c".repeat(400_000), {}, batch).ok, false);
  assert.equal(store.discardBackups(batch), true);
  assert.equal(existsSync(a.fullPath), false);
  assert.equal(other.recall({ refId: "b" }).ok, true);
  assert.equal(store.cleanup().bytes, b.bytes);
});

test("bounded recall, replay and ledger publication reject altered backups", t => {
  const store = setup(t);
  const a = store.writeBackup("a", "x", "abc", { agent: "dsh" });
  commit(store, "a", a);
  assert.equal(store.hasBackup("a", a.fileName, a.sha256, a.bytes), true);
  assert.equal(store.readVerifiedBackup("a", "x", 3)?.meta.agent, "dsh");
  assert.equal(store.readVerifiedBackup("a", "x", 2), undefined);
  assert.equal(store.readVerifiedBackup("b", "x", 3), undefined);
  assert.equal(store.writeBackup("a", "../x", "bad").ok, false);
  assert.equal(store.writeBackup("a", "x", "duplicate").ok, false);
  writeFileSync(a.fullPath, "xyz");
  utimesSync(a.fullPath, old, old);
  assert.equal(store.hasBackup("a", a.fileName, a.sha256, a.bytes), false);
  assert.equal(store.readVerifiedBackup("a", "x", 3), undefined);
  assert.equal(store.recall({ refId: "x" }).status, "unreadable");
  assert.equal(store.saveLedger(store.readLedger("a", "chat")), false);
});

test("a busy store declines writes and discards without deleting unrelated data", t => {
  const store = setup(t);
  const a = store.writeBackup("a", "x", "abc");
  const lock = join(store.rootDir, ".shadow-lock");
  const owner = join(lock, String(process.pid));
  mkdirSync(owner, { recursive: true });
  assert.equal(store.writeBackup("b", "y", "new").ok, false);
  assert.equal(store.discardBackups(new Set([a.fullPath])), false);
  assert.equal(existsSync(a.fullPath), true);
  rmSync(owner, { recursive: true });
  assert.equal(store.writeBackup("b", "y", "new").ok, true);
});

test("read and cleanup skip symlinked sessions and protect corrupt ledgers", { skip: process.platform === "win32" }, t => {
  const store = setup(t);
  const a = store.writeBackup("a", "x", "text");
  const ledger = commit(store, "a", a);
  writeFileSync(ledger, "{");
  utimesSync(a.fullPath, old, old);
  symlinkSync(join(store.shadowRoot, sanitizeSessionId("a")), join(store.shadowRoot, sanitizeSessionId("b")));
  assert.equal(store.readVerifiedBackup("b", "x", 100), undefined);
  assert.equal(store.hasBackup("b", a.fileName), false);
  assert.equal(store.cleanup({ apply: true }).removedFiles, 0);
  assert.equal(existsSync(a.fullPath), true);
});

test("high-entropy proxy references, legacy DSH syntax and persisted decisions", t => {
  const store = setup(t);
  assert.match(generateRefId("cut"), /^cut_[0-9a-z]+_[0-9a-f]{32}$/);
  assert.match(generateRefId("agy"), /^agy_[0-9a-z]+_[0-9a-f]{32}$/);
  assert.match(generateRefId("dsh"), /^dsh_[0-9a-z]+_[0-9a-f]{8}$/);
  const decision = { reason: "cooldown", cooldownRemaining: 2 };
  const unsafe = { ...decision, rawText: "sensitive" };
  store.recordRequestStats({ modified: false, newCuts: 0, replayedCuts: 0, savedTokens: 0, decision: unsafe });
  store.recordUsage({ protocol: "responses", sessionKey: "a", inputTokens: 4 });
  assert.deepEqual(store.readStats().lastDecision, decision);
});

test("stats count new batches and inserted evidence independently of legacy totals, replay and plans", t => {
  const store = setup(t);
  const path = join(store.rootDir, "stats.json");
  const cli = (...args: string[]) => execFileSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), "stats", ...args,
  ], { env: { ...process.env, LIVE_COMPACT_DIR: store.rootDir }, encoding: "utf8" });
  writeFileSync(path, JSON.stringify({ totalRequests: 200, modifiedRequests: 177, totalNewCuts: 310 }));
  const base = { agent: "dsh", modified: false, newCuts: 0, replayedCuts: 0, savedTokens: 0 };
  // AGY only reports successful tool rewrites. It cannot supply a request denominator.
  store.recordRequestStats({ ...base, agent: "agy", modified: true, newCuts: 1 });
  assert.equal(store.readStats().activity.triggerRate, null);
  assert.match(cli(), /New compaction +: N\/A/);
  store.recordRequestStats({ ...base, decision: { reason: "backup-failed", plannedSavings: 2000 } });
  store.recordRequestStats({ ...base, modified: true, newCuts: 3, decision: { reason: "compacted", recallTokens: 90 } });
  store.recordRequestStats({ ...base, modified: true, replayedCuts: 3, decision: { recallTokens: 0 } });
  store.recordRequestStats({ ...base, decision: { reason: "cooldown", recallTokens: 15 } });
  store.recordUsage({ protocol: "responses", sessionKey: "s", inputTokens: 100 });
  const expected = {
    requests: 4, compactedRequests: 1, recallRequests: 2, recallTokens: 105, triggerRate: .25, recallRate: .5,
  };
  const { stats } = JSON.parse(cli("--json"));
  assert.equal(stats.totalRequests, 205);
  assert.equal(stats.modifiedRequests, 180);
  assert.deepEqual(stats.activity, expected);
  const text = cli();
  assert.match(text, /New compaction +: 1\/4 \(25.0%\)/);
  assert.match(text, /Auto recall +: 2\/4 \(50.0%\).*105/);

  writeFileSync(path, JSON.stringify({ activity: { ...expected, triggerRate: 1, recallRate: 0, raw: "secret" } }));
  assert.deepEqual(store.readStats().activity, expected);
  writeFileSync(path, JSON.stringify({ activity: { ...expected, compactedRequests: 5 } }));
  assert.equal(store.readStats().activity.triggerRate, null);
});

test("a stale writer cannot replace a newer session ledger and missing sidecars stop replay", t => {
  const store = setup(t);
  const peer = new ShadowStore(store.rootDir, MB);
  const stale = peer.readLedger("a", "chat");
  const backup = store.writeBackup("a", "new_cut", "content");
  commit(store, "a", backup);
  assert.equal(peer.saveLedger(stale), false);
  assert.equal(peer.readLedger("a", "chat").cuts.length, 1);
  rmSync(backup.fullPath.replace(/\.txt$/, ".meta.json"));
  assert.equal(store.hasBackup("a", backup.fileName, backup.sha256, backup.bytes), false);
  assert.equal(store.recall({ refId: backup.refId }).status, "unreadable");
});

test("status keeps DSH history separate and weights compression by measured original tokens", t => {
  const local = setup(t);
  const dsh = new ShadowStore(join(local.rootDir, "dsh-live-compact-pro"), MB);
  const cli = (...args: string[]) => execFileSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args,
  ], { env: { ...process.env, DSH_HOME: local.rootDir, LIVE_COMPACT_DIR: local.rootDir }, encoding: "utf8" });
  const status = () => JSON.parse(cli("status", "--json"));
  assert.deepEqual(status().compression, []);
  assert.equal(existsSync(dsh.rootDir), false);
  mkdirSync(dsh.rootDir);
  const file = join(dsh.rootDir, "stats.json");
  writeFileSync(file, JSON.stringify({
    totalRequests: 8, modifiedRequests: 3, totalNewCuts: 6, totalSavedTokens: 9000,
    compression: { batches: 3, originalTokens: 1, savedTokens: 9000 }, raw: "secret",
  }));
  const legacy = status().compression[0].stats;
  assert.equal(legacy.compressionRate, null);
  assert.equal(legacy.batches, 3);
  assert.equal(legacy.triggerRate, 3 / 8);
  const event = { modified: true, newCuts: 2, replayedCuts: 0, decision: {}, originalTokens: 1000, savedTokens: 900 };
  dsh.recordRequestStats(event);
  dsh.recordRequestStats({ ...event, newCuts: 1, originalTokens: 3000, savedTokens: 1500 });
  dsh.recordUsage({ protocol: "chat", sessionKey: "secret", inputTokens: 100000, cacheReadTokens: 90000 });
  local.recordRequestStats(event);
  local.recordRequestStats({ ...event, newCuts: 0, replayedCuts: 2, savedTokens: 0 });
  const report = status();
  assert.equal(typeof report.healthy, "boolean");
  assert.deepEqual(report.compression.map((s: {source:string}) => s.source), ["dsh", "default"]);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
  const [native, proxy] = report.compression.map((s: {stats:unknown}) => s.stats);
  assert.equal(native.batches, 5);
  assert.equal(native.cards, 9);
  assert.equal(native.savedTokens, 11400);
  assert.equal(native.compressionRate, .6);
  assert.equal(native.triggerRate, .5);
  assert.equal(native.cacheReadRate, .9);
  assert.deepEqual(native.measured, { batches: 2, originalTokens: 4000, cardTokens: 1600, savedTokens: 2400 });
  assert.equal(proxy.batches, 1);
  assert.equal(proxy.compressionRate, .9);
  assert.equal(proxy.triggerRate, .5);
  assert.match(cli("status"), /DSH .*\n.*5 batches.*9 cards\n.*11\.4K.*\n.*60.0%.*4,000 → 1,600/);
  assert.equal(JSON.parse(cli("service", "status", "--json")).compression, undefined);
  writeFileSync(file, "{");
  assert.equal(status().compression[0].stats, null);
});
