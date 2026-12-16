// Offline evidence visibility, not a model-answer or provider billing benchmark.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveCompactEngine } from "../dist/core/engine.js";

const seed = process.argv[2] ?? "1";
const id = (key) => createHash("sha256").update(seed + "/" + key).digest("hex").slice(0, 16);
const shadowDir = mkdtempSync(join(tmpdir(), "live-compact-bench-"));
const engine = new LiveCompactEngine({ shadowDir, engine: "cloud" }, {});
const files = ["fs", "net", "http", "process"].map((name) =>
  readFileSync(new URL(`../node_modules/@types/node/${name}.d.ts`, import.meta.url), "utf8"));
const cases = 32;

function request(sessionHint, task, outputs) {
  const input = [{ role: "user", content: task }];
  for (const [i, output] of [...outputs, ...Array(3).fill(files[0].slice(0, 16000))].entries()) {
    const call_id = "read_" + i;
    input.push(
      { type: "function_call", name: "read_file", call_id, arguments: "{}" },
      { type: "function_call_output", call_id, output },
    );
  }
  const result = engine.processRequest({ input }, { protocol: "responses", sessionHint });
  assert.deepEqual(result.body.input.slice(-6), input.slice(-6));
  return result;
}

try {
  const visible = { first: 0, named: 0, blind: 0, last: 0 };
  let recalled = 0, before = 0, after = 0;
  for (let n = 0; n < cases; n++) {
    const lines = files[n % files.length].slice(0, 42000).split("\n");
    const facts = {};
    for (const kind of Object.keys(visible)) {
      const key = "field_" + id(n + kind);
      const value = id(key);
      facts[kind] = { key, value };
      // Random middle locations, same syntax and value distribution in both groups.
      const start = kind === "first" ? 0 : kind === "last" ? lines.length
        : 20 + parseInt(id(value).slice(0, 8), 16) % (lines.length - 40);
      lines.splice(start, 0, `export const ${key} = "${value}";`);
    }
    const task = n % 2 ? `What is the value of ${facts.named.key} in this file?` : `检查 ${facts.named.key} 的配置`;
    const result = request(String(n), task, [lines.join("\n")]);
    assert.equal(result.newCuts, 1);
    const [cut] = engine.store.readLedger(result.sessionKey, "responses").cuts;
    const wire = JSON.stringify(result.body.input);
    for (const [kind, { key, value }] of Object.entries(facts)) {
      if (wire.includes(value)) visible[kind]++;
      const hit = engine.store.recall({ refId: cut.refId, sessionKey: result.sessionKey, pattern: key });
      if (hit.ok && hit.content.includes(value)) recalled++;
    }
    before += result.totalTokensBefore;
    after += result.totalTokensAfter;
  }
  const burst = request("burst", "检查类型声明", files.slice(0, 3).map(text => text.slice(0, 42000)));
  console.log(JSON.stringify({
    seed, cases, visible, recalled, probes: cases * Object.keys(visible).length,
    singleReadEstimatedTokens: { before, after },
    threeReadsEstimatedTokens: { before: burst.totalTokensBefore, after: burst.totalTokensAfter,
      cuts: burst.newCuts, rewrittenSuffix: burst.rewriteTokens },
  }, null, 2));
} finally {
  rmSync(shadowDir, { recursive: true, force: true });
}
