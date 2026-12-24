// Loopback only. No client configuration, user history or paid requests.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { ShadowStore } from "../dist/core/shadow.js";
import { createLiveCompactProxy } from "../dist/proxy/server.js";

const root = mkdtempSync(join(tmpdir(), "lc-bench-"));
const response = Buffer.alloc(5 * 1024 * 1024, 65);
const server = createServer(async (req, res) => {
  for await (const chunk of req) { /* drain */ }
  res.end(response);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const proxy = createLiveCompactProxy({ port: 0, upstream: "http://127.0.0.1:" + server.address().port,
  compactOptions: { shadowDir: root, engine: "local", shadowMaxMb: 16 } });
async function sample(label, n, concurrency, fn) {
  const times = [];
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  for (let i = 0; i < n; i += concurrency) {
    await Promise.all(Array.from({ length: concurrency }, async (_, j) => {
      const start = performance.now();
      await fn(i + j);
      times.push(performance.now() - start);
    }));
  }
  delay.disable();
  times.sort((a, b) => a - b);
  const p = q => +times[Math.ceil(n * q) - 1].toFixed(2);
  console.log(JSON.stringify({ label, n, concurrency, p50Ms: p(.5), p95Ms: p(.95),
    maxLoopDelayMs: delay.max ? +(delay.max / 1e6).toFixed(2) : null,
    processPeakRSSMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
}
try {
  const { port } = await proxy.listen();
  const body = gzipSync(JSON.stringify({ input: [], padding: "a".repeat(1024 * 1024) }));
  const request = async () => {
    const r = await fetch("http://127.0.0.1:" + port + "/v1/responses", { method: "POST",
      headers: { "content-encoding": "gzip", "content-type": "application/json" }, body });
    let size = 0;
    for await (const chunk of r.body) size += chunk.length;
    if (!r.ok || size !== response.length) throw Error("Bad response");
  };
  await request();
  for (const concurrency of [1, 4]) await sample("proxy", 24, concurrency, request);
  for (const files of [0, 1024]) {
    const dir = join(root, "quota-" + files);
    const store = new ShadowStore(dir, 16 * 1024 * 1024);
    const folder = join(store.shadowRoot, "a".repeat(24));
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < files; i++) writeFileSync(join(folder, i + ".txt"), Buffer.alloc(15 * 1024));
    await sample("backup-" + files, 32, 1, i => {
      if (!store.writeBackup("bench", String(i), "x".repeat(1024)).ok) throw Error("Backup failed");
    });
  }
} finally {
  await proxy.close();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
