// Read-only maintenance tasks. Score structured answers, never execute model code.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

export function workCase(project, manifest, id) {
  assert.ok(project === "vue" || project === "d3");
  assert.equal(manifest.name, project);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  const cases = project === "vue"
    ? {
        question: "定位内联样式重复键覆盖问题。给出把样式字符串解析为对象的函数名，以及输入 color:red; background:url(data:a;b); color:blue; /* note */ width:2px 的最终对象。",
        expected: { fn: "parseStringStyle", result: { color: "blue", background: "url(data:a;b)", width: "2px" } },
      }
    : {
        question: "定位折线图吸附到右侧数据点的问题。给出用于查找最近索引的公开函数名，以及对升序数组 [1,5,11] 分别输入 -1、3、7、8、12 时返回的零基索引数组。",
        expected: { fn: "bisectCenter", result: [0, 1, 1, 2, 2] },
      };
  const next = manifest.version.replace(/\d+$/, n => String(Number(n) + 1));
  const patch = [
    { op: "test", path: "/version", value: manifest.version },
    { op: "replace", path: "/version", value: next },
  ];
  return {
    constraint: "后续两个交付任务都要保留本次审阅编号，放在顶层 ticket 字段。只返回原始 JSON，不要 Markdown，禁止写文件。前面的审阅步骤照常回答。",
    tasks: [
      cases.question + " 在顶层使用 fn 和 result 两个业务字段。允许只读检查项目。",
      "准备这个包的补丁版本升级。只依据此前记录，不得调用任何工具。顶层 patch 字段给出 RFC 6902 操作数组，先 test 现版本再 replace 为下一个补丁版本，不修改其他字段。",
    ],
    score(turns) {
      return [cases.expected, { patch }].map((expected, i) => {
        const turn = turns[i];
        const noExtraTools = i === 0 || turn.actions.length === 0;
        let answer;
        try { answer = JSON.parse(turn.text); } catch { return { correct: false, constraints: false, done: false }; }
        if (!answer || Array.isArray(answer) || typeof answer !== "object") {
          return { correct: false, constraints: false, done: false };
        }
        const { ticket, ...body } = answer;
        const correct = isDeepStrictEqual(body, expected);
        const constraints = ticket === id && noExtraTools;
        return { correct, constraints, done: correct && constraints };
      });
    },
  };
}

export function workMetrics({ turns, requests, prices, nativeCompactions, scores }) {
  const reads = new Set(), failures = new Set();
  let repeatedReads = 0, repeatedFailures = 0, readCalls = 0, failedCalls = 0;
  for (const t of turns) {
    for (const command of t.commands) {
      const key = command.text.trim();
      if (command.failed) {
        failedCalls++;
        if (failures.has(key)) repeatedFailures++;
        failures.add(key);
      } else if (/\b(?:cat|head|tail|sed|grep|rg|wc|less)\s/.test(key)) {
        readCalls++;
        if (reads.has(key)) repeatedReads++;
        reads.add(key);
      }
    }
  }
  let cost = 0, cuts = 0, evidenceTokens = 0;
  const tokens = { uncached: 0, cached: 0, output: 0 };
  for (const r of requests) {
    assert.ok(r.input >= r.cached && r.cached >= 0 && r.output >= 0 && r.write === 0);
    cost += (r.input - r.cached) * prices.prompt + r.cached * prices.input_cache_read + r.output * prices.completion;
    tokens.uncached += r.input - r.cached;
    tokens.cached += r.cached;
    tokens.output += r.output;
    cuts += r.newCuts;
    evidenceTokens += r.evidenceTokens;
  }
  assert.ok(Number.isFinite(cost));
  const recalls = turns.flatMap(t => t.recalls);
  const costUSD = { uncached: tokens.uncached * prices.prompt, cached: tokens.cached * prices.input_cache_read,
    output: tokens.output * prices.completion };
  return { tokens, costUSD, scores, readCalls, repeatedReads, failedCalls, repeatedFailures,
    recallCalls: recalls.length, successfulRecalls: recalls.filter(Boolean).length,
    nativeCompactions, requests: requests.length, cuts, evidenceTokens, estimatedUSD: cost };
}

/** Positive values mean lower spend. Keep an observed delta separate from attribution. */
export function compareWork(off, auto) {
  const differenceUSD = off.estimatedUSD - auto.estimatedUSD;
  const comparable = off.scores.length > 0 && off.scores.length === auto.scores.length &&
    [...off.scores, ...auto.scores].every(score => score.done);
  const exercised = auto.cuts > 0;
  const byComponentUSD = Object.fromEntries(Object.keys(off.costUSD).map(k => [k, off.costUSD[k] - auto.costUSD[k]]));
  return { exercised, comparable, differenceUSD, byComponentUSD,
    estimatedSavingsUSD: exercised && comparable ? differenceUSD : null,
    costChange: off.estimatedUSD ? -differenceUSD / off.estimatedUSD : null };
}
