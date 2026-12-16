import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { LiveCompactEngine } from "../src/core/engine.js";

function fixture(t: TestContext, maxCutsPerTurn = 3) {
  const shadowDir = mkdtempSync(join(tmpdir(), "live-compact-evidence-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  const engine = new LiveCompactEngine({ continuity: false, shadowDir, engine: "cloud", maxCutsPerTurn }, {});
  const input: Record<string, unknown>[] = [{ role: "user", content: "请检查 billingRegion 的取值" }];
  for (let i = 0; i < 6; i++) {
    const call_id = "r" + i;
    const output = [
      "first line", "second line", "otherBillingRegion = 90", "billingRegionOld = 40",
      "ordinary record\n".repeat(1250),
      "billingRegion = " + i, "queryAfterReplay = later",
      "ordinary record\n".repeat(1250), "last line",
    ].join("\n");
    input.push({ type: "function_call", name: "read_file", call_id, arguments: "{}" },
      { type: "function_call_output", call_id, output });
  }
  return { engine, input };
}

it("preserves named evidence, head, tail and exact replay even when the next question changes", (t) => {
  const { engine, input } = fixture(t);
  const meta = { protocol: "responses" } as const;
  const result = engine.processRequest({ input }, meta);
  assert.equal(result.newCuts, 3);
  const { cuts } = engine.store.readLedger(result.sessionKey, "responses");
  for (const [i, cut] of cuts.entries()) {
    assert.ok(cut.cardText.includes("│ billingRegion = " + i));
    assert.ok(cut.cardText.includes("first line"));
    assert.ok(cut.cardText.includes("last line"));
    assert.doesNotMatch(cut.cardText, /queryAfterReplay|billingRegionOld|otherBillingRegion/);
    const backup = engine.store.recall({ refId: cut.refId, pattern: "queryAfterReplay" });
    assert.match(backup.content ?? "", /queryAfterReplay = later/);
  }
  const sent = result.body.input as unknown[];
  assert.deepEqual(sent.slice(-6), input.slice(-6));
  const next = { role: "user", content: "queryAfterReplay 的值是什么？" };
  const replay = engine.processRequest({ input: [...input, next] }, meta);
  assert.equal(replay.replayedCuts, 3);
  assert.deepEqual(replay.body.input, [...sent, next]);
});

it("advances through old reads across requests when only one new cut is allowed", (t) => {
  const { engine, input } = fixture(t, 1);
  for (let i = 0; i < 3; i++) {
    const result = engine.processRequest({ input }, { protocol: "responses" });
    assert.equal(result.replayedCuts, i);
    assert.equal(result.newCuts, 1);
    const sent = result.body.input as unknown[];
    assert.deepEqual(sent.slice(i + 2), input.slice(1 + 2 * (i + 1)));
  }
});

it("keeps developer instructions and host notices on the wire during ordinary batching", (t) => {
  for (const notice of [
    { role: "developer", content: "Only inspect files." },
    { role: "user", content: "<environment_context>project settings</environment_context>" },
  ]) {
    const { engine, input } = fixture(t);
    for (const item of input) if (item.name) item.name = "exec_command";
    input.splice(3, 0, notice);
    const result = engine.processRequest({ input }, { protocol: "responses" });
    assert.ok(result.modified);
    assert.deepEqual((result.body.input as unknown[]).slice(0, 4), input.slice(0, 4));
  }
});
