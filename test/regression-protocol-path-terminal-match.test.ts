import assert from "node:assert/strict";
import { it } from "node:test";
import { detectProtocolFromPath } from "../src/protocols/index.js";

it("does not classify non-generation subpaths as compaction-eligible", () => {
  assert.equal(detectProtocolFromPath("/v1/messages/count_tokens"), null);
  assert.equal(detectProtocolFromPath("/v1/responses/compact"), null);
  assert.equal(detectProtocolFromPath("/v1/chat/completions/extra"), null);
  assert.equal(detectProtocolFromPath("/v1beta/models/gemini-x:generateContent/extra"), null);
  assert.equal(detectProtocolFromPath("/v1/messages/count_tokens?beta=true"), null);
});

it("still detects generation endpoints, including prefixed and trailing-slash paths", () => {
  assert.equal(detectProtocolFromPath("/v1/messages"), "anthropic");
  assert.equal(detectProtocolFromPath("/anthropic/v1/messages"), "anthropic");
  assert.equal(detectProtocolFromPath("/v1/messages/"), "anthropic");
  assert.equal(detectProtocolFromPath("/v1/responses"), "responses");
  assert.equal(detectProtocolFromPath("/backend-api/codex/responses"), "responses");
  assert.equal(detectProtocolFromPath("/v1/chat/completions"), "chat");
  assert.equal(detectProtocolFromPath("/v1beta/models/gemini-x:generateContent"), "gemini");
  assert.equal(
    detectProtocolFromPath("/v1beta/models/gemini-x:streamGenerateContent?alt=sse"),
    "gemini",
  );
});
