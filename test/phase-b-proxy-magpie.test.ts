import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { onRequest } from "../src/adapters/magpie.hooks.js";
import { LiveCompactEngine } from "../src/core/engine.js";
import { CHECKPOINT_MARK } from "../src/core/plan.js";
import { sanitizeSessionId } from "../src/core/shadow.js";
import type { UsageObservation } from "../src/core/types.js";
import { createLiveCompactProxy } from "../src/proxy/server.js";

function compactOptions(t: TestContext) {
  const root = join(process.cwd(), "test-results");
  mkdirSync(root, { recursive: true });
  const shadowDir = mkdtempSync(join(root, "phase-b-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  return {
    shadowDir,
    enabled: true,
    agents: [],
    continuity: false,
    minTokens: 100,
    chunkMin: 200,
    keepRounds: 3,
    engine: "local",
  };
}

function codexBody() {
  const input: Record<string, unknown>[] = [
    { type: "message", role: "user", content: "Inspect logs." },
  ];
  for (let round = 0; round < 4; round += 1) {
    const callId = `call_${round}`;
    input.push(
      { type: "function_call", call_id: callId, name: "read_logs", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: callId,
        output: Array.from({ length: 150 }, (_, line) => `round ${round} log line ${line}`).join("\n"),
      },
    );
  }
  input.push({ type: "message", role: "assistant", content: "Logs inspected." });
  return { model: "gpt-test", input };
}

async function withProxy(
  t: TestContext,
  upstreamHandler: RequestListener,
  run: (proxy: ReturnType<typeof createLiveCompactProxy>, origin: string) => Promise<void>,
) {
  const options = compactOptions(t);
  const upstream = createServer(upstreamHandler);
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = upstream.address();
    assert.ok(address && typeof address === "object");
    const proxy = createLiveCompactProxy({
      port: 0,
      upstream: `http://127.0.0.1:${address.port}`,
      compactOptions: options,
    });
    const { host, port } = await proxy.listen();
    try {
      await run(proxy, `http://${host}:${port}`);
    } finally {
      await proxy.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

function post(origin: string, path: string, body: unknown) {
  return fetch(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-id": "phase-b" },
    body: JSON.stringify(body),
  });
}

const sseCases = [
  {
    name: "Anthropic aggregates message_start and cumulative message_delta usage once",
    path: "/v1/messages",
    body: { model: "claude-test", messages: [] },
    events: [
      { type: "message_start", message: { usage: {
        input_tokens: 50, cache_read_input_tokens: 80, cache_creation_input_tokens: 20, output_tokens: 1,
      } } },
      { type: "message_delta", usage: { output_tokens: 9 } },
      { type: "message_delta", usage: { output_tokens: 15 } },
    ],
    expected: {
      protocol: "anthropic", agent: "claude", inputTokens: 150,
      outputTokens: 15, cacheReadTokens: 80, cacheWriteTokens: 20,
    },
  },
  {
    name: "OpenAI Responses records response.completed usage once",
    path: "/v1/responses",
    body: { model: "gpt-test", input: [] },
    events: [
      { type: "response.created", response: { usage: null } },
      { type: "response.completed", response: { usage: {
        input_tokens: 120, input_tokens_details: { cached_tokens: 70 }, output_tokens: 18,
      } } },
    ],
    expected: {
      protocol: "responses", agent: "codex", inputTokens: 120,
      outputTokens: 18, cacheReadTokens: 70, cacheWriteTokens: 0,
    },
  },
  {
    name: "Gemini keeps the maximum usage counts across repeated chunks",
    path: "/v1beta/models/gemini-test:streamGenerateContent",
    body: { model: "gemini-test", contents: [] },
    events: [
      { usageMetadata: { promptTokenCount: 90, cachedContentTokenCount: 60, candidatesTokenCount: 5 } },
      { usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 12 } },
      { usageMetadata: { candidatesTokenCount: 0 } },
    ],
    expected: {
      protocol: "gemini", agent: "agy", inputTokens: 90,
      outputTokens: 12, cacheReadTokens: 60, cacheWriteTokens: 0,
    },
  },
] as const;

for (const { name, path, body, events, expected } of sseCases) {
  it(name, async (t) => {
    const frames = events.map((event) => {
      const eventLine = "type" in event ? `event: ${event.type}\r\n` : "";
      return `${eventLine}data: ${JSON.stringify(event)}`;
    });
    const wireBody = frames.join("\r\n\r\n");
    const split = frames[0]!.length + 10;
    let endUpstream: (() => void) | undefined;
    await withProxy(t, (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      endUpstream = () => res.end(wireBody.slice(split));
      res.write(wireBody.slice(0, split));
    }, async (proxy, origin) => {
      const store = proxy.engine.store;
      const recordUsage = t.mock.method(store, "recordUsage");
      let response: Response;
      try {
        response = await post(origin, path, body);
        assert.equal(recordUsage.mock.callCount(), 0);
      } finally {
        endUpstream?.();
      }
      assert.equal(response.status, 200);
      assert.equal(await response.text(), wireBody);
      const observation: UsageObservation = {
        ...expected,
        sessionKey: `${expected.protocol}:phase-b`,
        model: body.model,
      };
      assert.deepEqual(recordUsage.mock.calls.map((call) => call.arguments), [[observation]]);
      const stats = store.readStats();
      assert.equal(stats.totalInputTokens, expected.inputTokens);
      assert.equal(stats.totalCacheReadTokens, expected.cacheReadTokens);
      assert.equal(stats.totalCacheWriteTokens, expected.cacheWriteTokens);
    });
  });
}

it("reports compaction, replay, skipping, and passthrough in proxy headers", async (t) => {
  const forwarded: string[] = [];
  await withProxy(t, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded.push(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  }, async (proxy, origin) => {
    const body = codexBody();
    const path = "/v1/responses";
    const first = await post(origin, path, body);
    assert.equal(first.status, 200);
    await first.text();
    assert.equal(first.headers.get("x-live-compact-status"), "compacted");
    const saved = first.headers.get("x-live-compact-saved");
    assert.match(saved ?? "", /^[1-9]\d*$/);
    assert.equal(Number(saved), proxy.engine.store.readStats().totalSavedTokens);
    assert.equal(first.headers.get("x-live-compact-cuts"), "1/0");
    assert.ok(forwarded[0]?.includes(CHECKPOINT_MARK));

    const replay = await post(origin, path, body);
    assert.equal(replay.status, 200);
    await replay.text();
    assert.equal(replay.headers.get("x-live-compact-status"), "replayed");
    assert.equal(replay.headers.get("x-live-compact-saved"), saved);
    assert.equal(replay.headers.get("x-live-compact-cuts"), "0/1");
    assert.equal(forwarded[1], forwarded[0]);

    const skippedBody = { ...body, previous_response_id: "resp_1" };
    const skipped = await post(origin, path, skippedBody);
    assert.equal(skipped.status, 200);
    await skipped.text();
    assert.equal(skipped.headers.get("x-live-compact-status"), "skipped:stateful-previous-response-id");
    assert.equal(skipped.headers.get("x-live-compact-saved"), "0");
    assert.equal(skipped.headers.get("x-live-compact-cuts"), "0/0");
    assert.deepEqual(JSON.parse(forwarded[2]!), skippedBody);

    const passthrough = await fetch(origin + path, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "uninspected body",
    });
    assert.equal(passthrough.status, 200);
    await passthrough.text();
    assert.equal(passthrough.headers.get("x-live-compact-status"), "passthrough");
    assert.equal(passthrough.headers.get("x-live-compact-saved"), "0");
    assert.equal(passthrough.headers.get("x-live-compact-cuts"), "0/0");
    assert.equal(forwarded[3], "uninspected body");
  });
});

it("Magpie filters Claude without changing the caller body and compacts Codex", async (t) => {
  const options = { ...compactOptions(t), agents: ["codex"] };
  const body = codexBody();
  const original = structuredClone(body);
  const report = t.mock.fn<(code: string, bytes?: number) => void>();
  const ctx = { protocol: "responses", session: "magpie-phase-b", options, report };

  assert.equal(await onRequest(body, { ...ctx, agent: "claude" }), undefined);
  assert.deepEqual(report.mock.calls.map((call) => call.arguments), [["skipped", 0]]);
  assert.deepEqual(body, original);

  const result = await onRequest(body, { ...ctx, agent: "codex" });
  assert.ok(result);
  assert.ok(JSON.stringify(result.input).includes(CHECKPOINT_MARK));
  assert.deepEqual(body, original);
  const [code, bytes] = report.mock.calls[1]!.arguments;
  assert.equal(code, "ready");
  assert.ok(typeof bytes === "number" && bytes > 0);
});

it("recovers from malformed ledger files and filters malformed cuts before replay", (t) => {
  const engine = new LiveCompactEngine(compactOptions(t));
  const body = codexBody();
  const meta = { protocol: "responses", agent: "codex", sessionHint: "broken-ledger" } as const;
  const sessionKey = "responses:broken-ledger";
  mkdirSync(engine.store.ledgerRoot, { recursive: true });
  const path = join(engine.store.ledgerRoot, `${sanitizeSessionId(sessionKey)}.json`);
  writeFileSync(path, "{ broken json", { mode: 0o600 });
  assert.deepEqual(engine.store.readLedger(sessionKey, meta.protocol).cuts, []);
  const first = engine.processRequest(body, meta);
  assert.equal(first.newCuts, 1);

  const ledger = engine.store.readLedger(sessionKey, meta.protocol);
  const [cut] = ledger.cuts;
  assert.ok(cut);
  writeFileSync(path, JSON.stringify({ ...ledger, cuts: [
    null,
    { ...cut, spanHash: 42 },
    { ...cut, prevAnchorHash: null },
    { ...cut, cardText: [] },
    { ...cut, spanLength: 0 },
    { ...cut, spanLength: 1.5 },
    cut,
  ] }));
  assert.deepEqual(engine.store.readLedger(sessionKey, meta.protocol).cuts, [cut]);
  writeFileSync(join(engine.store.ledgerRoot, "invalid.json"), '{"version":1,"cuts":[]}');
  assert.deepEqual(engine.store.listLedgers(), [ledger]);
  const replay = engine.processRequest(body, meta);
  assert.equal(replay.newCuts, 0);
  assert.equal(replay.replayedCuts, 1);
  assert.deepEqual(replay.body, first.body);
});

it("recovers from corrupted stats files and keeps valid legacy counters", (t) => {
  const options = compactOptions(t);
  const { store } = new LiveCompactEngine(options);
  const path = join(options.shadowDir, "stats.json");
  const request = { agent: "codex", modified: true, newCuts: 1, replayedCuts: 0, savedTokens: 50 };
  writeFileSync(path, "{ broken json", { mode: 0o600 });
  assert.equal(store.readStats().totalRequests, 0);
  store.recordRequestStats(request);
  assert.equal(store.readStats().totalRequests, 1);

  writeFileSync(path, JSON.stringify({
    totalRequests: 4,
    totalSavedTokens: "invalid",
    byAgent: { codex: { requests: 3, savedTokens: null }, broken: null },
  }));
  store.recordRequestStats(request);
  store.recordUsage({ sessionKey: "responses:stats", protocol: "responses", agent: "codex", inputTokens: 80 });
  const stats = store.readStats();
  assert.equal(stats.totalRequests, 5);
  assert.equal(stats.totalSavedTokens, 50);
  assert.equal(stats.totalInputTokens, 80);
  assert.deepEqual(stats.byAgent, {
    codex: { requests: 4, cuts: 1, savedTokens: 50, inputTokens: 80, cacheReadTokens: 0 },
  });
});

it("records final Responses usage even when the client disconnects before SSE EOF", async (t) => {
  await withProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"response.completed","response":{"usage":{"input_tokens":121,"input_tokens_details":{"cached_tokens":80},"output_tokens":7}}}\n\n');
    // Leave the upstream open until the proxy cancels the reader.
  }, async (proxy, origin) => {
    const store = proxy.engine.store;
    const response = await post(origin, "/v1/responses", { model: "gpt-test", input: [] });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    for (let i = 0; i < 100 && !store.readStats().totalInputTokens; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(store.readStats().totalInputTokens, 121);
    assert.equal(store.readStats().totalCacheReadTokens, 80);
  });
});

it("reports inspection failures by stage without changing encoded bytes or persisting input", async t => {
  const seen: Array<[string | undefined, Buffer]> = [];
  await withProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push([req.headers["content-encoding"], Buffer.concat(chunks)]);
    res.end("ok");
  }, async (proxy, origin) => {
    const { gzipSync, brotliCompressSync, deflateSync, zstdCompressSync } = await import("node:zlib");
    const send = async (data: Buffer, encoding: string, expected: string) => {
      const r = await fetch(origin + "/v1/responses", {method: "POST", body: new Uint8Array(data),
        headers: {"content-type":"application/json", "content-encoding": encoding}});
      assert.equal(await r.text(), "ok");
      assert.equal(r.headers.get("x-live-compact-status"), expected);
      assert.deepEqual(seen.at(-1), [encoding, data]);
    };
    const valid = Buffer.from('{"input":[]}');
    for (const [encoding, data] of [
      ["gzip", gzipSync(valid)], ["br", brotliCompressSync(valid)],
      ["deflate", deflateSync(valid)], ["zstd", zstdCompressSync(valid)],
    ] as const) await send(data, encoding, "skipped:too-short");
    await send(Buffer.from("secret"), "gzip", "inspection-failed:decode");
    await send(gzipSync("secret"), "gzip", "inspection-failed:parse");
    t.mock.method(proxy.engine, "processRequest", () => { throw Error("secret"); });
    await send(gzipSync(valid), "gzip", "inspection-failed:engine");
    const stats = proxy.engine.store.readStats();
    assert.equal(stats.totalRequests, 7);
    assert.doesNotMatch(JSON.stringify(stats), /secret/);
    assert.deepEqual(Object.values(stats.diagnostics!)[0], {
      "too-short": 4, "inspection-decode": 1, "inspection-parse": 1, "inspection-engine": 1,
    });
  });
});

it("forwards JSON before EOF and skips usage capture above the buffer limit", {timeout: 10000}, async t => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const prefix = '{"usage":{"input_tokens":100},"data":"';
  const rest = "x".repeat(5 * 1024 * 1024) + '"}';
  await withProxy(t, async (req, res) => {
    req.resume();
    res.writeHead(200, {"content-type":"application/json"});
    res.write(prefix);
    await gate;
    res.end(rest);
  }, async (proxy, origin) => {
    const release = setTimeout(finish, 3000);
    try {
      const r = await post(origin, "/v1/responses", {input: []});
      const reader = r.body!.getReader();
      const first = await reader.read();
      assert.equal(new TextDecoder().decode(first.value), prefix);
      finish();
      const chunks = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(next.value);
      }
      assert.equal(Buffer.concat(chunks).toString(), rest);
      assert.equal(proxy.engine.store.readStats().totalInputTokens, 0);
    } finally {
      clearTimeout(release);
      finish();
    }
  });
});

it("keeps forwarding and reports dropped statistics on a storage failure", async t => {
  await withProxy(t, (req, res) => {
    req.resume();
    res.end("ok");
  }, async (proxy, origin) => {
    const warn = t.mock.method(console, "warn", () => {});
    mkdirSync(join(proxy.engine.store.rootDir, "stats.json"));
    const r = await post(origin, "/v1/responses", {input: []});
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "ok");
    assert.equal(warn.mock.callCount(), 1);
    const health = await (await fetch(origin + "/_live_compact/health")).json() as {statsWriter: unknown};
    assert.deepEqual(health.statsWriter, {pending: 0, dropped: 1});
  });
});

it("discards oversized SSE lines only from usage capture and reads the next event", async t => {
  const huge = 'data: {"usage":{"input_tokens":1234},"padding":"' + "a".repeat(5 * 1024 * 1024) + '"}\n\n';
  const final = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":2}}}\n\n';
  await withProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, {"content-type": "text/event-stream"});
    res.write(huge);
    res.end(final);
  }, async (proxy, origin) => {
    const r = await post(origin, "/v1/responses", {input: []});
    assert.equal((await r.text()).length, huge.length + final.length);
    assert.equal(proxy.engine.store.readStats().totalInputTokens, 7);
  });
});
