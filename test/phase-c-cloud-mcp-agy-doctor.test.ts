import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";
import { findToolOutputInTranscript } from "../src/adapters/agy-hook.js";
import { LiveCompactEngine } from "../src/core/engine.js";
import { selectNextCut, type SelectCutOptions } from "../src/core/plan.js";
import { sanitizeSessionId, ShadowStore } from "../src/core/shadow.js";
import { resolveEngineMode } from "../src/core/tokens.js";
import { handleMcpRequest } from "../src/mcp/server.js";
import { chatAdapter } from "../src/protocols/chat.js";

const magpieUrl = "http://127.0.0.1:3425";
const ollamaUrl = "http://127.0.0.1:11434";

function fixtureDir(t: TestContext): string {
  const root = join(process.cwd(), "test-results");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "phase-c-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function chatHistory(rounds: number, toolName: string) {
  const messages: Array<Record<string, unknown>> = [{ role: "user", content: "Inspect the logs." }];
  for (let round = 0; round < rounds; round += 1) {
    const id = `call_${round}`;
    messages.push(
      { role: "assistant", tool_calls: [{ id, type: "function", function: { name: toolName, arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: `Log for round ${round}\n${"sample output\n".repeat(600)}` },
    );
  }
  return { model: "gpt-example", messages };
}

it("chooses cloud mode for cloud model IDs behind a local gateway", () => {
  for (const model of [
    "gpt-example", "deepseek-example", "glm-example",
    "namespace/Claude-sonnet-5-5", "Gemini-3.1-pro", "o1-mini", "o3", "o4-mini",
    "KiMi-k2", "MINIMAX-m2", "grok-4", "mistral-large", "qwen-plus",
    "example/custom-model:free", "test-gateway/alias",
  ]) {
    assert.equal(resolveEngineMode("auto", magpieUrl, model), "cloud", model);
  }
  assert.equal(resolveEngineMode("auto", ollamaUrl, "team/custom:7b"), "local");
  assert.equal(resolveEngineMode("local", ollamaUrl, "team/custom"), "local");
  assert.equal(resolveEngineMode("auto", ollamaUrl, "llama3:8b"), "local");
  assert.equal(resolveEngineMode("auto", ollamaUrl, "qwen2.5-coder:7b"), "local");
  assert.equal(resolveEngineMode("auto", "https://example.test", "qwen2.5-coder:7b"), "cloud");
  assert.equal(resolveEngineMode("auto", ollamaUrl, "llama3"), "local");
  assert.equal(resolveEngineMode("auto", ollamaUrl), "local");
  assert.equal(resolveEngineMode("auto"), "cloud");
  assert.equal(resolveEngineMode("cloud", ollamaUrl, "llama3:8b"), "cloud");
  assert.equal(resolveEngineMode("local", magpieUrl, "gpt-example"), "local");
});

it("batches ordinary cuts and long reads using only history before kept rounds", () => {
  const options: SelectCutOptions = {
    engine: "cloud",
    totalTokens: 30_000,
    minTokens: 20_000,
    chunkMin: 1000,
    chunkMax: 32_000,
    pointerTokens: 32_000,
    keepRounds: 3,
    stopTokens: 650_000,
    urgentTokens: 48_000,
  };

  for (const [name, longRead] of [["run_command", false], ["read_file", true]] as const) {
    const { items } = chatAdapter.parse(chatHistory(4, name));
    const result = items[2]!;
    result.tokens = 7999 - items[1]!.tokens;
    assert.equal(selectNextCut(items, options), null, name);
    assert.ok(selectNextCut(items, { ...options, engine: "local" }), name);
    assert.ok(selectNextCut(items, { ...options, totalTokens: options.urgentTokens }), name);
    assert.equal(selectNextCut(items, { ...options, pointerTokens: 5000 })?.pointerOnly, true);

    result.tokens += 1;
    const cut = selectNextCut(items, options);
    assert.equal(cut?.tokens, 8000, name);
    assert.equal(cut?.end, 2, name);
    assert.equal(Boolean(cut?.longRead), longRead, name);
    assert.equal(selectNextCut(items, { ...options, chunkMin: 1200 }), null, name);
    result.tokens += 1600;
    assert.equal(selectNextCut(items, { ...options, chunkMin: 1200 })?.tokens, 9600, name);
  }
});

it("makes fewer new cuts over successive cloud turns than local turns", (t) => {
  const dir = fixtureDir(t);
  const compare = (mode: "auto" | "local") => {
    const engine = new LiveCompactEngine({ continuity: false, shadowDir: join(dir, mode), engine: mode, minTokens: 1 }, {});
    return [4, 5, 6, 7, 8].map((rounds) => {
      const body = chatHistory(rounds, "run_command");
      return engine.processRequest(body, {
        protocol: "chat",
        model: body.model,
        upstreamUrl: magpieUrl,
      }).newCuts;
    });
  };
  assert.deepEqual(compare("auto"), [0, 0, 0, 1, 0]);
  assert.deepEqual(compare("local"), [1, 1, 1, 1, 1]);
});

it("finds recent UTF-8 tool results in a large AGY transcript and ignores entries outside the tail", (t) => {
  const dir = fixtureDir(t);
  const fullPath = join(dir, "transcript_full.jsonl");
  const transcriptPath = join(dir, "transcript.jsonl");
  const recentOutput = "Recent output\n日志完成 ✅";
  const lines = [
    { step_index: 1, tool_call_id: "expired-call", content: "Outside the tail" },
    { content: "填".repeat(920_000) },
    { step_index: 3, tool_call_id: "recent-call", content: recentOutput },
    { tool_results: [{ tool_call_id: "nested-call", output: "nested result" }] },
  ];
  writeFileSync(fullPath, lines.map((line) => JSON.stringify(line)).join("\n"));
  assert.ok(statSync(fullPath).size > 2.5 * 1024 * 1024);
  assert.equal(findToolOutputInTranscript(transcriptPath, "recent-call"), recentOutput);
  assert.equal(findToolOutputInTranscript(transcriptPath, "", 3), recentOutput);
  assert.equal(findToolOutputInTranscript(transcriptPath, "nested-call"), "nested result");
  assert.equal(findToolOutputInTranscript(transcriptPath, "expired-call", 1), null);
});

it("advertises three MCP tools and lists recent backup metadata across sessions", (t) => {
  const dir = fixtureDir(t);
  const store = new ShadowStore(dir, 1024 * 1024);
  assert.deepEqual(store.listRecentRefs(), []);
  const archived = "Archived text";
  const sessionKeys = ["chat:session", "agy:session"];
  for (let i = 0; i < 52; i += 1) {
    const agy = i % 2 === 1;
    const meta = {
      protocol: agy ? "agy-hook" : "chat",
      agent: agy ? "agy" : "codex",
      originalTokens: 1000 + i,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      command: "Private command detail",
    };
    assert.ok(store.writeBackup(sessionKeys[i % 2]!, `cut_${i}`, archived, meta).ok);
  }
  const corruptPath = join(store.shadowRoot, sanitizeSessionId(sessionKeys[0]!), "cut_broken.meta.json");
  writeFileSync(corruptPath, "{incomplete");

  const listTools = handleMcpRequest({ id: 1, method: "tools/list" }, store, { allSessions: true });
  assert.ok(listTools);
  const tools = JSON.parse(listTools).result.tools;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name), [
    "live_compact_recall", "live_compact_status", "live_compact_list",
  ]);
  assert.equal(tools[2].inputSchema.properties.limit.default, 20);
  assert.equal(tools[2].inputSchema.properties.limit.maximum, 50);

  const callList = (args: { limit?: number } = {}) => {
    const raw = handleMcpRequest({
      id: 2, method: "tools/call", params: { name: "live_compact_list", arguments: args },
    }, store, { allSessions: true });
    assert.ok(raw);
    return JSON.parse(JSON.parse(raw).result.content[0].text);
  };
  assert.deepEqual(callList({ limit: 2 }), [
    {
      refId: "cut_51",
      sessionKey: sanitizeSessionId(sessionKeys[1]!),
      protocol: "agy-hook",
      agent: "agy",
      originalTokens: 1051,
      bytes: Buffer.byteLength(archived),
      createdAt: "2026-01-01T00:51:00.000Z",
    },
    {
      refId: "cut_50",
      sessionKey: sanitizeSessionId(sessionKeys[0]!),
      protocol: "chat",
      agent: "codex",
      originalTokens: 1050,
      bytes: Buffer.byteLength(archived),
      createdAt: "2026-01-01T00:50:00.000Z",
    },
  ]);
  assert.equal(callList().length, 20);
  assert.equal(callList({ limit: 80 }).length, 50);
});

it("reports doctor JSON and leaves shadow and client files untouched", (t) => {
  const home = fixtureDir(t);
  const codexPath = join(home, ".codex", "config.toml");
  const claudePath = join(home, ".claude", "settings.json");
  const antigravityPath = join(home, ".gemini", "antigravity");
  const shadowDir = join(home, "shadow");
  mkdirSync(join(home, ".codex"));
  writeFileSync(codexPath, 'api_key = "synthetic-config-value"');
  mkdirSync(antigravityPath, { recursive: true });
  mkdirSync(shadowDir);
  if (process.platform !== "win32") chmodSync(shadowDir, 0o755);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const env = { ...process.env, HOME: home, USERPROFILE: home, LIVE_COMPACT_DIR: shadowDir };
  const run = (args: string[], cliEnv = env) =>
    execFileSync(process.execPath, [cli, ...args], { env: cliEnv, encoding: "utf8", timeout: 5000 });

  assert.match(run(["--help"]), /doctor \[--json\]/);
  const args = ["doctor", "--model", "private-route/example"];
  const output = run([...args, "--json"]);
  const report = JSON.parse(output);
  assert.equal(report.pricing.model, "example");
  assert.doesNotMatch(output, /private-route/);
  assert.doesNotMatch(run(args), /private-route/);
  assert.deepEqual(report.node, {
    version: process.version,
    zstdDecompressSync: typeof zlib.zstdDecompressSync === "function",
  });
  const posix = process.platform !== "win32";
  assert.deepEqual(report.shadow, {
    path: shadowDir, exists: true, isDirectory: true,
    mode: posix ? "0755" : null, privateMode: posix ? false : null,
  });
  assert.equal(report.pricing.source, "unknown");
  assert.equal(report.magpie, undefined);
  assert.equal(report.pricing.strategy, "auto");
  assert.equal(JSON.parse(run(["doctor", "--model", "gpt-5.4-mini", "--json"])).pricing.source, "builtin");
  assert.deepEqual(report.clients, {
    codex: { path: codexPath, exists: true },
    claude: { path: claudePath, exists: false },
    antigravity: { path: antigravityPath, exists: true },
  });
  assert.ok(!output.includes("synthetic-config-value"));
  if (posix) assert.equal(statSync(shadowDir).mode & 0o777, 0o755);

  const missing = join(home, "missing-shadow");
  assert.deepEqual(JSON.parse(run(["doctor", "--json"], { ...env, LIVE_COMPACT_DIR: missing })).shadow, {
    path: missing, exists: false, isDirectory: false, mode: null, privateMode: null,
  });
  assert.equal(existsSync(missing), false);
});
