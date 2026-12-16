import assert from "node:assert/strict";
import { it } from "node:test";
import { isLocalHost, resolveEngineMode } from "../src/core/tokens.js";

it("does not treat public hostnames starting with fc/fd as IPv6 unique-local", () => {
  assert.equal(isLocalHost("fc.example.com"), false);
  assert.equal(isLocalHost("fd-cdn.example.com"), false);
  assert.equal(isLocalHost("fe80.example.com"), false);
  assert.equal(resolveEngineMode("auto", "https://fc.example.com/v1", "llama3"), "cloud");
});

it("still treats real IPv6 unique-local and link-local addresses as local", () => {
  assert.equal(isLocalHost("fd00::1"), true);
  assert.equal(isLocalHost("fc12:3456::1"), true);
  assert.equal(isLocalHost("fe80::1"), true);
  assert.equal(isLocalHost("febf::1"), true);
  assert.equal(resolveEngineMode("auto", "http://[fd00::1]:11434/v1", "llama3"), "local");
});
