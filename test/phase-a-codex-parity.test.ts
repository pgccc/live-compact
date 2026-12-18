import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { resolveConfig } from "../src/core/config.js";
import { LiveCompactEngine } from "../src/core/engine.js";
import { CHECKPOINT_MARK, finishedToolRounds } from "../src/core/plan.js";
import { responsesAdapter } from "../src/protocols/responses.js";
import { createLiveCompactProxy } from "../src/proxy/server.js";

function compactOptions(t: TestContext) {
  const shadowDir = mkdtempSync(join(tmpdir(), "live-compact-phase-a-"));
  t.after(() => rmSync(shadowDir, { recursive: true, force: true }));
  return {
    shadowDir,
    enabled: true,
    agents: [],
    continuity: false,
    minTokens: 100,
    chunkMin: 200,
    chunkMax: 32_000,
    pointerTokens: 32_000,
    keepRounds: 3,
    engine: "local",
  };
}

function codexBody(rounds: number) {
  const input: Array<Record<string, unknown>> = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect logs." }] },
  ];
  for (let round = 0; round < rounds; round += 1) {
    input.push({
      type: "reasoning",
      id: `rs_${round}`,
      encrypted_content: `encrypted_${round}`,
      summary: [{ type: "summary_text", text: `Reasoning for round ${round}` }],
    });
    for (const part of ["a", "b"]) {
      input.push({
        type: "custom_tool_call",
        call_id: `call_${round}_${part}`,
        name: "exec_command",
        input: JSON.stringify({ cmd: `cat round-${round}-${part}.log` }),
      });
    }
    // Results can arrive in the opposite order from the calls.
    for (const part of ["b", "a"]) {
      input.push({
        type: "custom_tool_call_output",
        call_id: `call_${round}_${part}`,
        output: Array.from({ length: 100 }, (_, i) => `round ${round} part ${part} log line ${i}`).join("\n"),
      });
    }
  }
  return { model: "gpt-5.4", instructions: "Inspect the tool evidence.", stream: true, input };
}

function assertCompactedRounds(input: unknown, originalInput: ReturnType<typeof codexBody>["input"]) {
  assert.ok(Array.isArray(input));
  assert.equal(input.length, 17);
  assert.deepEqual(input[0], originalInput[0]);
  assert.ok(JSON.stringify(input[1]).includes(CHECKPOINT_MARK));
  assert.equal(input[1]?.type, "message");
  // The only remaining reasoning, calls, and outputs are the complete final three rounds.
  assert.equal(JSON.stringify(input.slice(2)), JSON.stringify(originalInput.slice(-15)));
}

it("cuts both older parallel Responses rounds and keeps the last three verbatim", (t) => {
  const body = codexBody(5);
  const { items } = responsesAdapter.parse(body);
  assert.deepEqual(
    finishedToolRounds(items).map(({ start, end, toolNames }) => ({ start, end, toolNames })),
    Array.from({ length: 5 }, (_, i) => ({
      start: 1 + i * 5, end: 5 + i * 5, toolNames: ["exec_command", "exec_command"],
    })),
  );
  assert.equal(finishedToolRounds(items.slice(0, -1)).length, 4);

  const engine = new LiveCompactEngine(compactOptions(t));
  const outcome = engine.processRequest(body, { protocol: "responses", agent: "codex" });
  assert.equal(outcome.modified, true);
  assert.equal(outcome.newCuts, 1);
  assertCompactedRounds(outcome.body.input, body.input);
});

it("glues reasoning to assistant messages and calls, leaving user and end boundaries balanced", () => {
  const { input } = codexBody(1);
  const reasoning = input[1]!;
  const user = input[0]!;
  const assistant = { type: "message", role: "assistant", content: "Working on it." };
  const { items } = responsesAdapter.parse({ input: [reasoning, user, reasoning, assistant, reasoning] });
  assert.deepEqual(items.map(({ balancedBefore, balancedAfter }) => [balancedBefore, balancedAfter]), [
    [true, true], [true, true], [true, false], [false, true], [true, true],
  ]);
});

it("includes the leading reasoning in an isolated oversized parallel round cut", (t) => {
  const body = codexBody(4);
  const engine = new LiveCompactEngine({ ...compactOptions(t), pointerTokens: 300 });
  const outcome = engine.processRequest(body, { protocol: "responses", agent: "codex" });
  assert.equal(outcome.modified, true);
  assertCompactedRounds(outcome.body.input, body.input);
  const ledger = engine.store.readLedger(outcome.sessionKey, "responses");
  assert.equal(ledger.cuts[0]?.pointerOnly, true);
  assert.equal(ledger.cuts[0]?.spanLength, 5);
});

it("filters agents case-insensitively before replaying an existing cut", (t) => {
  const engine = new LiveCompactEngine({ ...compactOptions(t), agents: ["codex"] });
  const body = codexBody(5);
  const meta = { protocol: "responses", sessionHint: "shared-session" } as const;

  assert.equal(engine.processRequest(body, { ...meta, agent: "Codex" }).modified, true);
  for (const agent of ["claude", undefined]) {
    const skipped = engine.processRequest(body, { ...meta, agent });
    assert.equal(skipped.modified, false);
    assert.equal(skipped.skippedReason, "agent-filtered");
    assert.equal(skipped.replayedCuts, 0);
    assert.equal(skipped.body, body);
  }
  const env = { LIVE_COMPACT_AGENTS: " Codex, CLAUDE, ," };
  assert.deepEqual(resolveConfig({}, env).agents, ["codex", "claude"]);
  assert.deepEqual(resolveConfig({ agents: [] }, env).agents, []);
});

it("records the suffix after the first new cut and zero rewrite tokens on replay", (t) => {
  const options = compactOptions(t);
  const engine = new LiveCompactEngine(options);
  // Exercise a stats file written before these metrics existed.
  const { totalRewriteTokens, totalCompactMs, ...legacyStats } = engine.store.readStats();
  assert.equal(totalRewriteTokens, 0);
  assert.equal(totalCompactMs, 0);
  writeFileSync(join(options.shadowDir, "stats.json"), JSON.stringify(legacyStats), { mode: 0o600 });
  assert.equal(engine.store.readStats().totalRewriteTokens, 0);
  assert.equal(engine.store.readStats().totalCompactMs, 0);

  const meta = { protocol: "responses", agent: "codex", sessionHint: "metrics" } as const;
  const short = engine.processRequest(codexBody(3), meta);
  const first = engine.processRequest(codexBody(4), meta);
  const body = codexBody(5);
  body.input.push({ type: "message", role: "assistant", content: "Still working." });
  const second = engine.processRequest(body, { ...meta, model: "tenant/another-model" });
  const replay = engine.processRequest(body, { ...meta, model: "replay-only" });
  assert.equal(short.rewriteTokens, 0);
  assert.equal(first.newCuts, 1);
  assert.equal(second.replayedCuts, 1);
  assert.equal(second.newCuts, 1);
  assert.equal(replay.replayedCuts, 2);
  assert.equal(replay.newCuts, 0);

  const suffixTokens = (request: typeof body, cutEnd: number) =>
    responsesAdapter.parse(request).items.slice(cutEnd + 1).reduce((sum, item) => sum + item.tokens, 0);
  assert.equal(first.rewriteTokens, suffixTokens(codexBody(4), 5));
  assert.equal(second.rewriteTokens, suffixTokens(body, 10));
  assert.equal(replay.rewriteTokens, 0);
  const outcomes = [short, first, second, replay];
  for (const { compactMs } of outcomes) assert.ok(Number.isFinite(compactMs) && compactMs > 0);

  const stats = engine.store.readStats();
  assert.equal(stats.totalRequests, 4);
  assert.equal(stats.modifiedRequests, 3);
  assert.equal(stats.totalBatches, 2);
  const cuts = engine.store.readLedger(first.sessionKey, "responses").cuts;
  assert.deepEqual(stats.byModel, {
    "gpt-5.4": { batches: 1, savedTokens: cuts[0]!.savedTokens },
    "another-model": { batches: 1, savedTokens: cuts[1]!.savedTokens },
  });
  assert.deepEqual(stats.compression, {
    batches: 2, originalTokens: cuts.reduce((sum, cut) => sum + cut.originalTokens, 0),
    savedTokens: cuts.reduce((sum, cut) => sum + cut.savedTokens, 0),
  });
  assert.equal(stats.totalRewriteTokens, outcomes.reduce((sum, outcome) => sum + outcome.rewriteTokens, 0));
  assert.equal(stats.totalCompactMs, outcomes.reduce((sum, outcome) => sum + outcome.compactMs, 0));
});

it("counts later checkpoints once in the rewritten suffix of a multi-cut request", (t) => {
  const body = codexBody(5);
  // The long-read fast path cuts the first round separately from the second.
  body.input[2]!.name = "read_file";
  const engine = new LiveCompactEngine({ ...compactOptions(t), maxCutsPerTurn: 2 });
  const outcome = engine.processRequest(body, { protocol: "responses", agent: "codex" });
  assert.equal(outcome.newCuts, 2);

  const ledger = engine.store.readLedger(outcome.sessionKey, "responses");
  const untouchedSuffixTokens = responsesAdapter.parse(body).items.slice(11)
    .reduce((sum, item) => sum + item.tokens, 0);
  assert.equal(outcome.rewriteTokens, ledger.cuts[1]!.cardTokens + untouchedSuffixTokens);
});

for (const [encoding, compress] of [
  ["gzip", gzipSync],
  ["zstd", zstdCompressSync],
  ["br", brotliCompressSync],
  ["deflate", deflateSync],
] as const) {
  it(`forwards modified ${encoding} POSTs as JSON and preserves unmodified wire bytes`, async (t) => {
    const received: Array<{ headers: IncomingHttpHeaders; body: Buffer }> = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const addr = upstream.address();
    assert.ok(addr && typeof addr !== "string");
    const proxy = createLiveCompactProxy({
      port: 0,
      upstream: `http://127.0.0.1:${addr.port}`,
      compactOptions: compactOptions(t),
    });
    const { host, port } = await proxy.listen();
    t.after(() => proxy.close());
    const post = async (body: Buffer, sessionId: string) => {
      const res = await fetch(`http://${host}:${port}/backend-api/codex/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-encoding": encoding,
          "accept-encoding": "identity",
          "user-agent": "codex-cli",
          "x-session-id": sessionId,
        },
        body: new Uint8Array(body),
      });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "data: [DONE]\n\n");
    };

    const large = codexBody(5);
    await post(compress(Buffer.from(JSON.stringify(large))), "modified");
    const modified = received[0]!;
    assert.equal(modified.headers["content-encoding"], undefined);
    assert.notEqual(modified.headers["accept-encoding"], "identity");
    assert.equal(Number(modified.headers["content-length"]), modified.body.length);
    assertCompactedRounds(JSON.parse(modified.body.toString("utf8")).input, large.input);

    const small = compress(Buffer.from(JSON.stringify(codexBody(3), null, 2)));
    await post(small, "unmodified");
    assert.ok(received[1]?.body.equals(small), "upstream must receive the original compressed bytes");
    assert.equal(received[1]?.headers["content-encoding"], encoding);
    assert.notEqual(received[1]?.headers["accept-encoding"], "identity");
    assert.equal(Number(received[1]?.headers["content-length"]), small.length);
    assert.equal(proxy.engine.store.readStats().totalRequests, 2);
    assert.equal(proxy.engine.store.readStats().modifiedRequests, 1);
  });
}

it("rejects a WebSocket upgrade with 426 and closes the socket", async (t) => {
  const proxy = createLiveCompactProxy({ port: 0, compactOptions: compactOptions(t) });
  const { host, port } = await proxy.listen();
  t.after(() => proxy.close());

  const reply = await new Promise<string>((resolve, reject) => {
    const socket = createConnection({ host, port }, () => {
      socket.write(
        `GET /backend-api/codex/responses HTTP/1.1\r\nHost: ${host}:${port}\r\n` +
        "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { data += chunk; });
    socket.once("error", reject);
    socket.once("end", () => resolve(data));
    socket.setTimeout(2000, () => socket.destroy(new Error("Upgrade socket did not close")));
  });
  assert.match(reply, /^HTTP\/1\.1 426 Upgrade Required\r\nConnection: close\r\n/i);
});
