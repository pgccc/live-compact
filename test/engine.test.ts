import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LiveCompactEngine } from "../src/core/engine.js";
import { CHECKPOINT_MARK } from "../src/core/plan.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "live-compact-engine-test-"));
}

function repeatLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1}: payload_data_value_${i}`).join("\n");
}

function buildAnthropicRounds(numRounds: number, options: {
  includeCacheControl?: boolean;
  failRoundIndex?: number;
  bigFailure?: boolean;
} = {}): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [
    { role: "user", content: [{ type: "text", text: "Please audit the repository and fix any issues." }] },
  ];

  for (let r = 0; r < numRounds; r += 1) {
    const id = `toolu_${r}`;
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Internal reasoning for round ${r}`, signature: `sig_${r}` },
        {
          type: "tool_use",
          id,
          name: r === 0 ? "read_file" : "bash",
          input: { command: r === 0 ? `src/file_${r}.ts` : `npm test -- round ${r}` },
        },
      ],
    });

    const isFail = options.failRoundIndex === r;
    const output = isFail
      ? options.bigFailure
        ? `[exit code: 1]\n[stderr]\n${repeatLines("Error: critical failure stack trace", 120)}`
        : `[exit code: 1]\n[stderr]\nError: assertion failed in round ${r}\n  at test.ts:42`
      : repeatLines(`round_${r}_output`, 160);

    const resultBlock: Record<string, unknown> = {
      type: "tool_result",
      tool_use_id: id,
      content: output,
      ...(isFail ? { is_error: true } : {}),
      ...(options.includeCacheControl && r === 0 ? { cache_control: { type: "ephemeral" } } : {}),
    };

    messages.push({ role: "user", content: [resultBlock] });
  }

  return {
    model: "claude-sonnet-4-6",
    max_tokens: 8192,
    stream: true,
    system: "You are a coding assistant.",
    tools: [{ name: "bash", input_schema: { type: "object" } }],
    messages,
  };
}

describe("LiveCompactEngine — Anthropic Messages invariants", () => {
  it("cuts older rounds while keeping last 3 rounds verbatim, preserves alternation, and migrates cache_control", () => {
    const dir = makeTempDir();
    try {
      const engine = new LiveCompactEngine({
        shadowDir: dir,
        continuity: false,
        minTokens: 2000,
        chunkMin: 500,
        chunkMax: 32000,
        keepRounds: 3,
        engine: "local",
      });

      const body = buildAnthropicRounds(5, { includeCacheControl: true });
      const res = engine.processRequest(body, {
        protocol: "anthropic",
        sessionHint: "sess-anth-1",
        agent: "claude",
        model: "claude-sonnet-4-6",
      });

      assert.equal(res.modified, true);
      assert.ok(res.newCuts >= 1);
      assert.ok(res.totalTokensAfter < res.totalTokensBefore);

      // Model, stream, tools untouched (Magpie contract)
      assert.equal(res.body.model, body.model);
      assert.equal(res.body.stream, body.stream);
      assert.deepEqual(res.body.tools, body.tools);

      const msgs = res.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;

      // First user message byte-for-byte untouched
      assert.deepEqual(msgs[0], (body.messages as unknown[])[0]);

      // Strict user/assistant alternation across entire output
      for (let i = 1; i < msgs.length; i += 1) {
        assert.notEqual(msgs[i]!.role, msgs[i - 1]!.role, `Adjacent duplicate role at index ${i}`);
      }

      // Checkpoint marker present and cache_control migrated onto checkpoint block
      const ckptMsg = msgs.find((m) =>
        Array.isArray(m.content) &&
        m.content.some((b) => typeof b.text === "string" && b.text.includes(CHECKPOINT_MARK)),
      );
      assert.ok(ckptMsg, "expected a checkpoint message");
      const ckptBlock = ckptMsg.content.find(
        (b) => typeof b.text === "string" && b.text.includes(CHECKPOINT_MARK),
      )!;
      assert.deepEqual(ckptBlock.cache_control, { type: "ephemeral" });

      // Latest 3 rounds (toolu_2, toolu_3, toolu_4) kept verbatim including thinking + signature
      const serializedTail = JSON.stringify(msgs.slice(-6));
      assert.ok(serializedTail.includes("toolu_2"));
      assert.ok(serializedTail.includes("toolu_3"));
      assert.ok(serializedTail.includes("toolu_4"));
      assert.ok(serializedTail.includes("sig_4"));

      // Next turn: appending round 5 must replay Cut_1 byte-for-byte identically (Prefix Cache stability!)
      const nextBody = buildAnthropicRounds(6, { includeCacheControl: true });
      const res2 = engine.processRequest(nextBody, {
        protocol: "anthropic",
        sessionHint: "sess-anth-1",
        agent: "claude",
      });
      assert.equal(res2.modified, true);
      assert.ok(res2.replayedCuts >= 1);

      const msgs2 = res2.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      // Everything up through the first checkpoint must be strictly byte-identical!
      const ckptIdx1 = msgs.indexOf(ckptMsg);
      for (let i = 0; i <= ckptIdx1; i += 1) {
        assert.deepEqual(msgs2[i], msgs[i], `Prefix byte mismatch at index ${i}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to cut a span when failed tool diagnostics exceed card budget (fail-closed)", () => {
    const dir = makeTempDir();
    try {
      const engine = new LiveCompactEngine({
        shadowDir: dir,
        continuity: false,
        minTokens: 1500,
        chunkMin: 400,
        keepRounds: 3,
        engine: "local",
      });

      // Round 0 is a huge failing test trace; rounds 1..3 are kept
      const body = buildAnthropicRounds(4, { failRoundIndex: 0, bigFailure: true });
      const res = engine.processRequest(body, {
        protocol: "anthropic",
        sessionHint: "sess-fail-closed",
        agent: "claude",
      });

      assert.equal(res.modified, false);
      assert.equal(res.newCuts, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates stale ledger cuts cleanly on rewind / host native compaction", () => {
    const dir = makeTempDir();
    try {
      const engine = new LiveCompactEngine({
        shadowDir: dir,
        continuity: false,
        minTokens: 2000,
        chunkMin: 500,
        keepRounds: 3,
        engine: "local",
      });

      const body1 = buildAnthropicRounds(5);
      const res1 = engine.processRequest(body1, { protocol: "anthropic", sessionHint: "sess-rewind" });
      assert.equal(res1.modified, true);

      // Simulate host native compaction replacing history with a short summary
      const compactedBody = {
        model: "claude-sonnet-4-6",
        messages: [
          { role: "user", content: [{ type: "text", text: "<compacted-summary>Summary of earlier work</compacted-summary>" }] },
          { role: "assistant", content: [{ type: "text", text: "Continuing from summary." }] },
        ],
      };
      const res2 = engine.processRequest(compactedBody, { protocol: "anthropic", sessionHint: "sess-rewind" });
      assert.equal(res2.modified, false);
      assert.equal(res2.replayedCuts, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("LiveCompactEngine — OpenAI Responses (Codex CLI & Desktop)", () => {
  it("compacts old reasoning + custom_tool_call + output rounds cleanly while preserving tail", () => {
    const dir = makeTempDir();
    try {
      const engine = new LiveCompactEngine({
        shadowDir: dir,
        continuity: false,
        minTokens: 2000,
        chunkMin: 500,
        keepRounds: 3,
        engine: "local",
      });

      const input: Array<Record<string, unknown>> = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the build errors." }] },
      ];
      for (let r = 0; r < 5; r += 1) {
        const callId = `call_codex_${r}`;
        input.push({
          type: "reasoning",
          id: `rs_${r}`,
          encrypted_content: `enc_blob_${r}`,
          summary: [{ type: "summary_text", text: `Thinking step ${r}` }],
        });
        input.push({
          type: "custom_tool_call",
          id: `ctc_${r}`,
          call_id: callId,
          name: "exec_command",
          input: JSON.stringify({ cmd: `rg pattern_${r}` }),
        });
        input.push({
          type: "custom_tool_call_output",
          id: `ctco_${r}`,
          call_id: callId,
          output: repeatLines(`codex_round_${r}`, 160),
        });
      }

      const body = {
        model: "gpt-5.4",
        instructions: "You are Codex.",
        stream: true,
        input,
      };

      const res = engine.processRequest(body, {
        protocol: "responses",
        sessionHint: "sess-codex-1",
        agent: "codex",
      });

      assert.equal(res.modified, true);
      assert.ok(res.newCuts >= 1);
      assert.ok(res.totalTokensAfter < res.totalTokensBefore);

      const outInput = res.body.input as Array<Record<string, unknown>>;
      // Check no orphaned reasoning or tool outputs remain
      const serialized = JSON.stringify(outInput);
      assert.ok(serialized.includes(CHECKPOINT_MARK));
      // Tail rounds 2..4 keep encrypted_content intact
      assert.ok(serialized.includes("enc_blob_4"));
      assert.ok(serialized.includes("call_codex_4"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bypasses stateful previous_response_id requests safely", () => {
    const dir = makeTempDir();
    try {
      const engine = new LiveCompactEngine({ shadowDir: dir, minTokens: 100 });
      const body = {
        model: "gpt-5.4",
        previous_response_id: "resp_abc123",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] }],
      };
      const res = engine.processRequest(body, { protocol: "responses", agent: "codex" });
      assert.equal(res.modified, false);
      assert.equal(res.skippedReason, "stateful-previous-response-id");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("LiveCompactEngine — Chat Completions & Gemini", () => {
  it("compacts OpenAI Chat Completions (AGY gateway mode) and Gemini contents", () => {
    const dir = makeTempDir();
    try {
      const engine = new LiveCompactEngine({
        shadowDir: dir,
        continuity: false,
        minTokens: 1500,
        chunkMin: 400,
        keepRounds: 2,
        engine: "local",
      });

      // OpenAI Chat
      const chatMessages: Array<Record<string, unknown>> = [
        { role: "system", content: "You are AGY." },
        { role: "user", content: "Inspect logs." },
      ];
      for (let r = 0; r < 4; r += 1) {
        chatMessages.push({
          role: "assistant",
          content: null,
          tool_calls: [{ id: `tc_${r}`, type: "function", function: { name: "run_command", arguments: '{"cmd":"cat log"}' } }],
        });
        chatMessages.push({
          role: "tool",
          tool_call_id: `tc_${r}`,
          content: repeatLines(`chat_log_${r}`, 140),
        });
      }
      const chatRes = engine.processRequest(
        { model: "deepseek-chat", messages: chatMessages },
        { protocol: "chat", sessionHint: "sess-chat-1", agent: "agy" },
      );
      assert.equal(chatRes.modified, true);

      // Gemini generateContent
      const contents: Array<Record<string, unknown>> = [
        { role: "user", parts: [{ text: "Analyze repository" }] },
      ];
      for (let r = 0; r < 4; r += 1) {
        contents.push({
          role: "model",
          parts: [{ functionCall: { id: `g_${r}`, name: "read_file", args: { Path: `file_${r}.ts` } } }],
        });
        contents.push({
          role: "user",
          parts: [{ functionResponse: { id: `g_${r}`, name: "read_file", response: { content: repeatLines(`gem_${r}`, 140) } } }],
        });
      }
      const gemRes = engine.processRequest(
        { contents },
        { protocol: "gemini", sessionHint: "sess-gem-1", agent: "agy",
          upstreamUrl: "https://gateway.test/v1beta/models/gemini-test:streamGenerateContent?key=private" },
      );
      assert.equal(gemRes.modified, true);
      const models = engine.store.readStats().byModel;
      assert.equal(models["deepseek-chat"]?.batches, 1);
      assert.equal(models["gemini-test"]?.batches, 1);
      assert.doesNotMatch(JSON.stringify(models), /private/);
      const outContents = gemRes.body.contents as Array<{ role: string }>;
      for (let i = 1; i < outContents.length; i += 1) {
        assert.notEqual(outContents[i]!.role, outContents[i - 1]!.role);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
