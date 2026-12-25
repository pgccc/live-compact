// Exercise the actual installed DSH binary, including pnpm and persisted sessions.
// The only model endpoint is a loopback fixture. No user credentials are needed.
import assert from "node:assert/strict";
import { serveMarket } from "./dsh-market.mjs";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const { server: market, url, pkg } = await serveMarket();
const home = await mkdtemp(join(tmpdir(), "live-compact-dsh-"));
const dshHome = join(home, ".dsh");
const requests = [];
let readLimit = 7, readStatus = false;
let textReply = "TEST_OK";
let ref, recalled = false, resumed = false, readAfterResume = false;

function reply(res, tool, input) {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 22000, cache_read_input_tokens: 5000 } } },
    { type: "content_block_start", index: 0, content_block: tool
      ? { type: "tool_use", id: "call_" + requests.length, name: tool, input: {} }
      : { type: "text", text: textReply } },
    ...(tool ? [{ type: "content_block_delta", index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }] : []),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 25 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
}

const server = createServer(async (req, res) => {
  if (!req.url.includes("/messages")) { res.writeHead(404); return res.end(); }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (!body.tools?.some(t => t.name === "read")) return reply(res);
  requests.push(body);
  const messages = JSON.stringify(body.messages);
  const match = messages.match(/引用编号: (dsh_[a-z0-9]+_[a-f0-9]+)/);
  console.log("request", requests.length, "bytes", raw.length, "card", match?.[1] ?? "-", "tail", messages.slice(-90));
  if (readStatus) {
    const name=typeof readStatus==="string"?readStatus:"health.log";
    readStatus=false;
    return reply(res, "read", {file_path:join(home,name)});
  }
  if (readAfterResume) {
    readAfterResume = false;
    return reply(res, "read", { file_path: join(home, "sample4.txt") });
  }
  if (resumed) return reply(res);
  if (ref) {
    recalled = JSON.stringify(body.messages.at(-1)).includes("HIDDEN_VALUE_0");
    return reply(res);
  }
  if (match) {
    ref = match[1];
    return reply(res, "live_compact_recall", { ref_id: ref, pattern: "HIDDEN_VALUE_0" });
  }
  if (requests.length > readLimit) return reply(res);
  return reply(res, "read", { file_path: join(home, "sample" + (requests.length - 1) + ".txt") });
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + server.address().port;
const env = {
  PATH: process.env.PATH, HOME: home, DSH_HOME: dshHome, DEEPSEEK_API_KEY: "local-fixture",
  DEEPSEEK_BASE_URL: base, NO_PROXY: "localhost,127.0.0.1", LANG: "en_US.UTF-8",
};
const macCli = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
const executable = process.env.DSH_BIN || (existsSync(macCli) ? macCli : "dsh");
async function cli(...args) {
  const { stdout, stderr } = await promisify(execFile)(executable, args, {
    cwd: home, env, timeout: 45000, maxBuffer: 4 * 1024 * 1024,
  });
  if (stderr) console.error(stderr.slice(-1500));
  return stdout;
}
try {
  for (let i = 0; i < 12; i++) {
    await writeFile(join(home, "sample" + i + ".txt"), Array.from({length: 800}, (_, j) =>
      j === 400 ? "HIDDEN_VALUE_" + i : i === 0 && j === 399 ? "worker=RefreshTimeout trace_id=CHECK_EVIDENCE_47" :
        "file " + i + " line " + j + " abcdefghijklmnopqrstuvwxyz").join("\n"));
  }
  const probe = join(home, "discover.mjs");
  await writeFile(probe, `
    export const inject = ["pluginMarket", "pluginManager"];
    export function apply(ctx) {
      ctx.on("agent/pre-step", async (_, next) => {
        const listing = await ctx.pluginMarket.search("${url}", {
          text: "Live Compact", sort: { kind: "relevance" }, offset: 0, limit: 5,
        });
        const entry = listing.entries.find(e => e.name === "${pkg.name}");
        const version = entry?.versions.find(v => v.version === entry.defaultVersion);
        if (!version) throw new Error("No compatible market entry: " + JSON.stringify(entry));
        const { spec, registry } = version.install;
        if (spec !== "${pkg.name}@${pkg.version}" || registry !== "${new URL(url).origin}/") throw new Error("Bad target");
        const result = await ctx.pluginManager.installBundle(spec, {
          registry, enabled: true, saveExact: true, expected: { name: entry.name, version: version.version },
        });
        if (result.failedAt || !result.changed || result.version !== version.version || !result.enabled) throw new Error(JSON.stringify(result));
        return next();
      });
    }
  `);
  const patch = join(home, "discover.yml");
  await writeFile(patch, JSON.stringify([{ insert: [
    { id: "plugin-market", name: "@deepseek-ai/dsh-plugin-market", config: { indexes: [url] } },
    { id: "discover-test", name: probe },
  ] }]));
  console.log("DSH", (await cli("--version")).trim(), "testing Discover");
  resumed = true;
  await cli("headless", "--patch", patch, "Test local marketplace");
  requests.length = 0;
  resumed = false;
  assert.ok((await cli("headless", "--dump-config")).includes("name: " + pkg.name));
  // Desktop can have multiple system prompt nodes. DSH clears the extra one
  // when rebuilding the prompt after the first checkpoint.
  await writeFile(probe, `
    export const inject = ["systemPrompt"];
    export function apply(ctx) {
      let prompt = "Initial test prompt";
      ctx.systemPrompt.section({ name: "test:dynamic", order: 900, text: () => prompt });
      ctx.on("session/event", (_, event) => {
        if (event.type === "tool/result") prompt = "Updated test prompt";
      });
    }
  `);
  await cli("headless", "--patch", patch, "Read local files with the normal window.");
  assert.equal(requests.length,8);
  assert.ok(!ref, "default route compacted at low pressure");
  requests.length = 0;
  // The same ~110k tool history should fit comfortably in a million-token
  // route, but qualify for routine compaction on a smaller model.
  readLimit = 12;
  const normal = JSON.parse(await readFile(patch, "utf8"));
  const largeWindow = join(home, "large-window.json");
  await writeFile(largeWindow, JSON.stringify([...normal, {id: pkg.name, config: {contextWindow: 1000000, strategy: "conservative",
    modelPrices: {"fixture/first":{input:1,cached:0,output:4},"fixture/second":{input:2,cached:0.2,output:6}}}}]));
  await cli("headless", "--patch", largeWindow, "Read local files with the large window.");
  assert.equal(requests.length, 13);
  assert.ok(!ref, "large window compacted at low pressure");
  for (let i = 0; i < 12; i++) assert.ok(JSON.stringify(requests.at(-1).messages).includes("HIDDEN_VALUE_" + i));
  requests.length = 0;
  const ordinaryWindow = join(home, "ordinary-window.json");
  await writeFile(ordinaryWindow, JSON.stringify([...normal, {id: pkg.name, config: {contextWindow: 160000}}]));
  const ordinaryAnswer = await cli("headless", "--patch", ordinaryWindow, "--json", "Check ordinary compaction.");
  const ordinaryId = ordinaryAnswer.match(/session-[a-f0-9-]+/)?.[0];
  assert.ok(ordinaryId);
  assert.ok(ref && recalled);
  const ordinary = requests.findIndex(req => JSON.stringify(req.messages).includes(ref));
  assert.equal(ordinary, 11);
  for (let i = 1; i <= 10; i++) assert.ok(JSON.stringify(requests[ordinary].messages).includes("HIDDEN_VALUE_"+i));
  const priorCuts = JSON.parse(await readFile(join(dshHome, pkg.name, "stats.json"))).totalNewCuts;
  assert.equal(priorCuts, 1);
  requests.length = 0;
  ref = undefined;
  recalled = false;
  readLimit = 7;
  // Six reads reach ~64k, a cut leaves ~55k. In a 62k window that is
  // sustained emergency pressure, with no hard overflow on the next step.
  const testPatch = JSON.parse(await readFile(patch, "utf8"));
  testPatch.push({ id: pkg.name, config: { contextWindow: 62000, cooldownSteps: 3 } });
  await writeFile(patch, JSON.stringify(testPatch));
  const answer = await cli("headless", "--patch", patch, "--json", "Use the provided local sample files.");
  assert.ok(answer.includes("TEST_OK"), answer.slice(-600));
  assert.ok(requests[0].tools.some(t => t.name === "live_compact_recall"));
  assert.ok(ref, "no checkpoint reached the provider");
  assert.ok(recalled, "recall failed");
  const firstCard = requests.find(r => JSON.stringify(r.messages).includes(ref));
  assert.ok(!JSON.stringify(firstCard.messages).includes("HIDDEN_VALUE_0"));
  for (const n of [1, 2, 3, 4, 5]) assert.ok(JSON.stringify(firstCard.messages).includes("HIDDEN_VALUE_" + n));
  const stats = JSON.parse(await readFile(join(dshHome, pkg.name, "stats.json")));
  const currentRefs = () => new Set(Array.from(JSON.stringify(requests.at(-1).messages)
    .matchAll(/引用编号: (dsh_[a-z0-9]+_[a-f0-9]+)/g), m => m[1]));
  const refs = currentRefs();
  assert.equal(refs.size, 1, "sustained emergency pressure bypassed cooldown");
  assert.ok(stats.totalNewCuts === priorCuts + refs.size && stats.totalSavedTokens > 0 && stats.totalCacheReadTokens > 0);
  const [modelName] = Object.keys(stats.byModel);
  assert.ok(modelName && !modelName.includes("/") && !modelName.startsWith("local-extract"));
  assert.deepEqual(stats.byModel, {
    [modelName]: { batches: stats.modifiedRequests, savedTokens: stats.totalSavedTokens },
  });
  assert.equal(stats.compression.batches, stats.modifiedRequests);
  assert.equal(stats.compression.savedTokens, stats.totalSavedTokens);
  assert.ok(stats.compression.originalTokens > stats.totalSavedTokens);
  assert.equal(stats.lastDecision.reason, "cooldown");
  assert.ok(stats.lastDecision.total >= .85 * 62000 && stats.lastDecision.total < 62000);
  const displayedSavings = stats.totalSavedTokens.toLocaleString("en-US", {
    notation: stats.totalSavedTokens >= 10000 ? "compact" : "standard", maximumFractionDigits: 2,
  });
  console.log("cuts", stats.totalNewCuts, "saved", stats.totalSavedTokens, "recall OK");
  const sessionId = answer.match(/session-[a-f0-9-]+/)?.[0];
  assert.ok(sessionId, answer.slice(0, 300));
  resumed = true;
  await writeFile(probe, `
    export const inject = ["commands"];
    export function apply(ctx) {
      let checked = false;
      ctx.on("agent/pre-step", async ({agent}, next) => {
        if (checked) return next();
        checked = true;
        if (!agent.session.surface.systemNodes.some(n => n.isEmpty)) throw new Error("Missing empty system node");
        const execution = await ctx.commands.execute(agent, "/live-compact", [], new AbortController().signal);
        const result = execution?.result;
        const [summary, ...details] = (result?.text ?? "").split("\\n");
        if (result?.kind !== "success" || !summary.includes("本机累计") || !summary.includes("${displayedSavings} tokens")
          || !details.some(line => line.includes("模型 ${modelName} · 压缩 ${stats.modifiedRequests} 次，估算节省 ${displayedSavings} tokens"))
          || !["今天", "最近 7 天", "最近 30 天"].every(label => details.some(line => line.startsWith(label + "压缩 ")))
          || !details.some(line => line.includes("压缩率 ${(100 * stats.totalSavedTokens / stats.compression.originalTokens).toFixed(1)}%"))
          || !details.some(line => line.includes("缓存读取占比")) || !ctx.commands.find(agent, "compact")) {
          throw new Error("Missing statistics or native compact command");
        }
        return next();
      });
    }
  `);
  readAfterResume = true;
  await cli("headless", "--patch", patch, "--session-id", sessionId, "Continue.");
  assert.equal(JSON.stringify(requests.at(-2).messages).match(/引用编号: dsh_/g)?.length, 1,
    "resume must not reset the previous batch cooldown");
  const resumedRefs = currentRefs();
  for (const id of refs) assert.ok(resumedRefs.has(id));
  assert.ok(resumedRefs.size > refs.size, "no new checkpoint after resume");
  console.log("cuts after resume", resumedRefs.size);

  // The identical workload on a 32k route is still overflowing after the
  // first cut. Protect that route even before the cooldown expires.
  const overflow = join(home, "overflow.json");
  await writeFile(overflow, JSON.stringify([...normal, { id: pkg.name, config: { contextWindow: 32000, cooldownSteps: 3 } }]));
  await writeFile(probe, "export function apply() {}");
  requests.length = 0;
  ref = undefined;
  resumed = recalled = false;
  await cli("headless", "--patch", overflow, "Read the same files under hard overflow.");
  assert.equal(currentRefs().size, 2);
  const overflowStats = JSON.parse(await readFile(join(dshHome, pkg.name, "stats.json")));
  assert.ok(overflowStats.lastDecision.total >= 32000);
  assert.equal(overflowStats.lastDecision.reason, "compacted");

  // Build ten rounds before enabling pressure. Two protected diagnostics
  // split the first five into three non-contiguous, one-round excerpts.
  for (const n of [1, 3]) {
    await writeFile(join(home, "sample" + n + ".txt"), "Test failed: KEEP_DIAGNOSTIC_" + n);
  }
  const trace = join(home, "batch.jsonl");
  await writeFile(probe, `
    import { appendFileSync } from "node:fs";
    export function apply(ctx) {
      ctx.on("session/event", (_, event) => {
        if (event.type.startsWith("compaction/") || event.data?.source?.kind === "compact-checkpoint" ||
            (event.type === "tool/result" && event.surfaceOp?.op === "replace")) {
          appendFileSync(${JSON.stringify(trace)}, JSON.stringify(event) + "\\n");
        }
      });
    }
  `);
  requests.length = 0;
  ref = undefined;
  recalled = resumed = false;
  readLimit = 10;
  const deferred = join(home, "deferred.json");
  await writeFile(deferred, JSON.stringify([...normal, { id: pkg.name, config: { minTokens: 1000000 } }]));
  const backlog = await cli("headless", "--patch", deferred, "--json", "Read ten files.");
  const backlogId = backlog.match(/session-[a-f0-9-]+/)?.[0];
  assert.ok(backlogId && !ref && requests.length === 11);
  // ~84k before the three-card batch, ~55k afterwards. Leave enough
  // headroom to test ordinary cooldown on the tool continuation and resume.
  await writeFile(patch, JSON.stringify([...normal, { id: pkg.name, config: { contextWindow: 70000 } }]));
  const before = JSON.parse(await readFile(join(dshHome, pkg.name, "stats.json")));
  await cli("headless", "--patch", patch, "--session-id", backlogId, "Continue with the backlog.");
  const batchRefs = currentRefs();
  assert.equal(batchRefs.size, 3);
  assert.ok(recalled);
  const input = JSON.stringify(requests.at(-2).messages);
  for (const n of [1, 3]) assert.ok(input.includes("KEEP_DIAGNOSTIC_" + n));
  for (const n of [0, 2, 4]) assert.ok(!input.includes("HIDDEN_VALUE_" + n));
  const after = JSON.parse(await readFile(join(dshHome, pkg.name, "stats.json")));
  assert.equal(after.modifiedRequests - before.modifiedRequests, 1);
  assert.equal(after.totalNewCuts - before.totalNewCuts, 3);
  assert.equal(after.compression.batches - before.compression.batches, 1);
  const days = Object.values(after.history.days);
  assert.equal(days.reduce((n, day) => n + day.batches, 0), after.modifiedRequests);
  assert.equal(days.reduce((n, day) => n + day.savedTokens, 0), after.totalSavedTokens);
  assert.equal(after.compression.savedTokens, after.totalSavedTokens);
  assert.ok(after.compression.originalTokens - before.compression.originalTokens > after.totalSavedTokens - before.totalSavedTokens);
  const events = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => e.type), ["compaction/start",
    "compaction/prune", "tool/result", "compaction/prune", "tool/result", "compaction/summary", "tool/result", "compaction/end"]);
  const summary = events.at(-3).data;
  assert.ok(summary.compactionId);
  assert.equal(events.at(-1).data.error, undefined);
  const prices = events.filter(e => e.type === "compaction/prune" || e.type === "compaction/summary").map(e => e.data);
  assert.equal(prices.length, 3);
  const shadowed = prices.flatMap(p => p.shadowedSeqs);
  assert.equal(shadowed.length, 3);
  assert.equal(new Set(shadowed).size, 3);
  const tokens = prices.reduce((sum, p) => sum + p.shadowedTokenCount, 0);
  assert.ok(summary.summary[0].text.startsWith(`本批 3 项，共替换 3 条历史记录，原文约 ${tokens} tokens。`));
  for (const id of batchRefs) assert.ok(summary.summary.some(block => block.text.includes(id)));
  for (const [i, event] of events.entries()) {
    if (event.type === "compaction/prune") continue;
    if (event.type === "tool/result") {
      const meter = events[i - 1];
      assert.equal(event.seq, meter.seq + 1);
      assert.ok(event.sourceEventSeqs.includes(meter.seq));
      assert.deepEqual(meter.data.shadowedRange, { start: event.surfaceOp.startSeq, end: event.surfaceOp.endSeq });
    } else assert.equal(event.data.compactionId, summary.compactionId);
  }
  resumed = readAfterResume = true;
  await cli("headless", "--patch", patch, "--session-id", backlogId, "Continue after the batch.");
  assert.deepEqual(currentRefs(), batchRefs, "batch cooldown and checkpoints must survive resume");
  console.log("one summary, three separately metered cards and resume OK");

  // A direct answer is checked only after successful settlement. Re-open the
  // earlier 160k session with room for a notice and no additional compaction.
  const evidenceStats = join(home, "evidence-stats.txt");
  const exactTask = "此前日志 sample0.txt 中“RefreshTimeout”的追踪号是什么？只输出原始追踪号，无法核实写 UNKNOWN。";
  await writeFile(probe, `
    import { writeFileSync } from "node:fs";
    export const inject = ["commands"];
    export function apply(ctx) {
      let owner, recordedArgs = false;
      ctx.on("agent/pre-step", async ({agent}, next) => { owner = agent; return next(); });
      ctx.on("session/event", (session, event) => {
        if (event.type === "command/run" && event.data.name === "live-compact-answer" && "args" in event.data) recordedArgs = true;
        if (event.type !== "turn/end" || owner?.session !== session) return;
        queueMicrotask(async () => {
          const execute = async line => (await ctx.commands.execute(owner, line, [], new AbortController().signal)).result;
          const before = JSON.stringify(session.deriveMessages());
          const latest = await execute("/live-compact-answer");
          const direct = await execute(${JSON.stringify("/live-compact-answer " + exactTask)});
          const missing = await execute(${JSON.stringify("/live-compact-answer " + exactTask.replace("RefreshTimeout", "MissingJob"))});
          const manual = await execute("/live-compact-check");
          const evidenceText = (await execute("/live-compact")).text;
          const unchanged = before === JSON.stringify(session.deriveMessages());
          writeFileSync(${JSON.stringify(evidenceStats)}, JSON.stringify({
            latest, direct, missing, manual, evidenceText, recordedArgs, unchanged,
          }));
        });
      });
    }
  `);
  // The backup is already available, but there is no prior precise question.
  // No command may add a model request or expose the result on the model surface.
  const explicitOnly = join(home, "explicit-only.json");
  await writeFile(explicitOnly, JSON.stringify([...normal, { id: pkg.name, config: {
    contextWindow: 1000000, autoRecall: false,
  } }]));
  requests.length = 0;
  await cli("headless", "--patch", explicitOnly, "--session-id", ordinaryId, "Continue reviewing.");
  assert.equal(requests.length, 1);
  const directRun = JSON.parse(await readFile(evidenceStats, "utf8"));
  assert.equal(directRun.latest.kind, "error");
  assert.equal(directRun.direct.kind, "success");
  assert.match(directRun.direct.text, /sample0\.txt 第 400 行.*RefreshTimeout\nCHECK_EVIDENCE_47$/);
  assert.equal(directRun.missing.kind, "error");
  assert.equal(directRun.recordedArgs, false);
  assert.equal(directRun.unchanged, true);
  assert.doesNotMatch(directRun.evidenceText, /CHECK_EVIDENCE_47|RefreshTimeout|sample0/);
  for (const [answer, counts] of [
    ["UNKNOWN", "一致 0 次，误拒答 1 次，不符 0 次"],
    ["WRONG_TRACE", "一致 0 次，误拒答 0 次，不符 1 次"],
    ["CHECK_EVIDENCE_47", "一致 1 次，误拒答 0 次，不符 0 次"],
  ]) {
    requests.length = 0;
    textReply = answer;
    await rm(evidenceStats, { force: true });
    const checked = await cli("headless", "--patch", largeWindow, "--session-id", ordinaryId, exactTask);
    assert.ok(checked.includes(answer), "the plugin must preserve a settled answer");
    assert.equal(requests.length, 1, "checking an answer must not trigger another paid request");
    const submitted = JSON.stringify(requests[0].messages.at(-1));
    assert.ok(submitted.includes("CHECK_EVIDENCE_47") && submitted.includes("verified"), "missing verified notice");
    assert.ok(submitted.includes("日志编号（value 字段）"), "missing field guidance");
    const { latest, direct, missing, evidenceText, manual, recordedArgs, unchanged } = JSON.parse(await readFile(evidenceStats, "utf8"));
    assert.equal(recordedArgs, false);
    assert.equal(unchanged, true);
    assert.deepEqual(latest, directRun.direct);
    assert.deepEqual(direct, directRun.direct);
    assert.equal(missing.kind, "error");
    assert.doesNotMatch(missing.text, /CHECK_EVIDENCE_47/);
    assert.ok(evidenceText.includes(counts), evidenceText);
    assert.doesNotMatch(evidenceText, /CHECK_EVIDENCE_47|WRONG_TRACE|RefreshTimeout|sample0/);
    assert.equal(manual.kind, "success");
    if (answer === "CHECK_EVIDENCE_47") {
      assert.doesNotMatch(evidenceText, /live_compact_recall/);
      assert.doesNotMatch(manual.text, /CHECK_EVIDENCE_47/);
    } else {
      assert.match(evidenceText, /live_compact_recall 回查卡 dsh_\w+，核对工具 #\d+ 输出第 \d+ 行/);
      assert.match(manual.text, /sample0\.txt 第 400 行.*\nCHECK_EVIDENCE_47$/);
    }
  }
  // Reopen on each turn. Reusing the successful notice must not generate a
  // second one, and a failed reuse must not trigger an automatic retry.
  for (const [task, answer, insert] of [
    [exactTask, "CHECK_EVIDENCE_47", false],
    ["Continue reviewing.", "OK", false],
    [exactTask, "UNKNOWN", false],
    [exactTask, "CHECK_EVIDENCE_47", true],
  ]) {
    requests.length = 0;
    textReply = answer;
    const result = await cli("headless", "--patch", largeWindow, "--session-id", ordinaryId, task);
    assert.equal(requests.length, 1, "only the requested turn may call the model");
    assert.ok(result.includes(answer));
    const submitted = requests[0].messages;
    assert.ok(JSON.stringify(submitted.slice(0, -1)).includes("CHECK_EVIDENCE_47"));
    assert.equal(JSON.stringify(submitted.at(-1)).includes("[live-compact:auto-recall]"), insert,
      "reuse until a failed answer, then recall on the next user question");
  }
  // A newer exact question with no supporting record must not fall back to
  // the earlier successful question, including after reloading the plugin.
  await rm(evidenceStats, { force: true });
  requests.length = 0;
  await cli("headless", "--patch", explicitOnly, "--session-id", ordinaryId, exactTask.replace("RefreshTimeout", "MissingJob"));
  const expired = JSON.parse(await readFile(evidenceStats, "utf8"));
  assert.equal(requests.length, 1);
  assert.equal(expired.latest.kind, "error");
  assert.doesNotMatch(expired.latest.text, /CHECK_EVIDENCE_47/);
  assert.deepEqual(expired.direct, directRun.direct);
  textReply = "TEST_OK";
  console.log("verified recall, post-answer check and redacted recovery hint OK");

  // Fold a real new result without moving anything earlier or inventing a
  // user message. The same tool/result pair must survive a headless reload.
  const statusPatch=join(home,"status.json");
  await writeFile(statusPatch,JSON.stringify([{id:pkg.name,config:{contextWindow:200000}}]));
  const lines=Array(400).fill("INFO worker=5 status=ok");
  lines[151]="INFO worker=5 checkpoint=ID0047";
  await writeFile(join(home,"health.log"),lines.join("\n"));
  requests.length=0;
  readStatus=true;
  await cli("headless","--patch",statusPatch,"--session-id",ordinaryId,"Inspect health.log for the checkpoint.");
  assert.equal(requests.length,2);
  const initial=requests[0].messages, folded=requests[1].messages;
  assert.deepEqual(folded.slice(0,initial.length),initial);
  const call=folded.at(-2).content.find(b=>b.type==="tool_use");
  const result=folded.at(-1).content.find(b=>b.type==="tool_result");
  assert.ok(call&&result&&result.tool_use_id===call.id);
  assert.match(JSON.stringify(result),/L152 INFO worker=5 checkpoint=ID0047/);
  assert.match(JSON.stringify(result),/L153–400 INFO worker=5 status=ok/);
  const statusStats=JSON.parse(await readFile(join(dshHome,pkg.name,"stats.json")));
  assert.equal(statusStats.lastDecision.freshLog,true);
  await cli("headless","--patch",statusPatch,"--session-id",ordinaryId,"Continue the review.");
  assert.equal(requests.length,3);
  assert.deepEqual(requests[2].messages.slice(0,folded.length),folded);
  assert.equal(JSON.parse(await readFile(join(dshHome,pkg.name,"stats.json"))).totalNewCuts,statusStats.totalNewCuts);
  // A later request for the raw file must see the unabridged text even
  // though an earlier read of the same path has already been folded.
  requests.length=0;
  readStatus=true;
  await cli("headless","--patch",statusPatch,"--session-id",ordinaryId,"Read health.log verbatim, every line.");
  assert.equal(requests.length,2);
  const rawResult=requests[1].messages.at(-1).content.find(b=>b.type==="tool_result");
  assert.ok(rawResult);
  assert.match(JSON.stringify(rawResult),/399: INFO worker=5 status=ok/);
  assert.doesNotMatch(JSON.stringify(rawResult),/live-compact:status-runs/);
  assert.equal(JSON.parse(await readFile(join(dshHome,pkg.name,"stats.json"))).totalNewCuts,statusStats.totalNewCuts);
  const encodedPatch=join(home,"status-encoded.json");
  await writeFile(encodedPatch,JSON.stringify([{id:pkg.name,config:{contextWindow:200000,structuredEncoding:true}}]));
  for(const [kind,filename,line,exception] of [
    ["log","trace.log",i=>"INFO service=storage worker="+i+" attempts="+(i%3)+" dispatch completed normally","WARN delay outside threshold KEY685"],
    ["source","settings.ts",i=>"export const option"+i+" = { min: "+i+", max: "+(i+3)+", active: true } as const;","export function lookupKey() { return 685; }"],
    ["compiler","errors.log",i=>"lib/shared/generated/model.ts("+(i+1)+",18): error TS2322: Type 'number' is not assignable to type 'string'.","core.ts(5,8): error TS2304: Cannot find name 'lookupKey'."]
  ]){
    const content=Array.from({length:170},(_,i)=>i===90?exception:line(i));
    await writeFile(join(home,filename),content.join("\n"));
    requests.length=0;
    readStatus=filename;
    await cli("headless","--patch",encodedPatch,"--session-id",ordinaryId,"Inspect "+filename+" for lookupKey or KEY685.");
    assert.equal(requests.length,2);
    const [a,b]=requests.map(r=>r.messages);
    assert.deepEqual(b.slice(0,a.length),a);
    const invoke=b.at(-2).content.find(c=>c.type==="tool_use");
    const response=b.at(-1).content.find(c=>c.type==="tool_result");
    assert.equal(response.tool_use_id,invoke.id);
    assert.ok(JSON.stringify(response).includes(exception));
    const metrics=JSON.parse(await readFile(join(dshHome,pkg.name,"stats.json"))).lastDecision;
    assert.equal(metrics.encoding,kind);
    assert.ok(metrics.encodedRows>=32);
    await cli("headless","--patch",encodedPatch,"--session-id",ordinaryId,"Continue.");
    assert.deepEqual(requests.at(-1).messages.slice(0,b.length),b);
  }
  console.log("structured log, source and compiler input pairs survived resume");
  console.log("fresh status result, unchanged prefix, paired resume and verbatim fallback OK");

  await cli("plugin", "--profile", "headless", "remove", pkg.name);
  assert.ok(!(await cli("headless", "--dump-config")).includes("name: " + pkg.name));
  await cli("headless", "--session-id", sessionId, "Continue without the plugin.");
  assert.ok(!requests.at(-1).tools.some(t => t.name === "live_compact_recall"));
  console.log("statistics, resume and uninstall OK");
  const path = new URL("../packages/dsh-live-compact-pro/", import.meta.url);
  await writeFile(probe, `
    export const inject = ["pluginManager"];
    export function apply(ctx) {
      ctx.on("agent/pre-step", async (_, next) => {
        const result = await ctx.pluginManager.installBundle(${JSON.stringify(fileURLToPath(path))});
        if (!result.changed || !result.enabled || result.bundle !== "${pkg.name}") throw new Error(JSON.stringify(result));
        return next();
      });
    }
  `);
  await cli("headless", "--patch", patch, "Add local directory.");
  await cli("headless", "Verify local plugin.");
  assert.ok(requests.at(-1).tools.some(t => t.name === "live_compact_recall"));
  console.log("local directory install OK");
} catch (err) {
  console.error(err.message.slice(-1800), err.stdout?.slice(-800), err.stderr?.slice(-1300));
  process.exitCode = 1;
} finally {
  market.close();
  server.close();
  await rm(home, { recursive: true, force: true });
}
