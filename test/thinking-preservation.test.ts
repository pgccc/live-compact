import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DshCompact, dshItems } from "../src/adapters/dsh.js";
import { resolveConfig } from "../src/core/config.js";
import { planBatch, pressure, schedule } from "../src/core/continuity.js";
import { LiveCompactEngine } from "../src/core/engine.js";
import { buildSlimToolResult, buildToolSkeleton, isSlimmedText, SLIM_MARK } from "../src/core/skeleton.js";
import { taskState } from "../src/core/task-state.js";
import { anthropicAdapter } from "../src/protocols/anthropic.js";
import { chatAdapter } from "../src/protocols/chat.js";
import { geminiAdapter } from "../src/protocols/gemini.js";
import { responsesAdapter } from "../src/protocols/responses.js";

function setupDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "lc-thinking-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTsFile(name: string, extraBodyLines = 180): string {
  const filler = Array.from({ length: extraBodyLines }, (_, i) => `  const step_${i} = input + ${i};`).join("\n");
  return [
    `import { helperA } from "./helper-a.js";`,
    `import type { Config } from "./types.js";`,
    ``,
    `export interface ${name}Options {`,
    `  retries: number;`,
    `  timeoutMs: number;`,
    `}`,
    ``,
    `export class ${name}Runner {`,
    `  run(input: number): number {`,
    filler,
    `    return input + 1;`,
    `  }`,
    `}`,
    ``,
    `export function compute${name}(cfg: Config, value: number): number {`,
    `  return value * 2;`,
    `}`,
  ].join("\n");
}

function makePyFile(extraLines = 120): string {
  const filler = Array.from({ length: extraLines }, (_, i) => `    total += ${i}`).join("\n");
  return [
    `from dataclasses import dataclass`,
    `import json`,
    ``,
    `class BillingEngine:`,
    `    def calculate_invoice(self, amount: int) -> int:`,
    filler,
    `        return total + amount`,
    ``,
    `def format_receipt(total: int) -> str:`,
    `    return f"USD {total}"`,
  ].join("\n");
}

test("skeletonizer extracts multi-language outlines with true line ranges and zero cryptic encoding", () => {
  const tsText = makeTsFile("Order", 140);
  const tsSkel = buildToolSkeleton({ toolName: "read", command: "src/order.ts", text: tsText });
  assert.equal(tsSkel.kind, "code");
  const tsJoined = tsSkel.lines.join("\n");
  assert.match(tsJoined, /Imports \(2\):/);
  assert.match(tsJoined, /export interface OrderOptions/);
  assert.match(tsJoined, /retries: number;/, "compact interfaces/constants should inline fields to prevent re-reads");
  assert.match(tsJoined, /export class OrderRunner/);
  assert.match(tsJoined, /export function computeOrder/);
  assert.match(tsJoined, /return value \* 2;/, "compact short functions should inline body lines");
  assert.match(tsJoined, /L\d+-L\d+:/);
  assert.doesNotMatch(tsJoined, /[¤§]/);

  // DSH numbered <path> envelope unwraps accurately and preserves 1-based source line numbers.
  const pyLines = makePyFile(90).split("\n");
  const wrappedPy = [
    "<path>billing.py</path>",
    "<type>file</type>",
    "<content>",
    ...pyLines.map((l, i) => `${i + 1}: ${l}`),
    "",
    `(End of file - total ${pyLines.length} lines)`,
    "</content>",
  ].join("\n");
  const pySkel = buildToolSkeleton({ toolName: "read", command: "billing.py", text: wrappedPy });
  assert.equal(pySkel.kind, "code");
  assert.equal(pySkel.file, "billing.py");
  const pyJoined = pySkel.lines.join("\n");
  assert.match(pyJoined, /L4-L\d+: class BillingEngine:/);
  assert.match(pyJoined, /def calculate_invoice/);
  assert.match(pyJoined, /def format_receipt/);

  // DSH <path> with absolute vs relative command path mismatch and blank numbered lines ("2:") still unwraps cleanly.
  const mismatchedWrapped = [
    "<path>/abs/workspace/order.ts</path>",
    "<type>file</type>",
    "<content>",
    ...tsText.split("\n").map((l, i) => (l === "" ? `${i + 1}:` : `${i + 1}: ${l}`)),
    "",
    `(End of file - total ${tsText.split("\n").length} lines)`,
    "</content>",
  ].join("\n");
  const absSkel = buildToolSkeleton({ toolName: "read", command: "order.ts", text: mismatchedWrapped });
  assert.equal(absSkel.kind, "code");
  const absJoined = absSkel.lines.join("\n");
  assert.match(absJoined, /export interface OrderOptions/);
  assert.match(absJoined, /export function computeOrder/);
  assert.doesNotMatch(absJoined, /L1: 1:|no top-level symbols/);

  // Grep/search outputs are grouped by file path rather than head(2)+tail(6).
  const grepLines = [
    ...Array.from({ length: 30 }, (_, i) => `src/api/routes.ts:${i + 10}:  router.get("/item/${i}", handler)`),
    ...Array.from({ length: 12 }, (_, i) => `src/core/auth.ts:${i + 5}:  verifyToken(req)`),
  ].join("\n");
  const searchSkel = buildToolSkeleton({ toolName: "grep", command: "rg router", text: grepLines });
  assert.equal(searchSkel.kind, "search");
  assert.match(searchSkel.lines.join("\n"), /src\/api\/routes\.ts \(30\)/);
  assert.match(searchSkel.lines.join("\n"), /src\/core\/auth\.ts \(12\)/);

  // Slimmed payload carries neutral framing and recall guidance.
  const slimmed = buildSlimToolResult(
    {
      wireIndex: 2,
      role: "tool",
      isGenuineUserBoundary: false,
      isCheckpoint: false,
      toolCalls: [],
      toolResultIds: ["c1"],
      toolName: "read",
      command: "src/order.ts",
      isError: false,
      text: tsText,
      reasoningText: "",
      tokens: 4200,
      fingerprint: "fp",
      balancedBefore: false,
      balancedAfter: true,
    },
    { refId: "cut_test_12345678" },
  );
  assert.ok(isSlimmedText(slimmed));
  assert.ok(slimmed.startsWith(SLIM_MARK));
  assert.match(slimmed, /引用编号: cut_test_12345678/);
  assert.match(slimmed, /live_compact_recall/);
  assert.doesNotMatch(slimmed, /不可信历史证据/);
});

test("Tier 1 in-place tool slimming keeps assistant conclusions and zero fake messages across all 4 protocols", (t) => {
  const dir = setupDir(t);
  const bigCode = (idx: number) => makeTsFile(`Module${idx}`, 500);
  const analysis = (idx: number) => `Architectural conclusion #${idx}: Module${idx}Runner must keep synchronous validation.`;

  // 1. Anthropic: preserves assistant reasoning text & tool_use, injects zero fake assistant/user checkpoints.
  {
    const messages: Record<string, unknown>[] = [
      { role: "user", content: [{ type: "text", text: "Refactor modules carefully." }] },
    ];
    for (let i = 0; i < 12; i += 1) {
      messages.push({
        role: "assistant",
        content: [
          { type: "text", text: analysis(i) },
          { type: "tool_use", id: `tu_${i}`, name: "read", input: { file_path: `src/mod${i}.ts` } },
        ],
      });
      messages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `tu_${i}`, content: bigCode(i) }],
      });
    }
    const engine = new LiveCompactEngine({ shadowDir: dir, engine: "local", minTokens: 10_000, batchMinSavings: 2_000 }, {});
    const outcome = engine.processRequest({ model: "claude-test", messages }, { protocol: "anthropic", contextWindow: 80_000, sessionHint: "anth-slim" });
    assert.ok(outcome.modified && outcome.newCuts > 0);
    assert.equal(outcome.decision?.slimmed, true);
    const outMsgs = outcome.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    // Exact same message count — no synthetic user checkpoints or fake assistant acks!
    assert.equal(outMsgs.length, messages.length);
    const serialized = JSON.stringify(outMsgs);
    assert.ok(serialized.includes(analysis(0)), "assistant conclusion must survive Tier 1 slimming");
    assert.ok(!serialized.includes("已接收摘录卡"), "must never inject fake assistant acknowledgements");
    assert.ok(serialized.includes("export class Module0Runner"), "slimmed tool_result must preserve code outline");
    // Ledger replay is byte-for-byte stable across engine restarts.
    const restarted = new LiveCompactEngine({ shadowDir: dir, engine: "local", minTokens: 10_000, batchMinSavings: 2_000 }, {});
    const replay = restarted.processRequest({ model: "claude-test", messages }, { protocol: "anthropic", contextWindow: 80_000, sessionHint: "anth-slim" });
    assert.equal(replay.replayedCuts, outcome.newCuts);
    assert.deepEqual(replay.body, outcome.body);
  }

  // 2. OpenAI Responses: slimmed output stays a function_call_output with intact call_id.
  {
    const input: Record<string, unknown>[] = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Audit modules" }] }];
    for (let i = 0; i < 12; i += 1) {
      input.push(
        { type: "message", role: "assistant", content: [{ type: "output_text", text: analysis(i) }] },
        { type: "function_call", call_id: `fc_${i}`, name: "read", arguments: JSON.stringify({ path: `src/mod${i}.ts` }) },
        { type: "function_call_output", call_id: `fc_${i}`, output: bigCode(i) },
      );
    }
    const engine = new LiveCompactEngine({ shadowDir: dir, engine: "local", minTokens: 10_000, batchMinSavings: 2_000 }, {});
    const outcome = engine.processRequest({ model: "gpt-test", input }, { protocol: "responses", contextWindow: 80_000, sessionHint: "resp-slim" });
    assert.ok(outcome.modified && outcome.newCuts > 0);
    const outInput = outcome.body.input as Array<Record<string, unknown>>;
    assert.equal(outInput.length, input.length);
    const firstOut = outInput[3]!;
    assert.equal(firstOut.type, "function_call_output");
    assert.equal(firstOut.call_id, "fc_0");
    assert.ok(isSlimmedText(String(firstOut.output)));
    assert.ok(JSON.stringify(outInput).includes(analysis(0)));
  }

  // 3. OpenAI Chat Completions: slimmed output stays role="tool" with intact tool_call_id.
  {
    const messages: Record<string, unknown>[] = [{ role: "user", content: "Inspect chat modules" }];
    for (let i = 0; i < 12; i += 1) {
      messages.push(
        {
          role: "assistant",
          content: analysis(i),
          tool_calls: [{ id: `tc_${i}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: `src/mod${i}.ts` }) } }],
        },
        { role: "tool", tool_call_id: `tc_${i}`, name: "read", content: bigCode(i) },
      );
    }
    const engine = new LiveCompactEngine({ shadowDir: dir, engine: "local", minTokens: 10_000, batchMinSavings: 2_000 }, {});
    const outcome = engine.processRequest({ model: "deepseek-chat", messages }, { protocol: "chat", contextWindow: 80_000, sessionHint: "chat-slim" });
    assert.ok(outcome.modified && outcome.newCuts > 0);
    const outMsgs = outcome.body.messages as Array<Record<string, unknown>>;
    assert.equal(outMsgs.length, messages.length);
    assert.equal(outMsgs[2]!.role, "tool");
    assert.equal(outMsgs[2]!.tool_call_id, "tc_0");
    assert.ok(isSlimmedText(String(outMsgs[2]!.content)));
    assert.equal(outMsgs[1]!.content, analysis(0));
  }

  // 4. Gemini: slimmed functionResponse keeps role="user" and id/name with zero fake model turns.
  {
    const contents: Record<string, unknown>[] = [{ role: "user", parts: [{ text: "Inspect gemini modules" }] }];
    for (let i = 0; i < 12; i += 1) {
      contents.push(
        {
          role: "model",
          parts: [
            { text: analysis(i) },
            { functionCall: { id: `gf_${i}`, name: "read", args: { path: `src/mod${i}.ts` } } },
          ],
        },
        {
          role: "user",
          parts: [{ functionResponse: { id: `gf_${i}`, name: "read", response: { content: bigCode(i) } } }],
        },
      );
    }
    const engine = new LiveCompactEngine({ shadowDir: dir, engine: "local", minTokens: 10_000, batchMinSavings: 2_000 }, {});
    const outcome = engine.processRequest({ contents }, { protocol: "gemini", contextWindow: 80_000, sessionHint: "gem-slim" });
    assert.ok(outcome.modified && outcome.newCuts > 0);
    const outContents = outcome.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    assert.equal(outContents.length, contents.length);
    const respPart = outContents[2]!.parts[0]!.functionResponse as { id: string; name: string; response: { output: string } };
    assert.equal(respPart.id, "gf_0");
    assert.equal(respPart.name, "read");
    assert.ok(isSlimmedText(respPart.response.output));
    assert.ok(!JSON.stringify(outContents).includes("已接收摘录卡"));
  }

  // Parse round-trip recognizes slimmed tool items across all 4 adapters.
  assert.equal(anthropicAdapter.parse({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: `${SLIM_MARK} test` }] }] }).items[0]?.isSlimmed, true);
  assert.equal(responsesAdapter.parse({ input: [{ type: "function_call_output", call_id: "x", output: `${SLIM_MARK} test` }] }).items[0]?.isSlimmed, true);
  assert.equal(chatAdapter.parse({ messages: [{ role: "tool", tool_call_id: "x", content: `${SLIM_MARK} test` }] }).items[0]?.isSlimmed, true);
  assert.equal(geminiAdapter.parse({ contents: [{ role: "user", parts: [{ functionResponse: { id: "x", name: "read", response: { output: `${SLIM_MARK} test` } } }] }] }).items[0]?.isSlimmed, true);
});

test("compact read-only architectural anchor files and repeatedly cited specs are protected outside emergency", () => {
  const input: Record<string, unknown>[] = [{ role: "user", content: "Plan the architecture update" }];
  // Round 0: compact types.ts (architectural anchor, <= 3500 tokens)
  input.push(
    { type: "function_call", call_id: "c0", name: "read", arguments: JSON.stringify({ path: "src/types.ts" }) },
    { type: "function_call_output", call_id: "c0", output: makeTsFile("Core", 40) },
  );
  // Round 1: ordinary large file (eligible for slimming)
  input.push(
    { type: "function_call", call_id: "c1", name: "read", arguments: JSON.stringify({ path: "src/worker.ts" }) },
    { type: "function_call_output", call_id: "c1", output: makeTsFile("Worker", 420) },
  );
  // Remaining tail rounds
  for (let i = 2; i < 12; i += 1) {
    input.push(
      { type: "function_call", call_id: `c${i}`, name: "read", arguments: JSON.stringify({ path: `src/tail${i}.ts` }) },
      { type: "function_call_output", call_id: `c${i}`, output: `tail ${i}\n`.repeat(10) },
    );
  }
  const items = responsesAdapter.parse({ input }).items;
  const state = taskState(items);
  assert.equal(state.anchorRead(items[2]!), true, "compact types.ts should be protected as an anchor");
  assert.equal(state.anchorRead(items[4]!), false, "ordinary large worker.ts should not be pinned as an anchor");

  const cfg = resolveConfig({ chunkMin: 500, batchMinSavings: 500 }, {});
  const midPressure = pressure(cfg, 65_000, 100_000)!;
  assert.equal(midPressure.emergency, false);
  const cuts = planBatch(items, cfg, midPressure, () => 200, "cut");
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0]!.mode, "tool-slim");
  assert.equal(cuts[0]!.start, 4, "should skip types.ts anchor and slim worker.ts instead");
});

test("DSH Tier 1 slimming preserves assistant messages, supports verified recall, and keeps raw source on initial read", (t) => {
  const dir = setupDir(t);
  const engine = new DshCompact({ shadowDir: dir, batchMinSavings: 2000 });
  const route = { provider: "deepseek-official", model: "deepseek-chat" };

  type DshMsg = Parameters<typeof dshItems>[0][number];
  const messages: DshMsg[] = [
    { id: "u0", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Review billing module." }] },
  ];
  const pyBody = makePyFile(160);
  const pyLines = pyBody.split("\n");
  const wrappedPy = [
    "<path>billing.py</path>",
    "<type>file</type>",
    "<content>",
    ...pyLines.map((l, i) => `${i + 1}: ${l}`),
    "",
    `(End of file - total ${pyLines.length} lines)`,
    "</content>",
  ].join("\n");

  for (let i = 0; i < 6; i += 1) {
    messages.push(
      {
        id: `a${i}`,
        role: "assistant",
        source: { kind: "model" },
        content: [
          { type: "reasoning", text: "HIDDEN_CHAIN_OF_THOUGHT" },
          { type: "text", text: `Model analysis step ${i}: checking billing invariants.` },
          { type: "tool-call", id: `t${i}`, name: "read", arguments: JSON.stringify({ file_path: i === 0 ? "billing.py" : `mod${i}.py` }) },
        ],
      },
      {
        id: `r${i}`,
        role: "tool",
        source: { kind: "tool" },
        toolCallId: `t${i}`,
        content: [{ type: "text", text: i === 0 ? wrappedPy : `line ${i}\n`.repeat(200) }],
      },
    );
  }
  const nodes = messages.map((m, idx) => ({
    seq: idx + 1,
    tokens: m.role === "tool" ? 9000 : 120,
    heuristicTokens: m.role === "tool" ? 8950 : 115,
  }));

  const diagnostics: import("../src/core/types.js").DecisionDiagnostics = {};
  const cuts = engine.prepareBatch("sess-dsh", route, messages, nodes, 60_000, () => 300, {
    contextWindow: 65_000,
    diagnostics,
  });
  assert.equal(cuts.length, 1);
  const cut = cuts[0]!;
  assert.equal(cut.mode, "tool-slim");
  assert.deepEqual(cut.shadowedSeqs, [3], "only the tool/result seq is replaced; assistant message seq=2 stays intact");
  assert.equal(diagnostics.slimmed, true);
  assert.ok(isSlimmedText(cut.text));
  assert.match(cut.text, /class BillingEngine/);
  assert.doesNotMatch(cut.text, /HIDDEN_CHAIN_OF_THOUGHT/);

  // Applying the slimmed tool result on the surface still allows verified exact/function recall.
  const slimSurface: DshMsg[] = messages.map((m, idx) =>
    idx === 2 ? { ...m, content: [{ type: "text", text: cut.text }] } : m,
  );
  const recalled = engine.recall("sess-dsh", { ref_id: cut.refId, pattern: "format_receipt" });
  assert.match(recalled, /def format_receipt/);
  assert.doesNotMatch(engine.recall("sess-dsh", { ref_id: cut.refId, pattern: "HIDDEN_CHAIN" }), /HIDDEN_CHAIN/);

  const autoNote = engine.taskRecall(
    "sess-dsh",
    slimSurface,
    "billing.py 中 format_receipt 函数是如何实现的？",
    () => 150,
    "q-fn",
  );
  assert.ok(autoNote, "autoRecall must resolve verified backups referenced by Tier 1 slimmed tool nodes");
  assert.match(autoNote.text, /def format_receipt/);

  // Default structuredEncoding=false never rewrites fresh source files before the model sees them.
  const freshMessages: DshMsg[] = [
    { id: "a_prev", role: "assistant", source: { kind: "model" }, content: [{ type: "tool-call", id: "t0", name: "read", arguments: JSON.stringify({ file_path: "billing.py" }) }] },
    { id: "c", role: "tool", source: { kind: "tool" }, toolCallId: "t0", content: [{ type: "text", text: cut.text }] },
    { id: "u1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "只读检查 source.ts" }] },
    { id: "a_new", role: "assistant", source: { kind: "model" }, content: [{ type: "tool-call", id: "c_new", name: "read", arguments: JSON.stringify({ file_path: "source.ts" }) }] },
    {
      id: "r_new",
      role: "tool",
      source: { kind: "tool" },
      toolCallId: "c_new",
      content: [{
        type: "text",
        text: [
          "<path>source.ts</path>",
          "<type>file</type>",
          "<content>",
          ...Array.from({ length: 160 }, (_, i) => `${i + 1}: export const opt${i} = { min: ${i}, max: ${i + 2}, ok: true } as const;`),
          "",
          "(End of file - total 160 lines)",
          "</content>",
        ].join("\n"),
      }],
    },
  ];
  const freshNodes = freshMessages.map((m, i) => ({ seq: i + 1, tokens: i === 4 ? 4000 : 100, heuristicTokens: i === 4 ? 3900 : 90 }));
  assert.equal(engine.prepareStatus("sess-dsh", freshMessages, freshNodes, 26_000, 32_000, () => 400), undefined);
});

test("incremental slimming after an existing cut requires batchMinSavings below emergency (85%)", () => {
  const cfg = resolveConfig({ chunkMin: 1000, batchMinSavings: 8000 }, {});
  // Build history with 1 already-slimmed tool result followed by 1 eligible 3500-token round + 8 tail rounds.
  const makeItems = (eligibleCount: number, tailCount = 8) => {
    const msgs: Parameters<typeof dshItems>[0][number][] = [
      { id: "u0", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Continue task" }] },
      { id: "a_old", role: "assistant", source: { kind: "model" }, content: [{ type: "tool-call", id: "old", name: "read", arguments: JSON.stringify({ file_path: "old.ts" }) }] },
      { id: "r_old", role: "tool", source: { kind: "tool" }, toolCallId: "old", content: [{ type: "text", text: `${SLIM_MARK} 引用编号: dsh_prev_01234567 (read, ~4000 tokens)` }] },
    ];
    const nodes: Parameters<typeof dshItems>[1][number][] = [
      { seq: 1, tokens: 50, heuristicTokens: 50 },
      { seq: 2, tokens: 80, heuristicTokens: 80 },
      { seq: 3, tokens: 200, heuristicTokens: 200 },
    ];
    let seq = 4;
    for (let i = 0; i < eligibleCount + tailCount; i += 1) {
      const id = `r_${i}`;
      msgs.push(
        { id: `a_${i}`, role: "assistant", source: { kind: "model" }, content: [{ type: "tool-call", id, name: "read", arguments: JSON.stringify({ file_path: `mod${i}.ts` }) }] },
        { id: `t_${i}`, role: "tool", source: { kind: "tool" }, toolCallId: id, content: [{ type: "text", text: makeTsFile(`Inc${i}`, 120) }] },
      );
      nodes.push(
        { seq: seq++, tokens: 80, heuristicTokens: 80 },
        { seq: seq++, tokens: 3500, heuristicTokens: 3450 },
      );
    }
    return dshItems(msgs, nodes);
  };

  // High pressure (78% < 85% emergency): policy.minimum drops to window*5%=3000,
  // but repeat slimming must wait until incremental savings >= batchMinSavings (8000) without falling back to Tier 2.
  const highPolicy = pressure(cfg, 47_000, 60_000)!;
  assert.equal(highPolicy.high, true);
  assert.equal(highPolicy.emergency, false);
  assert.equal(highPolicy.minimum, 3000);

  const diagSmall: import("../src/core/continuity.js").ScheduleDiagnostics = {
    total: 47_000, window: 60_000, growth: 0, projected: 47_000, cooldownRemaining: 0, predictive: false,
  };
  const blocked = planBatch(makeItems(1), cfg, highPolicy, () => 250, "dsh", false, undefined, diagSmall);
  assert.deepEqual(blocked, []);
  assert.equal(diagSmall.reason, "insufficient-savings");
  assert.equal(diagSmall.plannedSavings, 3250);

  // Once 3 eligible rounds accumulate (3 * 3250 = 9750 >= 8000), batch proceeds in-place via Tier 1.
  const allowed = planBatch(makeItems(3), cfg, highPolicy, () => 250, "dsh");
  assert.equal(allowed.length, 3);
  assert.ok(allowed.every((c) => c.mode === "tool-slim"));

  // At emergency pressure (>= 85%, keep=5), even 1 round (3250 >= 3000) is allowed immediately for capacity safety.
  const emergencyPolicy = pressure(cfg, 52_000, 60_000)!;
  assert.equal(emergencyPolicy.emergency, true);
  const emergencyAllowed = planBatch(makeItems(1, 5), cfg, emergencyPolicy, () => 250, "dsh");
  assert.equal(emergencyAllowed.length, 1);
  assert.equal(emergencyAllowed[0]!.mode, "tool-slim");
});

test("compactAtTurnBoundary defers mid-turn compaction until the model finishes its turn, except at emergency or long loops", () => {
  const cfg = resolveConfig({ compactAtTurnBoundary: true }, {});
  const buildTurn = (roundsInTurn: number) => {
    const input: Record<string, unknown>[] = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Fix bug" }] }];
    for (let i = 0; i < roundsInTurn; i += 1) {
      input.push(
        { type: "function_call", call_id: `c${i}`, name: "read", arguments: JSON.stringify({ path: `f${i}.ts` }) },
        { type: "function_call_output", call_id: `c${i}`, output: `code ${i}\n`.repeat(100) },
      );
    }
    return responsesAdapter.parse({ input }).items;
  };

  // Mid-turn (turnBoundary=false) with 4 rounds at 78% pressure (<85% emergency): defer to avoid breaking thinking rhythm.
  const midTurn = buildTurn(4);
  const deferred = schedule(cfg, 47_000, 60_000, Infinity, false, midTurn, { turnBoundary: false });
  assert.equal(deferred.policy, undefined);
  assert.equal(deferred.diagnostics.reason, "mid-turn-wait");

  // Once the model finishes and the next user message arrives (turnBoundary=true): allow compaction immediately.
  const boundary = schedule(cfg, 47_000, 60_000, Infinity, false, midTurn, { turnBoundary: true });
  assert.ok(boundary.policy);

  // Emergency (>=85%) or long autonomous loop (>=10 rounds in one turn) still compacts for capacity safety.
  assert.ok(schedule(cfg, 52_000, 60_000, Infinity, false, midTurn, { turnBoundary: false }).policy);
  assert.ok(schedule(cfg, 47_000, 60_000, Infinity, false, buildTurn(10), { turnBoundary: false }).policy);
});

test("symbol-aware taskState protects files defining symbols named in the pending question even without explicit filenames", () => {
  const input: Record<string, unknown>[] = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Read modules" }] },
    { type: "function_call", call_id: "c0", name: "read", arguments: JSON.stringify({ path: "src/billing.ts" }) },
    { type: "function_call_output", call_id: "c0", output: "export function computeOrderTotal(x: number) {\n  return x * 2;\n}\n" },
    { type: "function_call", call_id: "c1", name: "read", arguments: JSON.stringify({ path: "src/other.ts" }) },
    { type: "function_call_output", call_id: "c1", output: "export function unrelatedHelper() { return 1; }\n" },
  ];
  const items = responsesAdapter.parse({ input }).items;
  // User mentions only the function name `computeOrderTotal`, without naming src/billing.ts.
  const state = taskState(items, "请分析 computeOrderTotal 在负数时的边界行为");
  assert.equal(state.activeRead(items[2]!), true, "file defining requested symbol must be protected");
  assert.equal(state.activeRead(items[4]!), false, "unrelated file remains eligible for slimming");
});
