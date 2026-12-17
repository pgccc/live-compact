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
let readLimit = 7;
let ref, recalled = false, resumed = false, readAfterResume = false;

function reply(res, tool, input) {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 22000, cache_read_input_tokens: 5000 } } },
    { type: "content_block_start", index: 0, content_block: tool
      ? { type: "tool_use", id: "call_" + requests.length, name: tool, input: {} }
      : { type: "text", text: "TEST_OK" } },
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
      j === 400 ? "HIDDEN_VALUE_" + i : "file " + i + " line " + j + " abcdefghijklmnopqrstuvwxyz").join("\n"));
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
  // At ~110k tokens in a million-token window, a 9k old result qualifies while
  // ten recent results must still be available verbatim. Exercise the actual pre-step gate.
  readLimit = 12;
  const normal = JSON.parse(await readFile(patch, "utf8"));
  const largeWindow = join(home, "large-window.json");
  await writeFile(largeWindow, JSON.stringify([...normal, {id: pkg.name, config: {contextWindow: 1000000}}]));
  await cli("headless", "--patch", largeWindow, "Check ordinary compaction.");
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
  // Force emergency pressure with the loopback fixture, independent of provider defaults.
  const testPatch = JSON.parse(await readFile(patch, "utf8"));
  testPatch.push({ id: pkg.name, config: { contextWindow: 32000, cooldownSteps: 3 } });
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
        if (result?.kind !== "success" || !summary.includes("本机累计") || !summary.includes("${stats.totalSavedTokens} tokens")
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
