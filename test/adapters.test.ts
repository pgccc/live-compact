import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { processAgyPostToolUse } from "../src/adapters/agy-hook.js";
import { onRequest, onResponse } from "../src/adapters/magpie.hooks.js";
import { ShadowStore } from "../src/core/shadow.js";
import { handleMcpRequest } from "../src/mcp/server.js";
import { createLiveCompactProxy } from "../src/proxy/server.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "live-compact-adapters-test-"));
}

function bigText(tag: string, lines: number): string {
  return Array.from({ length: lines }, (_, i) => `${tag} line=${i + 1} value=sample_payload_${i}`).join("\n");
}

describe("Magpie Hook Adapter", () => {
  it("reports ready on compacted requests, preserves model/stream/tools, and records response usage", async () => {
    const dir = makeTempDir();
    try {
      const reports: Array<{ code: string; bytes?: number }> = [];
      const messages: Array<Record<string, unknown>> = [
        { role: "user", content: [{ type: "text", text: "Debug issue" }] },
      ];
      for (let r = 0; r < 5; r += 1) {
        messages.push({
          role: "assistant",
          content: [{ type: "tool_use", id: `m_${r}`, name: "bash", input: { cmd: `echo ${r}` } }],
        });
        messages.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `m_${r}`, content: bigText(`magpie_${r}`, 160) }],
        });
      }

      const body = {
        model: "claude-sonnet-4-6",
        stream: true,
        tools: [{ name: "bash" }],
        tool_choice: { type: "auto" },
        messages,
      };

      const ctx = {
        protocol: "anthropic",
        model: "claude-sonnet-4-6",
        stream: true,
        session: "magpie-sess-1",
        caller: { agent: "claude", name: "Claude Code" },
        options: {
          shadowDir: dir,
          continuity: false,
          minTokens: 1500,
          chunkMin: 400,
          keepRounds: 3,
          engine: "local",
        },
        report: (code: string, bytes?: number) => reports.push({ code, bytes }),
      };

      const modified = await onRequest(body, ctx);
      assert.ok(modified, "expected compacted body");
      assert.equal(modified.model, body.model);
      assert.equal(modified.stream, body.stream);
      assert.deepEqual(modified.tools, body.tools);
      assert.deepEqual(modified.tool_choice, body.tool_choice);
      assert.equal(reports[0]?.code, "ready");
      assert.ok((reports[0]?.bytes ?? 0) > 0);

      await onResponse(
        { usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 8000 } },
        ctx,
      );

      const store = new ShadowStore(dir, 64 * 1024 * 1024);
      const stats = store.readStats();
      assert.equal(stats.totalCacheReadTokens, 8000);
      assert.equal(stats.byAgent.claude?.cuts, 1);
      assert.deepEqual(stats.byModel[ctx.model], { batches: 1, savedTokens: stats.totalSavedTokens });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP Recall & Status Server", () => {
  it("lists tools, recalls archived text with regex and pagination, and reports status", () => {
    const dir = makeTempDir();
    try {
      const store = new ShadowStore(dir, 64 * 1024 * 1024);
      const body = [
        "line alpha",
        "line beta SPECIAL_TOKEN_42",
        "line gamma",
        "line delta SPECIAL_TOKEN_99",
      ].join("\n");
      const saved = store.writeBackup("anthropic:s1", "cut_test_01", body);
      assert.equal(saved.ok, true);

      const listRaw = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, store, { allSessions: true });
      assert.ok(listRaw);
      const list = JSON.parse(listRaw);
      assert.equal(list.result.tools.length, 3);

      const recallRaw = handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "live_compact_recall",
            arguments: { ref_id: "cut_test_01", pattern: "SPECIAL_TOKEN" },
          },
        },
        store, { allSessions: true },
      );
      assert.ok(recallRaw);
      const recall = JSON.parse(recallRaw);
      const text = recall.result.content[0].text as string;
      assert.ok(text.includes("SPECIAL_TOKEN_42"));
      assert.ok(text.includes("SPECIAL_TOKEN_99"));
      assert.ok(!text.includes("line gamma"));

      const statusRaw = handleMcpRequest(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "live_compact_status", arguments: {} } },
        store, { allSessions: true },
      );
      assert.ok(statusRaw);
      assert.ok(statusRaw.includes("shadowDir"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AGY PostToolUse Ingress Hook", () => {
  it("backs up and compresses large non-error tool output, while skipping failures", () => {
    const dir = makeTempDir();
    try {
      const transcriptFull = join(dir, "transcript_full.jsonl");
      const transcriptShort = join(dir, "transcript.jsonl");
      const hugeOutput = bigText("agy_log_entry", 500);

      writeFileSync(
        transcriptFull,
        `${JSON.stringify({
          step_index: 12,
          type: "GENERIC",
          tool_call_id: "toolu_agy_12",
          content: hugeOutput,
        })}\n`,
      );

      // Non-error large output -> compressed + backed up
      const res = processAgyPostToolUse(
        {
          conversationId: "conv-agy-1", model: "gemini-test",
          transcriptPath: transcriptShort,
          stepIdx: 12,
          toolCall: { id: "toolu_agy_12", name: "run_command", args: { CommandLine: "cat server.log" } },
        },
        { shadowDir: dir, agyIngressMinTokens: 1000 },
      );

      assert.ok(res.overwriteResult);
      assert.ok(res.overwriteResult.includes("live_compact_recall"));
      const refMatch = res.overwriteResult.match(/ref_id="(agy_[^"]+)"/);
      assert.ok(refMatch);

      // Verify full original is recallable from ShadowStore
      const store = new ShadowStore(dir, 64 * 1024 * 1024);
      assert.equal(store.readStats().byModel["gemini-test"]?.batches, 1);
      const recalled = store.recall({ refId: refMatch[1]!, pattern: "line=499" });
      assert.equal(recalled.ok, true);
      assert.ok(recalled.content?.includes("line=499"));

      // Failed tool -> untouched ({})
      const errRes = processAgyPostToolUse(
        {
          conversationId: "conv-agy-1",
          transcriptPath: transcriptShort,
          stepIdx: 12,
          error: "exit status 1",
          toolCall: { id: "toolu_agy_12", name: "run_command" },
        },
        { shadowDir: dir, agyIngressMinTokens: 1000 },
      );
      assert.deepEqual(errRes, {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Standalone HTTP/SSE Reverse Proxy", () => {
  it("intercepts /v1/messages, compacts before forwarding to upstream, and sniffs SSE usage", async () => {
    const dir = makeTempDir();
    let seenMessagesCount = 0;

    const mockUpstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: unknown[] };
      seenMessagesCount = parsed.messages?.length ?? 0;

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: { usage: { input_tokens: 900, cache_read_input_tokens: 4500 } },
        })}\n\n`,
      );
      res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
      res.end();
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
    const upAddr = mockUpstream.address();
    const upPort = typeof upAddr === "object" && upAddr ? upAddr.port : 0;

    const proxy = createLiveCompactProxy({
      host: "127.0.0.1",
      port: 0,
      anthropicUpstream: `http://127.0.0.1:${upPort}`,
      compactOptions: {
        shadowDir: dir,
        continuity: false,
        minTokens: 1500,
        chunkMin: 400,
        keepRounds: 3,
        engine: "local",
      },
    });

    try {
      const bound = await proxy.listen();
      const messages: Array<Record<string, unknown>> = [
        { role: "user", content: [{ type: "text", text: "Start task" }] },
      ];
      for (let r = 0; r < 5; r += 1) {
        messages.push({
          role: "assistant",
          content: [{ type: "tool_use", id: `p_${r}`, name: "bash", input: { cmd: `cmd ${r}` } }],
        });
        messages.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `p_${r}`, content: bigText(`proxy_${r}`, 160) }],
        });
      }

      const resp = await fetch(`http://${bound.host}:${bound.port}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-session-id": "proxy-test-sess",
          "user-agent": "claude-code/2.1",
        },
        body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages }),
      });

      assert.equal(resp.status, 200);
      const streamText = await resp.text();
      assert.ok(streamText.includes("message_stop"));
      // Original had 11 messages; after compacting earlier rounds upstream must see fewer messages
      assert.ok(seenMessagesCount > 0 && seenMessagesCount < messages.length);

      // Health & stats endpoints work
      const statsResp = await fetch(`http://${bound.host}:${bound.port}/_live_compact/stats`);
      const statsJson = (await statsResp.json()) as { totalCacheReadTokens: number };
      assert.equal(statsJson.totalCacheReadTokens, 4500);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
