import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { alignDshMessages, DshCompact, dshItems } from "../src/adapters/dsh.js";

const route = { provider: "deepseek-official", model: "deepseek-flash" };
type Message = Parameters<typeof dshItems>[0][number];

function fixture() {
  const messages: Message[] = [
    { id: "u", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Find errors" }] },
  ];
  for (let i = 0; i < 6; i++) {
    messages.push({
      role: "assistant", id: "a" + i, source: { kind: "model" },
      content: [
        { type: "reasoning", text: "PRIVATE_REASONING" },
        { type: "tool-call", name: "read", id: "t" + i, arguments: '{"file_path":"test.log"}' },
      ],
    }, {
      role: "tool", id: "r" + i, source: { kind: "tool" }, toolCallId: "t" + i,
      content: [{ type: "text", text: "ordinary log\n".repeat(100) + "middle [a.b]\n" + "end\n".repeat(100) }],
    });
  }
  const nodes = messages.map((m, i) => {
    const tokens = m.role === "tool" ? 9200 : 100;
    return { seq: 3 * i + 1, tokens, heuristicTokens: tokens - 1 };
  });
  return { messages, nodes };
}

function setup(t: import("node:test").TestContext, options = {}) {
  const shadowDir = mkdtempSync(join(tmpdir(), "dsh-compact-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  const engine = new DshCompact({ shadowDir, ...options });
  const { messages, nodes } = fixture();
  const prepare = () => engine.prepareBatch("s1", route, messages, nodes, 60000, () => 300, {contextWindow: 65000})[0];
  return { shadowDir, engine, messages, nodes, prepare };
}

test("DSH selects complete tool pairs by surface seq, preserves recent rounds and scopes recall", t => {
  const { prepare, engine } = setup(t);
  const cut = prepare()!;
  assert.deepEqual(cut.shadowedSeqs, [4, 7]);
  assert.equal(cut.shadowedTokenCount, 9298);
  assert.equal(cut.saved, 9000);
  assert.ok(cut.text.includes(cut.refId));
  assert.ok(!cut.text.includes("middle [a.b]"));
  const query = { ref_id: cut.refId, pattern: "[a.b]" };
  assert.match(engine.recall("s1", query)!, /middle \[a\.b\]/);
  assert.doesNotMatch(engine.recall("s2", query)!, /middle/);
  assert.doesNotMatch(engine.recall("s1", { ...query, pattern: "PRIVATE" })!, /PRIVATE_REASONING/);
  assert.match(engine.recall("s1", { ref_id: "../bad" })!, /Invalid/);
});

test("DSH prevents cutting across native checkpoints, attachments or broken pairing", t => {
  const { messages, nodes, prepare } = setup(t);
  const tool = messages[2]!;
  messages[2] = { ...tool, content: [...tool.content, { type: "image" }] };
  assert.equal(prepare(), undefined);
  messages[2] = { ...tool, toolCallId: "unknown" };
  assert.throws(prepare, /Unpaired/);
  messages[2] = tool;
  messages.splice(3, 0, { role: "user", id: "ck", source: { kind: "compact-checkpoint" }, content: [] });
  assert.throws(prepare, /surface changed/);
  nodes.splice(3, 0, { seq: 50, tokens: 15, heuristicTokens: 15 });
  assert.equal(prepare(), undefined);
});

test("DSH preserves cleared prompt slots without shifting tool pairs or cutting across a slot", t => {
  const { engine, messages, nodes } = setup(t);
  const empty = (seq: number) => ({ seq, tokens: 0, heuristicTokens: 0 });
  nodes.splice(1, 0, empty(76), empty(81));
  const plan = () => {
    const aligned = alignDshMessages(messages, nodes, {
      nodes: nodes.map(n => n.seq), systemNodes: [76, 81].map(seq => ({ seq, isEmpty: true })),
    });
    return engine.prepareBatch("s1", route, aligned, nodes, 60000, () => 300, {contextWindow: 65000})[0];
  };
  const cut = plan()!;
  assert.deepEqual(cut.shadowedSeqs, [4, 7]);
  assert.equal(cut.shadowedTokenCount, 9298);
  // Move the second placeholder between the call and its result.
  nodes.splice(3, 0, ...nodes.splice(2, 1));
  assert.equal(plan(), undefined);
});

test("DSH rejects unknown gaps, nonzero placeholders and reordered surface nodes", () => {
  const { messages, nodes } = fixture();
  const seqs = nodes.map(n => n.seq);
  const check = (isEmpty: boolean) => alignDshMessages(messages, nodes, {
    nodes: seqs, systemNodes: [{ seq: 76, isEmpty }],
  });
  assert.equal(check(false), messages);
  seqs.reverse();
  assert.throws(() => check(false), /surface changed/);
  seqs.reverse();
  seqs.push(76);
  nodes.push({ seq: 76, tokens: 0, heuristicTokens: 0 });
  assert.throws(() => check(false), /surface changed/);
  nodes.at(-1)!.heuristicTokens = 1;
  assert.throws(() => check(true), /surface changed/);
});

test("DSH rejects an unverifiable backup before returning a replacement", t => {
  const { shadowDir, prepare } = setup(t);
  writeFileSync(join(shadowDir, "shadow"), "blocked");
  assert.throws(prepare, /backup verification failed/);
});

test("DSH learns cache usage per model and defers cuts during the observation window", t => {
  const { prepare, engine } = setup(t, { cacheReadRatio: 0.6 });
  const usage = { inputTokens: 3000, cacheReadTokens: 7000, outputTokens: 20 };
  for (let i = 0; i < 10; i++) engine.observe("s1", { ...route, model: "other" }, usage, false);
  assert.equal(prepare(), undefined);
  for (let i = 0; i < 8; i++) engine.observe("s1", route, usage, false);
  assert.ok(prepare());
  const stats = engine.store.readStats();
  assert.equal(stats.totalInputTokens, 180000);
  assert.equal(stats.totalCacheReadTokens, 126000);
});
