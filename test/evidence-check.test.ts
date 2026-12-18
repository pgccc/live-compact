import { test } from "node:test";
import assert from "node:assert/strict";
import { exactLookup, taskEvidence, checkEvidenceAnswer } from "../src/core/auto-recall.js";
import { evidenceDigest } from "../src/core/evidence-check.js";

const task = "In audit.log what is the trace ID for `BatchFlushTimeout`? Return only the original ID, or UNKNOWN if missing.";
const line = "worker=BatchFlushTimeout trace_id=A2-Z";
const ref = "dsh_abc_aabbccdd";
const log = (text: string, command = "cat /private/logs/audit.log", wireIndex = 7) =>
  ({ wireIndex, text, command });

test("single verified event preserves verbatim provenance and checks IDs case-sensitively", () => {
  const search = exactLookup(task)!;
  const tools = [log("worker=BatchFlushRetry trace_id=OTHER\n" + line)];
  const exact = search(tools, ref);
  assert.deepEqual(exact, { kind: "log", field: "trace_id", key: "BatchFlushTimeout", value: "A2-Z",
    file: "audit.log", index: 7, line: 2, refId: ref });
  assert.ok(exact && exact !== "ambiguous");
  const render = taskEvidence(task)!;
  const note = render(tools, "", 5000, 512, ref, () => 50, false, exact)!;
  assert.match(note.text, /日志编号（value 字段）/);
  assert.deepEqual(note.exact, exact);
  assert.match(note.text, /"file":"audit.log","event":"BatchFlushTimeout","field":"trace_id","value":"A2-Z"/);
  assert.ok(note.text.endsWith("[tool #7 L2]\n```\n" + line + "\n```"));
  assert.doesNotMatch(note.text, /private|OTHER/);
  assert.equal(render(tools, "", 5000, 512, ref, x => x.includes("verified") ? 513 : 120, false, exact)?.exact, undefined);
  assert.equal(render(tools, "", 5000, 512, "other", () => 1, false, exact)?.exact, undefined);
  assert.equal(render(tools, "", 5000, 512, ref, () => 1, false, {...exact,value:"fake"})?.exact, undefined);
  assert.equal(render(tools, "", 5000, 512, ref, undefined, false, exact)?.exact, undefined);
  const digest = evidenceDigest(exact);
  assert.deepEqual(Object.keys(digest), ["digest"]);
  for (const input of [exact, digest]) {
    assert.equal(checkEvidenceAnswer(input, " A2-Z\n"), "match");
    assert.equal(checkEvidenceAnswer(input, "a2-z"), "mismatch");
    assert.equal(checkEvidenceAnswer(input, "UNKNOWN"), "refusal");
    assert.equal(checkEvidenceAnswer(input, ""), "unchecked");
  }
  assert.equal(checkEvidenceAnswer(undefined, "UNKNOWN"), "unchecked");
  assert.equal(checkEvidenceAnswer("ambiguous", "anything"), "unchecked");
});

test("conflicting, partial, malformed or unsupported reads never authorize a check", () => {
  const search = exactLookup(task)!;
  for (const text of [line + "\n" + line, line + " trace_id=OTHER", line + "; next",
    line.replace("trace_id", "request_id"), line.replace("A2-Z", "null"), line.replace("A2-Z", "UNKNOWN"),
    line + "\n" + "not related\n".repeat(100) + line.replace("A2-Z", "B3"),
    line + "\n" + "x".repeat(1_000_000)]) {
    assert.equal(search([log(text)], ref), "ambiguous");
  }
  for (const command of ["audit.log", "./audit.log", "echo audit.log", "cat audit.log | head", "cat audit.log second.log", "cat audit.log\necho x",
    "cat ../audit.log", "cat $(echo audit.log)", ""]) {
    assert.equal(search([log(line, command)], ref), "ambiguous");
  }
  assert.equal(search([log(line, "cat /a/audit.log"), log(line, "cat /b/audit.log", 8)], ref), "ambiguous");
  assert.equal(search([log(line, "cat other.log")], ref), undefined);
  assert.equal(search([log(line.replace("Timeout", "TimeoutRetry"))], ref), undefined);
  assert.equal(exactLookup(task.replace("trace ID", "trace ID and request ID")), undefined);
  assert.equal(exactLookup(task.split("?")[0]!), undefined);
  assert.equal(exactLookup(task + " Return as JSON."), undefined);
  assert.equal(exactLookup(task + " Also include `BatchFlushRetry`."), undefined);
});

test("Chinese IDs and source lines use the actual text, command path and source offset", () => {
  const q = "此前日志中“库存校准超时”的追踪号是什么？只输出原始追踪号，无法核实写 UNKNOWN。";
  const record = exactLookup(q)!([log("任务 库存校准失败 追踪号 BAD\n任务 库存校准超时 追踪号 Y-65")], ref);
  assert.ok(record && record !== "ambiguous");
  assert.equal(record.value, "Y-65");
  assert.equal(record.field, "追踪号");
  const prompt = "逐字给出 src/job.js 中 `jobLimit` 声明所在原行，只返回该行。";
  const source = "  const jobLimit = 7; // ``` note";
  const tool = log("const alias = jobLimit;\n" + source, "sed -n '40,60p' /private/src/job.js");
  const lookup = exactLookup(prompt)!;
  const exact = lookup([tool], ref);
  assert.ok(exact && exact !== "ambiguous");
  assert.equal(exact.value, source);
  assert.equal(exact.line, 2);
  const note = taskEvidence(prompt)!([tool], "", 6000, 512, ref, () => 1, true, exact)!;
  assert.ok(note.text.endsWith("\n````\n" + source + "\n````"));
  assert.deepEqual(note.exact, exact);
  assert.equal(lookup([log(source, "cat lib/job.js")], ref), undefined);
  assert.equal(lookup([log(source + "\njobLimit = 8;", "cat src/job.js")], ref), "ambiguous");
  assert.equal(lookup([log("const copy = jobLimit;", "cat src/job.js")], ref), undefined);
});

test("DSH numbered reads retain evidence offsets and separate file line numbers", () => {
  const command = "/project/audit.log";
  const wrapped = "<path>" + command + "</path>\n<type>file</type>\n<content>\n401: " + line +
    "\n\n(End of file - total 401 lines)\n</content>";
  const tools = [log(wrapped, command)];
  const lookup = exactLookup(task)!;
  const exact = lookup(tools, ref);
  assert.ok(exact && exact !== "ambiguous");
  assert.equal(exact.fileLine, 401);
  assert.equal(exact.line, 4);
  const note = taskEvidence(task)!(tools, "", 5000, 512, ref, () => 1, false, exact)!;
  assert.equal(note.exact, exact);
  assert.ok(note.text.includes('"line":401'));
  assert.ok(note.text.includes("[tool #7 L4]\n```\n401: " + line));
  assert.doesNotMatch(note.text, /project/);
  for (const input of [wrapped.replace("401:", "402:"), wrapped.replace("total 401", "total 402"),
      wrapped.replace("/project/", "/other/"), wrapped.slice(0, -1)]) {
    assert.equal(lookup([log(input, command)], ref), "ambiguous");
  }
  assert.equal(lookup([log(wrapped, "cat " + command)], ref), "ambiguous");
  const canonical = wrapped.replace("/project/", "/private/var/project/");
  const alias = lookup([log(canonical, "/var/project/audit.log")], ref);
  assert.deepEqual(alias, process.platform === "darwin" ? exact : "ambiguous");
  assert.equal(lookup([log(canonical, "/var/other/audit.log")], ref), "ambiguous");
  assert.equal(lookup([log(wrapped.replace("/project/", "/private/project/"), command)], ref), "ambiguous");
});

test("verify a scalar setting only from a unique, flat configuration read", () => {
  for (const [file, text, value] of [
    ["settings.json", '{\n  "maxWorkers": 12,\n  "other": false\n}', "12"],
    ["settings.toml", "other = 12\nmaxWorkers = false", "false"],
  ] as const) {
    const q = file + " 中配置项 `maxWorkers` 的值是多少？只输出原始值。";
    const lookup = exactLookup(q)!;
    const tools = [log(text, "cat " + file)];
    const result = lookup(tools, ref);
    assert.ok(result && result !== "ambiguous");
    assert.equal(result.value, value);
    const note = taskEvidence(q)!(tools, "", 6000, 512, ref, () => 40, false, result);
    assert.equal(note?.exact?.value, value);
    assert.equal(lookup(tools.concat(tools), ref), "ambiguous");
    assert.equal(lookup([log(text, "sed -n '1,2p' " + file)], ref), "ambiguous");
  }
  const q = "In settings.json what is `maxWorkers`? Return only the value.";
  for (const text of ['{"scope":{"maxWorkers":1}}', '{"maxWorkers":2,"maxWorkers":3}', '{"maxWorkers":"secret"}']) {
    assert.equal(exactLookup(q)!([log(text, "cat settings.json")], ref), "ambiguous");
  }
});

test("format constraints preserve exact-line verification and guidance yields to the original under pressure", () => {
  const q = "逐字给出 `pendingRows` 赋值定义所在的完整一行，保留注释和标点，不要解释。找不到写 UNKNOWN。";
  const row = "    pendingRows = 3, // keep";
  const tools = [log(row, "cat queue.js")];
  const exact = exactLookup(q)!(tools, ref);
  assert.ok(exact && exact !== "ambiguous");
  const render = taskEvidence(q)!;
  const full = render(tools, "", 6000, 512, ref, () => 100, false, exact);
  assert.equal(full?.exact, exact);
  assert.ok(full.text.includes("代码块中的完整原行"));
  assert.ok(full.text.includes("\n" + row + "\n"));
  const tight = render(tools, "", 6000, 512, ref,
    text => text.includes("本轮问题") ? 513 : 100, false, exact);
  assert.equal(tight?.exact, exact);
  assert.ok(tight.text.includes("\n" + row + "\n"));
  assert.doesNotMatch(tight.text, /本轮问题/);
  assert.equal(exactLookup(q.replace("保留注释和标点", "并输出其他变量")), undefined);
});
