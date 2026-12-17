// Compare explicit pairs only. Do not pool historical runs with new versions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { workMetrics } from "./work-case.mjs";

const paths = process.argv.slice(2);
assert.equal(paths.length, 2, "Expected off/result.json and auto/result.json");
const [off, auto] = paths.map(file => JSON.parse(readFileSync(file, "utf8")));
assert.equal(off.arm, "off");
assert.equal(auto.arm, "auto");
for (const field of ["project", "hash", "model", "prices", "duration", "manifestHash"]) {
  assert.ok(off[field]);
  assert.deepEqual(off[field], auto[field]);
}
const results = [off, auto].map(run => {
  assert.equal(run.duration, "work");
  assert.equal(run.turns.length, 12);
  assert.equal(run.scores?.length, 2);
  assert.ok(run.requests.length && run.requests.every(r => r.input > 0));
  return workMetrics(run);
});
const [a, b] = results;
assert.equal(a.cuts, 0);
console.log(JSON.stringify({ project: off.project, off: a, auto: b, exercised: b.cuts > 0,
  costChange: a.estimatedUSD ? b.estimatedUSD / a.estimatedUSD - 1 : null }, null, 2));
