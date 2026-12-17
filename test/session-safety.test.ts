import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { generateRefId, ShadowStore } from "../src/core/shadow.js";
import { LiveCompactEngine } from "../src/core/engine.js";
import { handleMcpRequest, type McpAccess } from "../src/mcp/server.js";

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "compact-access-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test("MCP enforces host-provided scope even if tool arguments request another session", t => {
  const store = new ShadowStore(directory(t), 1024 * 1024);
  const ref = generateRefId();
  assert.ok(store.writeBackup("chat:A", "cut_legacy", "first").ok);
  assert.ok(store.writeBackup("chat:B", ref, "private-B").ok);
  const call = (name: string, access?: McpAccess, ref_id = ref) => {
    const raw = handleMcpRequest({ id: 1, method: "tools/call", params: {
      name, arguments: { ref_id, sessionKey: "chat:B", allSessions: true, cardAccess: true },
    } }, store, access);
    assert.ok(raw);
    return JSON.parse(raw).result;
  };
  const scoped = { sessionKey: "chat:A" };
  const recall = "live_compact_recall", list = "live_compact_list";
  assert.equal(call(recall).isError, true);
  assert.equal(call(list).isError, true);
  assert.equal(call(recall, scoped).isError, true);
  assert.match(call(recall, scoped, "cut_legacy").content[0].text, /first/);
  assert.deepEqual(JSON.parse(call(list, scoped).content[0].text).map((x: {refId:string}) => x.refId), ["cut_legacy"]);
  assert.doesNotMatch(call("live_compact_status", scoped).content[0].text, /chat:B|shadowDir|private-B/);
  assert.equal(call(list, { cardAccess: true }).isError, true);
  assert.equal(call(recall, { cardAccess: true }, "cut_legacy").isError, true);
  assert.match(call(recall, { cardAccess: true }).content[0].text, /private-B/);
});

test("unbound stdio hides archive tools and the CLI can preview and apply expiry separately", t => {
  const dir = directory(t);
  const env = { ...process.env, LIVE_COMPACT_DIR: dir, LIVE_COMPACT_SESSION_KEY: "", LIVE_COMPACT_MCP_CARD_ACCESS: "" };
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], {
    encoding: "utf8", env, input: '{"method":"tools/list","id":1}\n',
  });
  const store = new ShadowStore(dir, 1024 * 1024);
  const archive = store.writeBackup("chat:A", "ref", "body");
  assert.ok(archive.ok);
  const old = new Date(Date.now() - 40 * 86400000);
  utimesSync(archive.fullPath, old, old);
  assert.deepEqual(JSON.parse(run("mcp")).result.tools.map((t: {name:string}) => t.name), ["live_compact_status"]);
  assert.equal(JSON.parse(run("list", "--json"))[0].refId, "ref");
  assert.equal(JSON.parse(run("stats", "--json")).storage.bytes, 4);
  assert.equal(JSON.parse(run("cleanup", "--json")).reclaimableFiles, 1);
  assert.throws(() => run("cleanup", "--apply", "--days", "0"));
  assert.equal(existsSync(archive.fullPath), true);
  assert.equal(JSON.parse(run("cleanup", "--apply", "--json")).removedFiles, 1);
  assert.equal(existsSync(archive.fullPath), false);
});

test("a ledger write failure cannot emit or count an uncommitted checkpoint", t => {
  const shadowDir = directory(t);
  const engine = new LiveCompactEngine({ shadowDir, continuity: false, engine: "local", minTokens: 1 }, {});
  // A real filesystem conflict prevents ledger publication, with archives still writable.
  writeFileSync(engine.store.ledgerRoot, "occupied");
  const input: Record<string, unknown>[] = [{ role: "user", content: "Inspect logs" }];
  for (let i = 0; i < 4; i++) {
    input.push({ type: "function_call", name: "exec_command", call_id: String(i), arguments: "{}" },
      { type: "function_call_output", call_id: String(i), output: i ? "ok" : "sample result\n".repeat(3500) });
  }
  const body = { input };
  const meta = { protocol: "responses" as const, sessionHint: "session" };
  const failed = engine.processRequest(body, meta);
  assert.equal(failed.decision?.reason, "ledger-write-failed");
  assert.equal(failed.body, body);
  assert.equal(failed.modified, false);
  assert.equal(failed.newCuts, 0);
  assert.equal(engine.store.readStats().totalSavedTokens, 0);
  assert.equal(engine.store.listRecentRefs().length, 0);
  assert.ok(!existsSync(join(shadowDir, "cuts.jsonl")));
  rmSync(engine.store.ledgerRoot);
  const retry = engine.processRequest(body, meta);
  assert.equal(retry.newCuts, 1);
  assert.equal(retry.decision?.reason, "compacted");
  assert.equal(engine.processRequest(body, meta).replayedCuts, 1);
});
