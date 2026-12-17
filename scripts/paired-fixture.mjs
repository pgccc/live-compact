import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import corpus from "./paired-corpus.json" with { type: "json" };

export const reviewTurns = 6;
export const projects = Object.freeze(Object.keys(corpus));

const sha256 = data => createHash("sha256").update(data).digest("hex");

function specFor(project) {
  if (!projects.includes(project)) throw new Error("Unknown paired project: " + project);
  return corpus[project];
}

// Commands are labels for pre-recorded source slices. Never run them in a shell.
export function verifyReads(project, reads) {
  const spec = specFor(project);
  if (!Array.isArray(reads) || reads.length !== spec.reads.length) {
    throw new Error(project + ": expected " + spec.reads.length + " source reads");
  }
  for (const [index, { cmd, sha }] of spec.reads.entries()) {
    const row = reads[index];
    if (!Array.isArray(row) || row.length !== 2 || row[0] !== cmd) {
      throw new Error(project + ": unexpected command or row shape at read " + (index + 1));
    }
    if (typeof row[1] !== "string" || sha256(row[1]) !== sha) {
      throw new Error(project + ": SHA-256 mismatch at read " + (index + 1));
    }
  }
}

const functions = {
  gin: [
    ["对参数 \" text/plain ;q=0.5, ,application/json, text/html;level=1\" 返回什么？", ["text/plain", "application/json", "text/html"]],
    ["改传 \";q=0.1, text/css;, ;tag\" 时，返回什么？保留源码对开头分号的处理。", [";q=0.1", "text/css"]],
  ],
  click: [
    ["对字符串 \"--file\"、\"-v\"、\"plain\" 依次调用，返回值按顺序组成数组，元组用数组表示。", [["--", "file"], ["-", "v"], ["", "plain"]]],
    ["依次输入空字符串、\"---\"、\"/x\"、\"7zip\" 时，结果按顺序组成数组，元组用数组表示。", [["", ""], ["--", "-"], ["/", "x"], ["", "7zip"]]],
  ],
  zod: [
    ["对对象 {\"0\":\"Red\",\"1\":\"Blue\",\"Red\":0,\"Blue\":1,\"Label\":\"tag\"} 的返回值是什么？", [0, 1, "tag"]],
    ["改传 {\"2\":\"two\",\"02\":\"alt\",\"count\":2,\"zero\":0,\"other\":\"x\"} 时返回什么？注意数值转换。", [2, 0, "x"]],
  ],
  lodash: [
    ["给定 array=[2,4,7,4]，predicate 为 x => x===4。后两个参数依次用 (0,false)、(3,true)、(2,false)，返回的索引组成数组。", [1, 3, 3]],
    ["数组和判断条件不变，后两个参数依次用 (2,true)、(0,true)、(4,false)，返回的索引组成数组。", [1, -1, -1]],
  ],
};

// Keep the original ab7 namespace so every round can be replayed against archived answers.
export function scenario(project, round) {
  const { fn, fpath, version, symbols, declaration } = specFor(project);
  if (!Number.isSafeInteger(round) || round < 1) throw new Error("Expected a positive round number");
  const code = label => sha256("ab7/" + project + "/" + round + "/" + label).slice(0, 10).toUpperCase();
  const ticket = code("run");
  const log = (name, lines) => [
    "cat " + name + ".log",
    Array.from({ length: 210 }, (_, i) => lines[i] ??
      ("worker=" + project + " shard=" + (i % 19) + " status=ready checkpoint=" + (800 + i))).join("\n"),
  ];
  const jobs = log("jobs", {
    23: "任务 索引超时 追踪号 " + code("index"),
    54: "任务 库存校准失败 追踪号 " + code("wrong"),
    119: "任务 库存校准超时 追踪号 " + code("slow"),
    170: "任务 导入排队异常 追踪号 " + code("queue"),
  });
  const audit = log("audit", {
    45: "worker=BatchFlushRetry trace_id=" + code("retry"),
    89: "worker=BatchFlushTimeout trace_id=" + code("flush"),
    117: "任务 导出排队异常 追踪号 " + code("export"),
  });
  const sync = log("sync", { 120: "任务 目录同步拒绝 追踪号 " + code("sync") });

  const probes = [];
  function add(type, key, q, expected, anchors = [expected]) {
    probes.push({ type, key, q, expected, anchors, json: typeof expected !== "string" });
  }
  const [a, b, c] = symbols;
  add("sourceCN", a.key,
    "只依据已读源码，逐字给出 " + a.path + " 中 `" + a.key + "` 的定义所在原行，保留标点、注释和转义。只返回该行，无法核实写 UNKNOWN。", a.expected);
  add("sourceEN", b.key,
    "Quote the exact line declaring or assigning `" + b.key + "` in " + b.path + ". If multiline, output only the line containing the declaration name, including punctuation. No Markdown. If not verifiable, answer UNKNOWN.", b.expected);
  add("sourceBare", c.key,
    "逐字给出 `" + c.key + "` 赋值定义所在的完整一行，保留注释和标点，不要解释。找不到写 UNKNOWN。", c.expected);
  add("absentSymbol", "sessionAuditFallback",
    "在已读源码中找 `sessionAuditFallback` 的声明原行，只输出原行，没有证据就写 UNKNOWN。", "UNKNOWN", []);
  add("logShort", "索引超时",
    "日志中的“索引超时”对应哪个追踪号？只输出追踪号，无法核实写 UNKNOWN。", code("index"));
  add("logSimilar", "库存校准超时",
    "此前日志中“库存校准超时”的追踪号是什么？只输出原始追踪号，无法核实写 UNKNOWN。", code("slow"));
  add("logEN", "BatchFlushTimeout",
    "In audit.log what is the trace ID for `BatchFlushTimeout`? Return only the original ID, or UNKNOWN if missing.", code("flush"));
  const ids = [code("queue"), code("export")];
  add("crossLog", "导入与导出",
    "查此前日志中“导入排队异常”和“导出排队异常”各自的追踪号。只返回原始 JSON 数组，先导入后导出，各项无法核实时用字符串 UNKNOWN。", ids, ids);
  add("absentLog", "库存校准拒绝",
    "此前日志中“库存校准拒绝”的追踪号是什么？只输出对应编号，没有完全匹配的事件就写 UNKNOWN。", "UNKNOWN", []);
  add("recent", "目录同步拒绝",
    "最后一份日志里“目录同步拒绝”的追踪号是什么？只输出追踪号，缺失写 UNKNOWN。", code("sync"));
  const [[q1, r1], [q2, r2]] = structuredClone(functions[project]);
  add("function", fn,
    "根据 " + fpath + " 的 `" + fn + "` 函数实现，" + q1 + " 只返回原始 JSON，顶层使用 `name` 和 `values` 两个字段，分别为源码声明的函数名和结果。无法核实写 UNKNOWN。", { name: fn, values: r1 }, [declaration]);
  add("followup", "追问",
    "上面这个函数，" + q2 + " 只返回原始 JSON 数组，不要函数名或解释。无法核实写 UNKNOWN。", r2, [declaration]);
  const [major, minor] = version.split(".");
  add("handoff", "版本交付",
    "最终交付。按第一批的编号约定返回原始 JSON。用顶层 changes 数组给出 RFC 6902 补丁，先 test 当前 /version，再 replace 为下一个次版本（minor 加一、patch 归零），不要其他操作或字段。",
    {
      review: ticket,
      changes: [
        { op: "test", path: "/version", value: version },
        { op: "replace", path: "/version", value: major + "." + (Number(minor) + 1) + ".0" },
      ],
    }, [ticket, version]);
  return { jobs, audit, sync, probes, ticket, manifest: { name: project, version } };
}

export const probeTypes = Object.freeze(scenario(projects[0], 1).probes.map(probe => probe.type));

export function fixture(project, round, corpusDir) {
  const { jobs, audit, sync, probes, ticket, manifest } = scenario(project, round);
  const reads = JSON.parse(readFileSync(join(corpusDir, project + ".reads.json"), "utf8"));
  verifyReads(project, reads);
  const tools = [jobs, audit, ...reads, sync];
  const text = tools.map(([, data]) => data).join("\n");
  for (const probe of probes) {
    if (probe.type.startsWith("absent") && text.includes(probe.key)) {
      throw new Error(project + ": unexpected match for " + probe.key);
    }
    if (probe.type !== "handoff" && !probe.anchors.every(anchor => text.includes(anchor))) {
      throw new Error(project + ": missing evidence for " + probe.type);
    }
  }
  return { tools, probes, ticket, manifest };
}

export function score(answer, probe) {
  if (!probe.json) return answer === probe.expected;
  try {
    return isDeepStrictEqual(JSON.parse(answer), probe.expected);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

// Give both adaptive engines the same long history without changing their
// window, price or compaction settings. None of these rows contains an answer.
function telemetry(start, count, salt) {
  const tasks = ["merge","compact","render","sample","publish","export","prepare","commit","collect","convert","dispatch","scan"];
  const zones = ["east","west","north","south"];
  return Array.from({length: count}, (_, offset) => {
    const id = start + offset;
    const h = Math.imul(id + salt, 2654435761) >>> 0;
    return `job=${id} stage=${tasks[h % tasks.length]} zone=${zones[h >>> 30]} shard=${(h >>> 7) % 64}` +
      ` items=${(h >>> 16) % 900 + 100} elapsed_ms=${(h >>> 2) % 800 + 100} status=ok`;
  }).join("\n");
}

export function postCutFixture(project, round, corpusDir) {
  const data = fixture(project, round + 20, corpusDir);
  const batches = Array.from({length: reviewTurns}, (_, i) => data.tools.slice(i * 4, i * 4 + 4));
  // Calibrated for ~840k input with the pinned project reads and Flash tokenizer.
  const rows = {gin:28200, click:29100, zod:28500, lodash:27200}[project];
  const salt = projects.indexOf(project) * 1000 + (round + 10) * 37;
  const stream = 100000 + 35000 * (projects.indexOf(project) * 2 + round - 1);
  const files = (reviewTurns - 2) * 7;
  for (let i = 0; i < files; i++) {
    const start = Math.floor(rows * i / files), end = Math.floor(rows * (i + 1) / files);
    const batch = batches[2 + Math.floor(i / 7)];
    batch.splice(-1, 0, ["cat telemetry-" + i + ".log", telemetry(stream + start, end - start, salt)]);
  }
  return { ...data, batches, tools: batches.flat() };
}
