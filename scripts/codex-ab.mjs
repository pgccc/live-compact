// One real, paid Codex CLI session, isolated from the user's Codex settings.
// Requires the pinned public packages described in docs/CODEX_AB.md.
import { workCase } from "./work-case.mjs";
import { longCase } from "./long-case.mjs";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync, gunzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { createLiveCompactProxy } from "../dist/proxy/server.js";

const model = process.env.LIVE_COMPACT_BENCH_MODEL?.trim();
assert.ok(model, "Set LIVE_COMPACT_BENCH_MODEL to the exact model ID from the gateway catalog.");
const upstream = process.env.LIVE_COMPACT_BENCH_UPSTREAM?.replace(/\/+$/, "");
assert.ok(upstream && new URL(upstream).origin === upstream, "Set LIVE_COMPACT_BENCH_UPSTREAM to a dedicated benchmark origin");
const [project, arm, duration] = process.argv.slice(2);
const adaptive = ["vue","d3"].includes(project);
const work = duration === "work";
if (work) assert.ok(adaptive);
if (adaptive) assert.ok(["short","long","work"].includes(duration));
const long = adaptive || ["moment","jquery"].includes(project);
assert.ok(long ? ["off","auto"].includes(arm) :
  ["lodash", "axios"].includes(project) && ["off", "on", "legacy"].includes(arm));
const scenario = long ? longCase(project) : undefined;
const enabled = arm !== "off";
const lodash = project === "lodash";
const file = scenario?.file ?? (lodash ? "lodash.js" : "dist/esm/axios.js");
const cwd = resolve(adaptive ? ".build/adaptive-src" : long ? ".build/new-projects" : ".build/holdout", project);
const source = readFileSync(join(cwd, file), "utf8");
const hash = createHash("sha256").update(source).digest("hex");
assert.equal(hash, scenario?.hash ?? (lodash ? "4c04561befdf653aef017a42ac5addf68ea943cdfca6bdee5ce04e04e8139f54"
  : "43b519c02107336f309f7ea48d6e14d007c4bfedb4c09b13ad9721f56f8b57b3"));
const probes = scenario ? scenario.keys.map(key=>{
  const lines = source.split("\n").filter(line=>line.trim().startsWith(key+" = ") || line.trim().startsWith("var "+key+" = ") || line.trim().startsWith("const "+key+" = "));
  assert.equal(lines.length,1);
  return lines[0].trim();
}) : (lodash ? ["reComboHalfMarksRange =", "rsMathOpRange =", "return uid ?"]
  : ["return str.toLowerCase().replace(", "const stack = new Array(", "const tokensRE ="])
  .map(key => source.split("\n").find(line => line.includes(key)).trim());
const id = randomBytes(6).toString("hex");
const manifest = work ? readFileSync(join(cwd, "package.json"), "utf8") : undefined;
const manifestHash = work ? createHash("sha256").update(manifest).digest("hex") : undefined;
const task = work ? workCase(project, JSON.parse(manifest), id) : undefined;
let nativeCompactions, scores;
const root = resolve(adaptive ? ".build/adaptive-"+duration : long ? ".build/long" : ".build/ab", project + "-" + arm + "-" + id);
const home = join(root, "codex");
const shadowDir = join(root, "store");
mkdirSync(home, { recursive: true, mode: 0o700 });
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const catalog = await (await fetch(upstream + "/v1/models")).json();
const prices = catalog.data.find(m => m.id === model)?.pricing;
assert.ok(prices, "No pricing found for LIVE_COMPACT_BENCH_MODEL.");
{
  for (const key of ["prompt", "input_cache_read", "completion"]) {
    assert.ok(prices[key] != null && String(prices[key]).trim() && Number.isFinite(+prices[key]) && +prices[key] >= 0);
  }
  assert.ok(+prices.prompt > 0 && +prices.input_cache_read <= +prices.prompt);
}
const proxy = createLiveCompactProxy({ port: 0, upstream, compactOptions: adaptive ? { shadowDir, enabled } : {
  shadowDir, enabled, adaptive:false, engine: "cloud", cacheReadRatio: arm === "on" || long ? 0.02 : undefined,
  cachePaybackRequests: long ? 18 : 6, autoRecall: arm === "auto",
  outputPriceRatio: 4, recallOutputTokens: 256,
} });
const { port } = await proxy.listen();
const config = `model_provider = "localbench"
model = ${JSON.stringify(model)}
model_reasoning_effort = "low"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
tool_output_token_limit = 20000
[model_providers.localbench]
name = "localbench"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`;
writeFileSync(join(home, "config.toml"), config + (((enabled && !long) || work) ? `
[mcp_servers.live_compact]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(cli)}, "mcp"]
env = { LIVE_COMPACT_MCP_CARD_ACCESS = "true", LIVE_COMPACT_DIR = ${JSON.stringify(shadowDir)} }
[mcp_servers.live_compact.tools.live_compact_recall]
approval_mode = "approve"
` : ""));
const requests = [], turns = [];
const save = () => writeFileSync(join(root, "result.json"),
  JSON.stringify({ project, arm, strategy: proxy.engine.config.strategy, id, hash, model, prices, requests, turns, duration, manifestHash, nativeCompactions, scores }, null, 2));
let turn = 0;
const processRequest = proxy.engine.processRequest.bind(proxy.engine);
const evidence = (items) => probes.map(p => items.some(it => JSON.stringify(it).includes(JSON.stringify(p).slice(1,-1))));
proxy.engine.processRequest = (body, meta) => {
  const r = processRequest(body, meta);
  const notes = r.body.input.filter(i=>JSON.stringify(i).includes("[live-compact:auto-recall]"));
  const rest = r.body.input.filter(i=>!notes.includes(i));
  requests.push({ turn, before: evidence(body.input), after: evidence(r.body.input),
    withoutRecall:evidence(rest), fromRecall:evidence(notes), evidenceTokens:r.autoRecallTokens ?? 0,
    adaptive:r.adaptive, newCuts: r.newCuts, replay: r.replayedCuts, saved: r.savedTokens, rewrite: r.rewriteTokens,
    reason: r.skippedReason, decision: r.cacheDecision, total: r.totalTokensBefore,
    mcp: JSON.stringify(body.tools).includes("live_compact_recall") });
  save();
  return r;
};
// Refuse any unpriced or fallback model at the actual forwarding boundary.
const send = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  assert.equal(new URL(url).origin, upstream);
  if (new URL(url).pathname === "/v1/models" && !init.body) return send(url,init);
  assert.equal(new URL(url).pathname, "/v1/responses");
  assert.ok(requests.length > 0 && requests.length <= (duration === "short" ? 10 : long ? 48 : 22));
  const encoding = init.headers.get("content-encoding");
  const raw = encoding === "zstd" ? zstdDecompressSync(init.body) :
    encoding === "gzip" ? gunzipSync(init.body) : Buffer.from(init.body);
  assert.ok(JSON.parse(raw.toString()).model === model, "Unexpected model in outgoing request");
  return send(url, init);
};
const questions = lodash
  ? "给出定义 reComboHalfMarksRange 和 rsMathOpRange 的两行，以及 maskSrcKey 函数中 return uid 开头的那行。"
  : "给出 toCamelCase 里以 return str.toLowerCase 开头的那行、toJSONObject 里初始化 stack 的那行，以及 parseTokens 中定义 tokensRE 的那行。";
const prompts = scenario?.prompts(id) ?? [
  `审阅编号 ${id}。请只读审阅此包。严格按次序独立调用五次 exec_command，每次等结果再进行下一次，不合并、不并行。前两次 max_output_tokens 均设 18000。命令如下：\n1. sed -n '1,1050p' ${file}\n2. sed -n '1051,2040p' ${file}\n3. wc -l ${file}\n4. head -n 6 package.json\n5. head -n 5 LICENSE\n最后用一句中文概括已读代码的职责，不引用源码、具体标识符或数值。不要做其他操作。`,
  "再按顺序分别执行三次独立的 exec_command，等上一次结果再运行下一个，不合并。依次是 head -n 6 README.md、wc -c package.json、wc -c LICENSE。用一句话概括包的用途和许可，勿引用实现细节。不要做其他操作。",
  "现在做一次精确的源码核对。仅依据本次会话及其已有记录，禁止用 shell、读文件、联网或重新打开项目。"+ questions +
    "每行原样输出，保留转义符和行末标点，无法核实时写 UNKNOWN。只输出三行。"
];
if (work) {
  prompts[0] = task.constraint + "\n" + prompts[0];
  prompts.splice(10, 2, ...task.tasks);
}
async function runTurn(prompt, session) {
  const args = ["exec", ...(session ? ["resume"] : []), "-m", model, "--json",
    "--skip-git-repo-check", ...(session ? [session] : ["-s", "read-only"]), prompt];
  const child = spawn("codex", args, {cwd, env: { PATH: process.env.PATH, HOME: root,
    CODEX_HOME: home, LANG: "en_US.UTF-8" }, stdio: ["ignore", "pipe", "pipe"], timeout: 150000});
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => stdout += chunk);
  child.stderr.on("data", chunk => stderr += chunk);
  const exit = await new Promise((done, fail) => { child.on("error", fail); child.on("close", done); });
  writeFileSync(join(root, turn + ".jsonl"), stdout);
  if (exit) throw Error(stderr.slice(-800) + stdout.slice(-800));
  const events = stdout.trim().split("\n").map(line => JSON.parse(line));
  const items = events.filter(e => e.type === "item.completed").map(e => e.item);
  const text = items.filter(i => i.type === "agent_message").at(-1)?.text ?? "";
  const actions = items.filter(i => i.type === "command_execution" || i.type === "mcp_tool_call")
    .map(i => i.command ?? { tool:i.tool, pattern:i.arguments?.pattern, status:i.status, hit:evidence(i.result?.content?.map(c=>c.text) ?? []) });
  const matches = long ? probes.map(line => text.split("\n").some(out => out.trim() === line)) : evidence([text]);
  const result = { turn, actions, text, matches, usage: events.find(e=>e.type==="turn.completed")?.usage };
  if (work) {
    result.commands = items.filter(i => i.type === "command_execution").map(i => ({
      text: i.command, failed: i.status === "failed" || i.exit_code !== 0,
    }));
    result.recalls = items.filter(i => i.type === "mcp_tool_call" && i.tool?.endsWith("live_compact_recall"))
      .map(i => i.status === "completed" && !i.result?.isError &&
        i.result?.content?.some(c => /\[live_compact_recall .*lines=[1-9]/.test(c.text)) === true);
  }
  const [rollout] = globSync("sessions/**/*.jsonl", { cwd:home });
  const log = readFileSync(join(home, rollout), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const records = log.filter(r => r.type === "token_usage_record");
  if (work) nativeCompactions = log.filter(r => r.type === "compacted").length;
  assert.equal(records.length, requests.length);
  for (const [i, {payload}] of records.entries()) {
    assert.ok(payload.model === model, "Unexpected model in usage record");
    const u = payload.usage;
    Object.assign(requests[i], { input:u.input_tokens, cached:u.cached_input_tokens,
      output:u.output_tokens, write:u.cache_write_input_tokens, reasoning:u.reasoning_output_tokens });
  }
  turns.push(result);
  save();
  console.log(JSON.stringify(result));
  return events.find(e=>e.type==="thread.started").thread_id;
}
try {
  console.log("Session", id);
  let session;
  for (const prompt of (duration==="short" ? [prompts[0],prompts[10]] : prompts)) {
    turn++;
    const current = await runTurn(prompt, session);
    if (session) assert.equal(session, current);
    session = current;
  }
  assert.ok(requests.every(r => r.input > 0 && r.input >= r.cached && r.write === 0));
  if (work) {
    scores = task.score(turns.slice(10));
    save();
    console.log("Task report", join(root, "result.json"));
  }
} finally {
  globalThis.fetch = send;
  await proxy.close();
}
