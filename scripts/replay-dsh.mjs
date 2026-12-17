// Offline, read-only replay of DSH v4 logs. No prompts, paths or identifiers in reports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DshCompact, dshItems } from "../dist/adapters/dsh.js";
import { LiveCompactEngine } from "../dist/core/engine.js";
import { finishedToolRounds, isToolFailure } from "../dist/core/plan.js";
import { schedule } from "../dist/core/continuity.js";

const root = process.argv[2] || join(process.env.DSH_HOME || join(homedir(), ".dsh"), "sessions");
// Replay the full prefix to warm up cooldown, replacements and usage before counting a holdout.
const since = process.env.SINCE ? Date.parse(process.env.SINCE) : -Infinity;
const until = process.env.UNTIL ? Date.parse(process.env.UNTIL) : Infinity;
const match = process.env.MATCH_COUNTS?.split(",").map(Number);
const windows = [0, ...(process.env.WINDOWS || "512000,256000").split(",").map(Number)];
assert.ok(since < until && until > 0 && windows.slice(1).every(n => Number.isSafeInteger(n) && n > 0));
const tmp = mkdtempSync(join(tmpdir(), "compact-replay-"));
const cardTokens = text => Math.ceil(text.length / 4) + 8;
const size = s => Math.ceil((s?.length || 0) / 4);
function price(m) {
  if (m.role === "system") {
    const s = m.content.map(b => b.text?.trim() || "").filter(Boolean).join("\n\n");
    return s ? size(s) + 4 : 0;
  }
  return m.content.reduce((sum,b) => sum + 4 + (b.type === "tool-call" ? size(b.name) + size(b.arguments) :
    ["text","reasoning"].includes(b.type) ? size(b.text) : size(JSON.stringify(b))), 4);
}
function node(seq, message) {
  const tokens = price(message);
  return {message, seq, tokens, heuristicTokens: tokens};
}
function chat(m) {
  const calls = m.content.filter(b => b.type === "tool-call").map(b => ({
    id:b.id, type:"function", function:{name:b.name, arguments:b.arguments},
  }));
  const blocks = m.content.filter(b => !["tool-call","reasoning"].includes(b.type));
  const content = blocks.some(b => b.type !== "text") ? blocks.map(b => ({type:b.type,text:b.text})) :
    blocks.map(b => b.text).join("\n");
  return {role:m.role, content: m.isError && typeof content === "string" ? "[exit code: 1]\n" + content : content, ...(calls.length ? {tool_calls:calls} : {}),
    ...(m.toolCallId ? {tool_call_id:m.toolCallId} : {})};
}
function summary() {
  return {steps:0,batches:0,cards:0,saved:0,consecutive:0,peak:0,aboveWindow:0,exposure:0};
}
function track(stats, n, saved, total, window, previous, count) {
  if (!count) return;
  stats.steps++;
  stats.cards += n;
  stats.saved += saved;
  stats.exposure += total;
  stats.peak = Math.max(stats.peak,total);
  if (total > window) stats.aboveWindow++;
  if (n) {
    stats.batches++;
    if (previous) stats.consecutive++;
  }
}
function replay(events, pluginBatches, index, window, main = false) {
  const dir = join(tmp, String(index), String(window), main ? "main" : "dsh");
  const options = { shadowDir: dir, predictive: process.env.PREDICTIVE !== "0" };
  const dsh = new DshCompact(options);
  const engine = main && new LiveCompactEngine(options, {});
  const stats = summary(), old = summary();
  const surface = [];
  let route = events.find(e => e.type === "request/context")?.data;
  let capacity = window || route?.contextWindow, header = 0, baseline = 0, original = 0, oldSaved = 0, saved = 0;
  let elapsed = Infinity, highWater = false, oldCount = 0, oldDelta = 0, previous = false, previousOld = false;
  let serial = -1, verified = 0, replies = 0, example;
  let minGap = Infinity, minTail = Infinity;
  const volumes = [];
  let diagnosticHits = 0;
  for (const [position, e] of events.entries()) {
    const {type, data:d, seq, surfaceOp:op} = e;
    if (type === "request/context") {
      route = d;
      capacity = window || d.contextWindow;
    } else if (type === "request/header") {
      header = d.header?.tools?.length ? size(JSON.stringify(d.header.tools)) + 4 : 0;
    } else if (type === "user/message" && op?.op === "replace") {
      // A multi-card summary prices the whole batch. Only the adjacent
      // metering event describes this particular surface replacement.
      const meter = events[position - 1];
      assert.ok(pluginBatches.has(d.source.compactionId));
      assert.ok(meter.type === "compaction/summary" || meter.type === "compaction/prune");
      assert.ok(e.sourceEventSeqs.includes(meter.seq));
      const cut = meter.data;
      assert.deepEqual(cut.shadowedRange, { start: op.startSeq, end: op.endSeq });
      const delta = cut.shadowedTokenCount - price(d);
      oldSaved += delta;
      oldDelta += delta;
      volumes.push(cut.shadowedTokenCount);
      oldCount++;
    } else if (op) {
      const m = type === "user/message" ? d : d.message;
      const entry = node(seq,m);
      if (op === "append") surface.push(entry);
      else {
        assert.ok(type === "system/message" && op.startSeq === op.endSeq);
        const i = surface.findIndex(n => n.seq === op.startSeq);
        assert.ok(i >= 0);
        original -= surface[i].tokens;
        surface[i] = entry;
      }
      original += entry.tokens;
      if (type === "assistant/message") {
        replies++;
        elapsed++;
        const u = d.usage;
        // Remove the observed plugin's effect from the usage anchor before applying our own.
        baseline = u ? Math.max(0, u.inputTokens + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0) +
          u.outputTokens + oldSaved - original - header) : 0;
      }
    } else if (type === "step/start") {
      if (!capacity) continue;
      const count = e.time > since;
      const raw = original + header + baseline;
      track(old, oldCount, oldDelta, raw - oldSaved, capacity, previousOld, count);
      previousOld = !!oldCount;
      oldCount = oldDelta = 0;
      const messages = surface.map(n => n.message);
      if (engine) {
        const out = engine.processRequest({messages:messages.map(chat)}, {
          protocol:"chat", sessionHint:"replay", contextWindow:capacity,
        });
        track(stats, out.newCuts, out.savedTokens - saved, out.totalTokensAfter, capacity, previous, count);
        saved = out.savedTokens;
        previous = !!out.newCuts;
        continue;
      }
      const total = raw - saved;
      const cuts = dsh.prepareBatch("replay", route, messages, surface, total, cardTokens,
        {contextWindow:capacity, elapsed, highWater, prices:null});
      const delta = cuts.reduce((sum,c) => sum + c.saved, 0);
      if (cuts.length) {
        const items = dshItems(messages,surface);
        const { policy } = schedule(dsh.config, total, capacity, elapsed, highWater, items, {recoverOverflow:true, modelWindow:dsh.config.adaptive});
        assert.ok(policy, "A committed cut must have a scheduling policy");
        const rounds = finishedToolRounds(items);
        const tail = rounds.at(-policy.keep).start;
        if (count) {
          minGap = Math.min(minGap, elapsed);
          const last = items.findIndex(it => it.wireIndex === cuts.at(-1).shadowedSeqs.at(-1));
          minTail = Math.min(minTail, rounds.filter(r => r.start > last).length);
        }
        assert.ok(delta >= policy.minimum);
        for (const cut of cuts) {
          const indices = cut.shadowedSeqs.map(s => surface.findIndex(n => n.seq === s));
          assert.ok(indices.every((i,k) => i >= 0 && i === indices[0]+k));
          const selected = surface.slice(indices[0],indices.at(-1)+1);
          const start = items.findIndex(it => it.wireIndex === selected[0].seq);
          assert.ok(start >= 0 && start + selected.length <= tail);
          const selectedItems = items.slice(start, start + selected.length);
          assert.ok(selectedItems.every((it,i) => {
            return it.wireIndex === selected[i].seq && ["assistant","tool"].includes(it.role) && !it.isError &&
              !it.toolCalls.some(c => /edit|write|patch|agent|send_message|recall/i.test(c.name));
          }));
          // Verify each matched line in its own source context, independently of
          // the card builder. Avoid including any source text in assertion output.
          for (const it of selectedItems) {
            if (it.role !== "tool") continue;
            assert.ok(!isToolFailure(it.text, it.isError));
            const lines = it.text.split("\n");
            for (const [i,line] of lines.entries()) {
              if (!/\b(?:(?<!\b0 )fail(?:ed)?\b|[a-z]*error:)/i.test(line)) continue;
              const context = lines.slice(Math.max(0,i-2),i+3).map(s => "│ " + s).join("\n");
              assert.ok(cut.text.includes(context), "Missing verbatim diagnostic context");
              if (count) diagnosticHits++;
            }
          }
          const sample = selected.find(n => n.message.role === "tool" && n.message.content[0]?.text?.trim())?.message.content[0].text;
          if (sample) {
            const lines = sample.split("\n").filter(l => l.trim());
            const pattern = lines[Math.floor(lines.length / 2)]?.slice(0,64);
            assert.ok(pattern);
            const originalText = dsh.recall("replay",{ref_id:cut.refId,pattern,limit:1});
            assert.ok(originalText.includes(pattern));
            if (count) verified++;
          }
          surface.splice(indices[0], indices.length, node(serial--, {
            role:"user", source:{kind:"compact-checkpoint"}, content:[{type:"text",text:cut.text}],
          }));
        }
        elapsed = 0;
        highWater = policy.high;
      }
      saved += delta;
      track(stats, cuts.length, delta, raw - saved, capacity, previous, count);
      previous = !!cuts.length;
      if (count && match && volumes.slice(-match.length).join() === match.join() && !example)
        example = {replies, old:{...old}, next:{...stats}, original:raw};
    }
  }
  return {old, stats, verified, example, minGap, minTail, diagnosticHits};
}
function merge(sum,s) {
  for (const k of Object.keys(sum)) sum[k] = k === "peak" ? Math.max(sum[k],s[k]) : sum[k]+s[k];
}
const rows = windows.map(window => ({window:window || "recorded", stats:summary(), verified:0, diagnosticHits:0, minGap:Infinity, minTail:Infinity}));
const old = summary(), main = summary(), capacities = new Set();
let sessions = 0, example, skipped = 0;
try {
  for (const path of readdirSync(root,{recursive:true}).sort()) {
    if (!path.endsWith("session.v4.jsonl.zstd")) continue;
    const raw = execFileSync("zstd",["-dcq","--",join(root,path)],{encoding:"utf8",maxBuffer:256*1024*1024});
    const log = raw.trim().split("\n").map(line => JSON.parse(line));
    const events = log.filter(e => e.time <= until);
    // UNTIL can fall between the first checkpoint and its closing summary.
    const summaries = log.filter(e => e.type === "compaction/summary");
    const pluginBatches = new Set(summaries.filter(e => e.data.provider === "dsh-live-compact-pro")
      .map(e => e.data.compactionId));
    if (!summaries.some(e => e.time <= until && e.data.provider === "dsh-live-compact-pro")) continue;
    if (summaries.some(e => e.time <= until && e.data.provider !== "dsh-live-compact-pro")) { skipped++; continue; }
    for (const e of events) if (e.type === "request/context") capacities.add(e.data.contextWindow);
    if (!events.some(e => e.type === "step/start" && e.time > since)) continue;
    sessions++;
    for (const [i,w] of windows.entries()) {
      const result = replay(events,pluginBatches,sessions,w);
      if (!i) {
        merge(old,result.old);
        if (result.example) example = result.example;
      }
      merge(rows[i].stats,result.stats);
      rows[i].verified += result.verified;
      rows[i].diagnosticHits += result.diagnosticHits;
      rows[i].minGap = Math.min(rows[i].minGap, result.minGap);
      rows[i].minTail = Math.min(rows[i].minTail, result.minTail);
    }
    if (process.env.MAIN === "1") merge(main,replay(events,pluginBatches,sessions,0,true).stats);
  }
  assert.ok(sessions > 0);
  console.log(JSON.stringify({predictive:process.env.PREDICTIVE !== "0",sessions,skipped,capacities:[...capacities],old,rows,example,
    chatProjection:main.steps ? main : undefined},null,2));
} finally { rmSync(tmp,{recursive:true,force:true}); }
