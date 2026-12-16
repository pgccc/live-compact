import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { resolveConfig } from "../src/core/config.js";
import { expectedInputSavings } from "../src/core/cost.js";
import { LiveCompactEngine } from "../src/core/engine.js";

function engine(t: TestContext, overrides: Record<string, unknown> = {}) {
  const shadowDir = mkdtempSync(join(tmpdir(), "live-compact-cost-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  return new LiveCompactEngine({ shadowDir, engine: "cloud", cacheReadRatio: 0.02,
    continuity: false,
    minTokens: 1, ...overrides }, {});
}

function history(sizes: number[]) {
  const input: Record<string, unknown>[] = [{ role: "user", content: "Inspect data." }];
  for (const [i, size] of sizes.entries()) {
    input.push({ type: "function_call", name: "exec_command", call_id: String(i), arguments: "{}" },
      { type: "function_call_output", call_id: String(i), output: "sample result\n".repeat(size) });
  }
  return { input };
}

const meta = { protocol: "responses", sessionHint: "cost" } as const;

it("charges once for losing the warm span and suffix, then discounts future reads", () => {
  assert.equal(expectedInputSavings(9000, 11000, 0.1, 2), 0);
  assert.equal(expectedInputSavings(9000, 11000, 0.1, 3), 900);
  assert.equal(expectedInputSavings(9000, 11000, 0, 50), -2000);
  assert.equal(expectedInputSavings(9000, 11000, 1, 3), 27000);
  assert.equal(resolveConfig({}, { LIVE_COMPACT_CACHE_READ_RATIO: "0" }).cacheReadRatio, 0);
  assert.equal(resolveConfig({}, {}).cacheReadRatio, undefined);
  assert.throws(() => resolveConfig({ cacheReadRatio: -0.5 }), RangeError);
});

it("defers a warm, costly rewrite without writing any card or backup, even above urgentTokens", (t) => {
  const e = engine(t, { urgentTokens: 1 });
  const body = history([3000, 1000, 1000, 1000]);
  const r = e.processRequest(body, meta);
  assert.equal(r.skippedReason, "cache-cost");
  assert.equal(r.body, body);
  assert.equal(r.cacheDecision?.deferred, true);
  assert.equal(existsSync(e.store.shadowRoot), false);
  assert.equal(e.store.readLedger(r.sessionKey, "responses").cuts.length, 0);
  for (const override of [{ engine: "local" }, { cacheReadRatio: 1 }, { cacheReadRatio: undefined }]) {
    assert.equal(engine(t, override).processRequest(body, meta).newCuts, 1);
  }
});

it("does not charge an appended result as warm and replays paid-for cards without new charges", (t) => {
  const e = engine(t);
  const body = history([3500, 5, 5, 3500]);
  assert.equal(e.processRequest(history([3500, 5, 5]), meta).modified, false);
  const result = e.processRequest(body, meta);
  assert.equal(result.newCuts, 1);
  assert.equal(result.cacheDecision?.deferred, false);
  const replay = e.processRequest(body, meta);
  assert.equal(replay.replayedCuts, 1);
  assert.equal(replay.cacheDecision, undefined);
  const fork = engine(t);
  fork.processRequest(history([3501, 5, 5]), meta);
  assert.equal(fork.processRequest(body, meta).skippedReason, "cache-cost");
});
