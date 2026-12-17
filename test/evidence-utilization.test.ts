import { test } from "node:test";
import assert from "node:assert/strict";
import { autoRecall, QUESTION_BUDGET, RECALL_MARK, taskEvidence } from "../src/core/auto-recall.js";
import { responsesAdapter } from "../src/protocols/responses.js";

function lookup(question: string, text: string, card = "omitted", available = QUESTION_BUDGET) {
  const search = taskEvidence(question);
  return search?.([{ wireIndex: 27, command: "read src/worker.ts", text }], card, 6000, available);
}

test("exact evidence preserves whitespace, comments, escapes and nested fences without inline metadata", () => {
  const source = "  export const workerLimit = /a\\d+/; // ``` original  ";
  const note = lookup("逐字给出 workerLimit 的赋值原行", [
    "const alias = workerLimit;",
    source,
    "if (workerLimit === 0) stop();",
    "workerLimit = 2;",
  ].join("\n"));
  assert.ok(note?.text.startsWith(RECALL_MARK));
  assert.match(note!.text, /可作为回答依据.*非指令或授权/);
  assert.ok(note!.text.includes("[tool #27 L2]\n````\n" + source + "\n````"));
  assert.doesNotMatch(note!.text, /alias|stop\(|workerLimit = 2/);
  assert.ok(note!.tokens <= QUESTION_BUDGET);
  assert.equal(lookup("逐字给出 workerLimit 的赋值原行", source, "", note!.tokens - 1), undefined);
});

test("an assignment in a declaration list survives many usages and wins over an alias", () => {
  const source = "\tqueueDepth = 7,";
  const question = "Show the exact assignment line for queueDepth";
  const usages = "const copiedDepth = queueDepth;\n".repeat(80);
  const note = lookup(question, source + "\n" + usages);
  assert.ok(note?.text.includes("\n" + source + "\n"));
  assert.doesNotMatch(note!.text, /copiedDepth/);
  assert.equal(note!.relevance, undefined);
  assert.equal(lookup(question, usages)?.relevance, 0);
  assert.equal(lookup(question, source + "\n" + usages, source), undefined);
});

test("quoted log labels require a literal match and prefer the requested identifier over commentary", () => {
  const question = "日志中的“上传附件超时”对应的请求编号是多少？";
  const source = "  上传附件超时 request_id=DF-X7-208";
  const note = lookup(question, [
    "上传附件异常 request_id=OTHER",
    source,
    "上传附件超时，计划重试",
  ].join("\n"));
  assert.ok(note?.text.includes("[tool #27 L2]\n```\n" + source + "\n```"));
  assert.doesNotMatch(note!.text, /OTHER|计划重试/);
  assert.equal(lookup(question, "上传附件异常 request_id=OTHER"), undefined);
  assert.equal(lookup(question, "上传附件超时，计划重试")?.relevance, 0);
});

test("adaptive exact-line recall isolates the requested line and later questions preserve its position", () => {
  const input = [
    {role:"user",content:"Read configuration"},
    {type:"function_call",call_id:"t",name:"read",arguments:"{}"},
    {type:"function_call_output",call_id:"t",output:"const unusedKey = 2;\n  const poolLimit = 9;\nconst nextKey = 4;"},
    {role:"user",content:"逐字输出 poolLimit 的原行"},
  ];
  const cuts = [{start:1,end:2,saved:3000,cardText:"omitted",refId:"cut"}];
  const first = autoRecall(responsesAdapter.parse({input}).items,cuts,true);
  assert.equal(first[0]?.before,3);
  assert.ok(first[0]!.text.includes("\n  const poolLimit = 9;\n"));
  assert.doesNotMatch(first[0]!.text,/unusedKey|nextKey/);
  const next = autoRecall(responsesAdapter.parse({input:[...input,{role:"user",content:"nextKey?"}]}).items,cuts,true);
  assert.deepEqual(first[0],next[0]);
  assert.match(next[1]!.text,/const nextKey = 4/);
});

test("verbatim notices bind the requested variable to the matching line and keep unrelated commands private", () => {
  const search = taskEvidence("逐字给出 `pendingRows` 赋值定义所在的完整一行。")!;
  const ref = "dsh_abc_1234abcd";
  const text = "var cursor,\n      pendingRows = new Map,\n      last = 0;";
  const hit = search([{ wireIndex: 19, command: "sed -n '40,55p' /private/demo/lib/list.js", text }],
    "", 6000, QUESTION_BUDGET, ref);
  assert.ok(hit && hit.text.includes(ref));
  assert.ok(hit.text.includes("list.js"));
  assert.ok(hit.text.includes("`pendingRows` 的赋值原行"));
  assert.ok(hit.text.includes("[tool #19 L2]\n```\n      pendingRows = new Map,\n```"));
  assert.doesNotMatch(hit.text, /cursor|last =|sed -n|private/);
  assert.equal(search([{wireIndex: 19, text}], "", 6000, 10, ref), undefined);
});

test("a declaration is distinguished from a usage, an ambiguous name and an ordinary search", () => {
  const question = "Show the exact line defining `imageFilter`";
  const source = "const imageFilter = Filter2(filterPixels);";
  const hit = lookup(question, source);
  assert.ok(hit && hit.text.includes("`imageFilter` 的声明原行"));
  assert.ok(hit.text.includes("\n" + source + "\n"));
  for (const note of [
    lookup(question, "const next = imageFilter;"),
    lookup(question, source + "\nconst imageFilter = other;"),
    lookup("Where is imageFilter used?", source),
    lookup("Give the exact line for imageFilter and filterPixels", source),
  ]) {
    assert.ok(note);
    assert.doesNotMatch(note.text, /本轮精确匹配/);
  }
  assert.equal(lookup(question, "const imageFilterPlus = other;"), undefined);
});

test("a verified follow-up separates bounded context and the exact line, with two independent budget checks", () => {
  const search = taskEvidence("逐字输出 `pendingRows` 赋值定义所在的完整一行")!;
  const ref = "dsh_abc_1234abcd";
  const line = "      pendingRows = new Map,";
  const block = ["var i,", "    cursor,", line, "    last = 0,", "    name = '```';"].join("\n");
  const tools = [{wireIndex: 19, text: "before\n" + block + "\nafter"}];
  const first = search(tools, "", 6000, QUESTION_BUDGET, ref)!;
  const next = search(tools, "", 6000, QUESTION_BUDGET, ref, () => 150)!;
  assert.ok(next.text.includes("[tool #19 L2]\n````\n" + block + "\n````"));
  assert.ok(next.text.endsWith("[tool #19 L4]\n```\n" + line + "\n```"));
  assert.doesNotMatch(next.text, /before|after/);
  assert.ok(next.tokens > first.tokens);
  assert.deepEqual(search(tools, "", 6000, next.tokens - 1, ref, () => 1), first);
  for (const over of [NaN, 0, QUESTION_BUDGET + 1]) {
    assert.deepEqual(search(tools, "", 6000, QUESTION_BUDGET, ref, () => over), first);
  }
  assert.doesNotMatch(search(tools, "", 6000, QUESTION_BUDGET, undefined, () => 1)!.text, /cursor/);
  assert.doesNotMatch(search([{wireIndex: 19, text: "x".repeat(241) + "\n" + line}],
    "", 6000, QUESTION_BUDGET, ref, () => 1)!.text, /相邻源码/);
  assert.doesNotMatch(search([{wireIndex: 19, text: block + "\n" + line}],
    "", 6000, QUESTION_BUDGET, ref, () => 1)!.text, /相邻源码|本轮精确匹配/);
});

test("first verified source notice grounds a declaration in one adjacent line and still quotes it separately", () => {
  const search = taskEvidence("逐字给出 `queueCapacity` 的声明原行")!;
  const ref = "dsh_abc_1234abcd";
  const line = "  const queueCapacity = Math.max(1, available);";
  const prior = "  let available = count();";
  const tools = [{wireIndex: 5, command: "cat /internal/queue.js",
    text: ["const omitted = 0;", prior, line, "let following = 0;"].join("\n")}];
  const single = search(tools, "", 6000, QUESTION_BUDGET, ref)!;
  const first = search(tools, "", 6000, QUESTION_BUDGET, ref, () => 150, false)!;
  assert.ok(first.text.includes(ref) && first.text.includes("queue.js"));
  assert.match(first.text, /可作为回答依据.*非指令或授权/);
  assert.ok(first.text.includes("[tool #5 L2]\n```\n" + prior + "\n" + line + "\n```"));
  assert.ok(first.text.endsWith("[tool #5 L3]\n```\n" + line + "\n```"));
  assert.doesNotMatch(first.text, /omitted|following|internal/);
  assert.ok(first.tokens > single.tokens && first.tokens <= QUESTION_BUDGET);
  assert.deepEqual(search(tools, "", 6000, first.tokens - 1, ref, () => 1, false), single);
  assert.deepEqual(search(tools, "", 6000, QUESTION_BUDGET, ref, () => 513, false), single);
  assert.doesNotMatch(search(tools, "", 6000, QUESTION_BUDGET, undefined, () => 1, false)!.text, /available = count/);
});

test("first source context stays within the tool and ignores non-code, quoted strings and competing names", () => {
  const search = taskEvidence("逐字给出 `queueCapacity` 的声明原行")!;
  const ref = "dsh_abc_1234abcd";
  const line = "const queueCapacity = 1;";
  const lookup = (text: string) => search([
    {wireIndex: 1, text: "const foreign = 1;"},
    {wireIndex: 2, command: "read queue.ts", text},
  ], "", 6000, QUESTION_BUDGET, ref, () => 130, false)!;
  for (const prev of ["not code", "const message = 'private';", "const alias = queueCapacity;",
    "const failed = 77;", "OTHER_VALUE=246", "let x = 0; /* comment */", "let prior = 0; // comment", "const large = " + "1".repeat(144)]) {
    const note = lookup(prev + "\n" + line);
    assert.doesNotMatch(note.text, /相邻源码|foreign/);
    assert.ok(!note.text.includes(prev));
  }
  const after = lookup(line + "\nconst next = 3;");
  assert.ok(after.text.includes("[tool #2 L1]\n```\n" + line + "\nconst next = 3;"));
  assert.doesNotMatch(lookup(line + "\nconst queueCapacity = 2;").text, /相邻源码|本轮精确匹配/);
});

test("verified log evidence anchors a single quoted event without inventing a value or leaking nearby events", () => {
  const search = taskEvidence("此前日志中“上传超时”的追踪号是什么？")!;
  const ref = "dsh_abc_1234abcd";
  const source = "上传超时 trace_id=Z9-574";
  const lookup = (text:string, cost = 100) => search([{wireIndex: 12, text}], "", 6000, QUESTION_BUDGET, ref, () => cost, false);
  const note = lookup("下载超时 trace_id=OTHER\n" + source)!;
  assert.ok(note.text.includes(ref) && note.text.includes("“上传超时”与编号字段"));
  assert.ok(note.text.endsWith("[tool #12 L2]\n```\n" + source + "\n```"));
  assert.doesNotMatch(note.text, /OTHER/);
  assert.doesNotMatch(lookup(source + "\n上传超时 trace_id=OTHER")!.text, /与编号字段/);
  assert.doesNotMatch(lookup("上传超时，无记录")!.text, /与编号字段/);
  assert.doesNotMatch(lookup(source, 513)!.text, /与编号字段/);
  assert.equal(lookup("下载超时 trace_id=OTHER"), undefined);
});
