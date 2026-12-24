import { test } from "node:test";
import assert from "node:assert/strict";
import { autoRecall, taskEvidence } from "../src/core/auto-recall.js";
import { responsesAdapter } from "../src/protocols/responses.js";

const query = "In `audit.log`, what is the `trace_id` for `BatchFlushTimeout`? If missing write 'UNKNOWN'.";
const line = "worker=BatchFlushTimeout trace_id=A2";
const host = (q: string, texts: string[], card = "", budget = 512) =>
  taskEvidence(q)?.(texts.map((text, wireIndex) => ({wireIndex, text, command: "cat audit.log"})),
    card, 6000, budget, "dsh_abc_abcd1234", () => 125);

test("quoted event names match whole identifiers and the requested ID on one line", () => {
  const distractors = [
    "worker=BatchFlushTimeoutRetry trace_id=BAD", "worker=OtherBatchFlushTimeout trace_id=BAD",
    "worker=BatchFlushTimeout.extra trace_id=BAD", "worker=BatchFlushTimeout request_id=BAD",
  ];
  const note = host(query, [[...distractors, line].join("\n")])!;
  assert.match(note.text, /“BatchFlushTimeout”与编号字段/);
  assert.ok(note.text.endsWith("[tool #0 L5]\n```\n" + line + "\n```"));
  assert.doesNotMatch(note.text, /BAD/);
  assert.equal(host(query, distractors.slice(0, 3)), undefined);
  assert.equal(host(query, [distractors[3]!])?.relevance, 0);
  assert.equal(host(query, [line], "", 50), undefined);
  assert.equal(taskEvidence(query)?.([{wireIndex: 8, command:"cat other.log", text: line}], "", 5000), undefined);
});

test("long and mixed labels anchor once even with overlapping Chinese phrases", () => {
  for (const name of ["库存校准超时", "订单V2超时", "Cache-2.0超时", "Batch Flush Timeout"]) {
    const text = name + " 追踪号 ABC";
    const note = host("日志「" + name + "」对应的追踪号？", ["库存校准失败 追踪号 BAD\n" + text])!;
    assert.ok(note.text.includes("“" + name + "”与编号字段"));
    assert.equal(note.text.split("[tool #").length, 2);
    assert.doesNotMatch(note.text, /BAD/);
  }
});

test("identical bytes at different source locations are competing evidence", () => {
  for (const texts of [[line, line], [line + "\n" + line]]) {
    const note = host(query, texts)!;
    assert.doesNotMatch(note.text, /与编号字段/);
    assert.equal(note.text.split("[tool #").length, 3);
  }
  const second = line.replace("A2", "B3");
  assert.doesNotMatch(host(query, [line, second], second)!.text, /与编号字段|B3/);
  const multiple = host("日志中“库存校准超时”和“库存校准失败”的追踪号？",
    ["库存校准失败 追踪号 OLD\n库存校准超时 追踪号 NEW"])!;
  assert.match(multiple.text, /NEW[\s\S]*OLD/);
  assert.doesNotMatch(multiple.text, /与编号字段/);
});

test("Responses recalls the same log evidence without DSH verification claims", () => {
  const input = [
    {role:"user",content:"Read logs"},
    {type:"function_call",call_id:"a",name:"read",arguments:"{}"},
    {type:"function_call_output",call_id:"a",output:line + "\nworker=BatchFlushRetry trace_id=BAD"},
    {role:"user",content:'From the logs what is the trace ID for "BatchFlushTimeout"?'},
  ];
  const [note] = autoRecall(responsesAdapter.parse({input}).items,
    [{ start: 1, end: 2, saved: 5000, cardText: "", refId: "abc" }], true);
  assert.ok(note && note.text.includes(line));
  assert.doesNotMatch(note.text, /与编号字段|BAD|自动回查并核验/);
});

test("shared prefixes and repeated commentary cannot evict an exact event", () => {
  const text = "库存校准超时 追踪号 YES\n" + "库存校准取消 追踪号 NO\n库存校准超时，已重试\n".repeat(80);
  const note = host("日志里“库存校准超时”的追踪号？", [text])!;
  assert.match(note.text, /与编号字段/);
  assert.match(note.text, /YES/);
  assert.doesNotMatch(note.text, /NO|重试/);
});

test("file-scoped logs identify only the command basename, never a path mentioned in the output", () => {
  const lookup = (command: string, text: string, measure = (_: string) => 100) =>
    taskEvidence(query)?.([{wireIndex: 1, command, text}], "", 6000, 512, "dsh_abc_abcd1234", measure);
  const cmd = "cat /private/customer/audit.log";
  const note = lookup(cmd, line)!;
  assert.match(note.text, /日志文件 audit\.log/);
  assert.doesNotMatch(note.text, /customer|private|cat /);
  assert.equal(lookup("cat jobs.log", line + " redirect=audit.log"), undefined);
  const fallback = lookup(cmd, line, text => text.includes("日志文件") ? 700 : 100)!;
  assert.doesNotMatch(fallback.text, /日志文件/);
  assert.match(fallback.text, /与编号字段/);
});

test("conflicting log IDs carry an ambiguity warning and never get a verified answer", () => {
  const note = host(query,[line, line.replace("A2","B3")])!;
  assert.match(note.text,/不能据此认定唯一编号/);
  assert.equal(note.exact,undefined);
});
