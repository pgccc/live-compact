import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ShadowStore } from "../src/core/shadow.js";

function storeWithBackup(t: { after: (fn: () => void) => void }): ShadowStore {
  const dir = mkdtempSync(join(tmpdir(), "live-compact-recall-bounds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ShadowStore(dir, 10 * 1024 * 1024);
  const body = Array.from({ length: 500 }, (_, i) => `match line ${i}`).join("\n");
  assert.equal(store.writeBackup("sess", "cut_bounds", body).ok, true);
  return store;
}

it("caps pattern recall at the documented maximum when limit is NaN", (t) => {
  const store = storeWithBackup(t);
  const res = store.recall({ refId: "cut_bounds", pattern: "match", limit: Number.NaN });
  assert.equal(res.ok, true);
  assert.ok((res.returnedLines ?? 0) <= 400, `returned ${res.returnedLines} lines`);
});

it("normalizes fractional startLine and limit to whole lines", (t) => {
  const store = storeWithBackup(t);
  const res = store.recall({ refId: "cut_bounds", startLine: 1.5, limit: 2.5 });
  assert.equal(res.ok, true);
  assert.equal(res.startLine, 1);
  assert.equal(res.returnedLines, 2);
  assert.equal(res.content, "1: match line 0\n2: match line 1");
});

it("falls back to the first page when startLine is not finite", (t) => {
  const store = storeWithBackup(t);
  const res = store.recall({ refId: "cut_bounds", startLine: Number.NaN, limit: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.startLine, 1);
  assert.equal(res.content, "1: match line 0\n2: match line 1");
});
