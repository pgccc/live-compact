import assert from "node:assert/strict";
import { it } from "node:test";
import { DEFAULT_CONFIG, resolveConfig } from "../src/core/config.js";

it("rejects fractional positive-int config below 1 instead of resolving to 0", () => {
  assert.equal(resolveConfig({ minTokens: 0.5 }, {}).minTokens, DEFAULT_CONFIG.minTokens);
  assert.equal(resolveConfig({ minTokens: "0.5" }, {}).minTokens, DEFAULT_CONFIG.minTokens);
  assert.equal(
    resolveConfig({}, { LIVE_COMPACT_MIN_TOKENS: "0.9" }).minTokens,
    DEFAULT_CONFIG.minTokens,
  );
  assert.equal(
    resolveConfig({ shadowMaxBytes: 0.5 }, {}).shadowMaxBytes,
    DEFAULT_CONFIG.shadowMaxBytes,
  );
  assert.equal(resolveConfig({ pointerTokens: 0.5, chunkMax: 4096 }, {}).pointerTokens, 4096);
});

it("still floors fractional positive-int config at or above 1", () => {
  assert.equal(resolveConfig({ minTokens: 1500.9 }, {}).minTokens, 1500);
  assert.equal(resolveConfig({ keepRounds: 2.9 }, {}).keepRounds, 2);
});
