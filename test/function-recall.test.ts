import assert from "node:assert/strict";
import { test } from "node:test";
import { autoRecall, QUESTION_BUDGET, taskEvidence } from "../src/core/auto-recall.js";
import { responsesAdapter } from "../src/protocols/responses.js";

const code = [
  "function createPolicy(max) {",
  "  const allowed = n => n < max;",
  ...Array<string>(55).fill("  // operational notes"),
  "  function advance(n) {",
  "    return n + 1;",
  "  }",
  "  function dispatch(n) {",
  "    return allowed(n) ? advance(n) : -1;",
  "  }",
  "  return {dispatch};",
  "}",
  "const retryRequest = createPolicy(3).dispatch;",
  "function unrelated() { return 'NOT_EVIDENCE'; }",
].join("\n");
const tools = [{wireIndex: 12, text: code, command:"src/net.ts"}];

test("a matching member beats an earlier factory instance with equally many matching terms", () => {
  const input = code.replace("const retryRequest", "const retryCache = createPolicy(8);\nconst retryRequest");
  const lookup = taskEvidence("缓存请求重试是哪个函数实现的？");
  const note = lookup?.([{...tools[0]!, text:input}], "", 4000);
  assert.match(note!.text, /const retryRequest = createPolicy\(3\).dispatch/);
  assert.doesNotMatch(note!.text, /retryCache/);
});

test("natural function questions recover aliases, closure setup, helpers and exact comparison operators", () => {
  const lookup = taskEvidence("哪个函数实现了请求重试，超过次数会返回什么？");
  const note = lookup?.(tools, "const retryRequest = createPolicy(3).dispatch;", 4000);
  assert.ok(note && note.tokens <= QUESTION_BUDGET);
  assert.match(note.text, /return allowed\(n\) \? advance\(n\) : -1;/);
  assert.match(note.text, /const allowed = n => n < max;/);
  assert.match(note.text, /return n \+ 1;/);
  assert.doesNotMatch(note.text, /NOT_EVIDENCE/);
  assert.equal(lookup?.(tools, "", 4000, 8), undefined);
  assert.equal(lookup?.(tools, "", 16), undefined);
  assert.equal(taskEvidence("哪个函数处理了这个问题？"), undefined);
  assert.equal(taskEvidence("请只输出 `retryRequest` 函数的赋值原行")?.(tools, "", 4000)?.text.includes("return n + 1"), false);
});

test("function follow-ups use only the previous unambiguous user anchor and respect paths", () => {
  const question = "这个函数输入 3 时返回什么？";
  assert.equal(taskEvidence(question), undefined);
  assert.equal(taskEvidence(question, "查看 `retryRequest` 和 `otherPolicy`"), undefined);
  assert.match(taskEvidence(question, "分析 `retryRequest`")!(tools, "", 4000)!.text, /allowed\(n\)/);
  assert.equal(taskEvidence("分析 other/net.ts 中 retryRequest 的实现")!(tools, "", 4000), undefined);
  const fn = "def cache_expiry(ttl):\n    return ttl <= 0\n\ndef unrelated():\n    return 5";
  const note = taskEvidence("缓存过期由哪个函数判断？")!([{wireIndex:3,text:fn}], "", 4000);
  assert.match(note!.text, /return ttl <= 0/);
  assert.doesNotMatch(note!.text, /unrelated/);
});

test("function retrieval never changes earlier line recall or reads outside the verified tool span", () => {
  const input = [
    {role:"user", content:"review"},
    {type:"function_call",call_id:"t",name:"read",arguments:'{"path":"src/net.ts"}'},
    {type:"function_call_output",call_id:"t",output:code},
    {role:"user",content:"逐字输出 retryRequest 的赋值原行"},
  ];
  const cuts = [{start:1,end:2,saved:4000,cardText:"omitted",refId:"ref"}];
  const first = autoRecall(responsesAdapter.parse({input}).items,cuts);
  const next = autoRecall(responsesAdapter.parse({input:[...input,
    {role:"assistant",content:"function retryRequest() { return 777; }"},
    {role:"user",content:"这个函数输入 3 时返回什么？"},
  ]}).items,cuts);
  assert.deepEqual(first[0],next[0]);
  assert.match(next[1]!.text, /allowed\(n\)/);
  assert.doesNotMatch(next[1]!.text,/777/);
});

test("member retrieval includes factory arguments and excludes unrelated field names", () => {
  const source = [
    "function step(n) { return n + 2; }",
    "function createIndex(f) {",
    "  function closest(rows) {",
    "    return f(rows.length);",
    "  }",
    "  return {closest};",
    "}",
    "const nearestIndex = createIndex(step).closest;",
    "function another(rows) {",
    "  const length = unrelatedValue;",
    "}",
  ].join("\n");
  const note = taskEvidence("nearestIndex 函数返回什么？")!([{wireIndex:5,text:source}], "", 4000);
  assert.match(note!.text, /return n \+ 2/);
  assert.match(note!.text, /return f\(rows.length\)/);
  assert.doesNotMatch(note!.text, /unrelatedValue/);
});

test("structured function results use the outer source binding, not a factory, helper or output field", () => {
  for (const question of [
    "给出请求重试的公开函数名和结果。在顶层使用 `callName` 和 `outputValue` 两个业务字段。",
    "Give the request retry function name as JSON with top-level keys `callName` and `outputValue`.",
  ]) {
    const hit = taskEvidence(question)!(tools, "", 4000)!;
    assert.match(hit.text, /候选声明名 `retryRequest`/);
    assert.match(hit.text, /保留字段名、层级和类型/);
    assert.doesNotMatch(hit.text, /候选声明名 `(?:dispatch|createPolicy)`|callName|outputValue/);
    assert.match(hit.text, /return allowed\(n\)/);
    assert.ok(hit.tokens <= QUESTION_BUDGET);
  }
  const previous = "分析 `retryRequest` 的实现，顶层使用 `callName` 和 `outputValue` 字段";
  assert.match(taskEvidence("这个函数返回什么？", previous)!(tools, "", 4000)!.text, /return allowed/);
  assert.equal(taskEvidence("只在顶层使用 `retryRequest` 字段"), undefined);
});

test("name hints respect qualification, ties, missing declarations and ordinary queries", () => {
  const question = "给出请求重试的函数名，返回 JSON";
  const alias = "const retryRequest = createPolicy(3).dispatch;";
  const alternative = {wireIndex: 13, text: "function requestRetry() { return 1; }"};
  const search = taskEvidence(question)!;
  for (const note of [
    search(tools, alias, 4000),
    search([...tools, alternative], "", 4000),
    search([{wireIndex:12, text:code + "\n" + alternative.text}], "", 4000),
    taskEvidence("给出请求重试的函数名，需包含命名空间，返回 JSON")!(tools, "", 4000),
    taskEvidence("Give the fully qualified request retry function name as JSON")!(tools, "", 4000),
  ]) {
    assert.ok(note);
    assert.doesNotMatch(note.text, /候选声明名|不加前缀/);
  }
  for (const text of ["给出请求重试的函数名", "解释 retryRequest 函数如何解析输入 JSON"]) {
    assert.doesNotMatch(taskEvidence(text)!(tools, "", 4000)!.text, /候选声明名|保留字段名/);
  }
  assert.match(taskEvidence("读取顶层 `retryRequest` 字段的实现")!(tools, "", 4000)!.text, /return allowed/);
});

test("a structured hint never replaces source when the card or notice has little room", () => {
  const search = taskEvidence("给出请求重试的函数名，返回 JSON")!;
  const original = taskEvidence("给出请求重试的函数名")!;
  const ref = "dsh_abc_1234abcd";
  const plain = original(tools, "", 4000, QUESTION_BUDGET, ref)!;
  const full = search(tools, "", 4000, QUESTION_BUDGET, ref)!;
  assert.ok(full.tokens > plain.tokens && full.text.startsWith(plain.text));
  assert.deepEqual(search(tools, "", 4000, plain.tokens, ref), plain);
  assert.deepEqual(search(tools, "", plain.tokens * 4, QUESTION_BUDGET, ref), plain);
  assert.deepEqual(search(tools, "", 4000, QUESTION_BUDGET, ref, () => 513, false), plain);
  assert.equal(search(tools, "", 4000, 2, ref), undefined);
});

test("Responses inserts structured evidence before its own question without changing earlier recall", () => {
  const input = [
    {role:"user",content:"Read"},
    {type:"function_call",call_id:"t",name:"read",arguments:"{}"},
    {type:"function_call_output",call_id:"t",output:code},
    {role:"user",content:"逐字输出 retryRequest 的赋值原行"},
  ];
  const cuts = [{start:1,end:2,saved:4000,cardText:"omitted",refId:"ref"}];
  const first = autoRecall(responsesAdapter.parse({input}).items,cuts);
  const next = autoRecall(responsesAdapter.parse({input:[...input,
    {role:"user",content:"这个函数的函数名和执行结果是什么？顶层使用 `apiName` 和 `data` 字段。"},
  ]}).items,cuts);
  assert.deepEqual(next[0], first[0]);
  assert.equal(next[1]?.before, 4);
  assert.match(next[1]!.text, /候选声明名 `retryRequest`/);
});

test("follow-ups keep the previous user's file when a newer tool read contains the same symbol", () => {
  const history = ["a", "b"].map((name, i) => ({
    text: `function retryRequest() { return ${i}; }`, command: "src/" + name + ".ts", wireIndex: i,
  }));
  const prior = "查看 src/a.ts 中的 `retryRequest`";
  const lookup = taskEvidence("这个函数返回什么？", prior)!;
  const note = lookup(history, "", 4000)!;
  assert.match(note.text, /return 0/);
  assert.doesNotMatch(note.text, /return 1/);
  assert.equal(lookup(history.slice(1), "", 4000), undefined);
  assert.equal(taskEvidence("这个函数返回什么？", "查看 src/b.ts 和 " + prior), undefined);
  assert.equal(taskEvidence("这个函数返回什么？", "看 `retryRequest`")!(history, "", 4000), undefined);
  assert.match(taskEvidence("src/b.ts 里这个函数返回什么？", prior)!(history, "", 4000)!.text, /return 1/);
});

test("a variable follow-up uses one user anchor and never inherits assistant-supplied values", () => {
  const input = [
    {role:"user", content:"查看 src/a.ts 的 `jobLimit`"},
    {type:"function_call",call_id:"t",name:"read",arguments:'{"path":"src/a.ts"}'},
    {type:"function_call_output",call_id:"t",output:"const jobLimit = 961;"},
    {role:"assistant",content:"const jobLimit = 999;"},
    {role:"user",content:"这个变量的赋值原行呢？"},
  ];
  const cuts = [{start:1,end:2,saved:4000,cardText:"omitted",refId:"ref"}];
  const notes = autoRecall(responsesAdapter.parse({input}).items,cuts);
  assert.equal(notes.length,1);
  assert.match(notes[0]!.text,/961/);
  assert.doesNotMatch(notes[0]!.text,/999/);
  assert.equal(taskEvidence("这个变量的赋值原行呢？","查看 `firstLimit` 和 `jobLimit`"), undefined);
  assert.equal(taskEvidence("这个变量的赋值原行呢？","换个话题"), undefined);
});

test("verified file scope and read sequence disambiguate same-name implementations",async()=>{
  const {functionHistory}=await import("../src/core/function-history.js");
  const make=(path:string,seq:number,value:number)=>({
    refId:"card"+seq,tools:[{wireIndex:seq,command:path,text:
      "<path>"+path+"</path>\n<type>file</type>\n<content>\n1: function retryRequest(n) {\n2:   return n * "+value+";\n3: }\n\n(End of file - total 3 lines)\n</content>"}]});
  const cards=[make("src/a.ts",20,4),make("src/b.ts",15,9),make("src/a.ts",2,3)];
  const ask=(q:string)=>functionHistory(q,cards);
  assert.match(ask("最早的 src/a.ts 中 retryRequest 输入 1 返回什么？")!.text,/return n \* 3;/);
  assert.match(ask("最新 src/a.ts 中 retryRequest 输入 1 返回什么？")!.text,/return n \* 4;/);
  assert.match(ask("src/b.ts 中 retryRequest 返回什么？")!.text,/return n \* 9;/);
  assert.equal(ask("retryRequest 输入 1 返回什么？"),null);
  assert.equal(ask("a.ts 的 retryRequest 函数是什么？"),null);
  assert.equal(ask("第2版 a.ts 的 retryRequest 函数是什么？"),null);
  assert.equal(functionHistory("最早 a.ts 的 retryRequest 函数？",cards,true),null);
  const invalid=make("src/a.ts",5,3);
  invalid.tools[0]!.text=invalid.tools[0]!.text.replace("2: ","7: ");
  assert.equal(functionHistory("a.ts 中 retryRequest 返回什么？",[invalid]),null);
});

test("an explicit scalar input is bound to the chosen definition without copying arbitrary task fragments",async()=>{
  const {functionHistory}=await import("../src/core/function-history.js");
  const cards=[{refId:"one",tools:[{wireIndex:1,command:"cat src/fee.ts",text:"function computeFee(n) { return n * 7; }"}]}];
  const ask=(task:string)=>functionHistory("最近读取的 fee.ts 中 computeFee 函数"+task,cards)!.text;
  assert.match(ask("输入 -3 时返回什么？"),/computeFee\(-3\)/);
  assert.doesNotMatch(ask("输入 1 和 2 时返回什么？"),/本轮核对调用/);
  assert.doesNotMatch(ask("输入 1.5 时返回什么？"),/本轮核对调用/);
  assert.doesNotMatch(ask("输入 SECRET 时返回什么？"),/SECRET/);
});

test("a conflicting read index or mixed chronology cannot select a unique implementation",async()=>{
  const {functionHistory}=await import("../src/core/function-history.js");
  const snapshot=(version:number,wireIndex:number)=>({refId:String(version),tools:[{
    wireIndex,command:"cat src/value.ts",text:"function getValue(n) { return n + "+version+"; }",
  }]});
  const ask="最近读取的 src/value.ts 中 getValue 函数输入 2 时返回什么？";
  assert.equal(functionHistory(ask,[snapshot(1,4),snapshot(2,4)]),null);
  const cards=[snapshot(1,4),snapshot(2,5)];
  assert.equal(functionHistory("对比最早和"+ask,cards),null);
  assert.equal(functionHistory("最新 src/value.ts 和 lib/value.ts 的 getValue 函数返回什么？",cards),null);
  assert.equal(functionHistory(ask,cards)?.refId,"2");
});
