import assert from "node:assert/strict";
import { it } from "node:test";
import { AdaptiveCosts } from "../src/core/cost.js";

const prices = { input: 1, cached: 0.1, output: 4 };

it("does not let a NaN output-token observation poison the forecast", () => {
  const state = new AdaptiveCosts();
  state.observe(
    "k",
    {
      sessionKey: "k",
      protocol: "responses",
      inputTokens: 1000,
      outputTokens: Number.NaN,
      cacheReadTokens: 500,
    },
    false,
  );
  const forecast = state.forecast("k", prices);
  assert.ok(Number.isFinite(forecast.extraOutput), `extraOutput=${forecast.extraOutput}`);
  assert.ok(forecast.extraOutput >= 128 && forecast.extraOutput <= 1024);
});

it("does not let an infinite output-token observation poison later forecasts", () => {
  const state = new AdaptiveCosts();
  const observe = (outputTokens: number) =>
    state.observe(
      "k",
      { sessionKey: "k", protocol: "responses", inputTokens: 1000, outputTokens },
      false,
    );
  observe(Number.POSITIVE_INFINITY);
  observe(100);
  const forecast = state.forecast("k", prices);
  assert.ok(Number.isFinite(forecast.extraOutput), `extraOutput=${forecast.extraOutput}`);
});
