import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  disableClient,
  enableClient,
  isSelfProxyUrl,
  listEnabledClients,
  readProxyConfig,
  redactUrlForDisplay,
  resolveClientPaths,
} from "../src/ops/clients.js";
import { buildRunLaunchSpec } from "../src/ops/runner.js";
import {
  buildLaunchdPlist,
  buildSystemdUnit,
  installService,
  resolveServicePaths,
  uninstallService,
} from "../src/ops/service.js";
import { createLiveCompactProxy } from "../src/proxy/server.js";
import { createServer } from "node:http";
import { LiveCompactEngine } from "../src/core/engine.js";
import { ShadowStore } from "../src/core/shadow.js";

function tempHome(t: TestContext): { homeDir: string; shadowDir: string } {
  const root = join(process.cwd(), "test-results");
  mkdirSync(root, { recursive: true });
  const base = mkdtempSync(join(root, "phase-e-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { homeDir: join(base, "home"), shadowDir: join(base, "shadow") };
}

describe("Deploy UX — enable / disable idempotency & two-tier rollback", () => {
  it("enables Claude idempotently (anti-self-loop) and restores exact bytes on disable", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const paths = resolveClientPaths({
      homeDir,
      shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });

    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    const origRaw = JSON.stringify(
      {
        theme: "dark",
        env: {
          ANTHROPIC_BASE_URL: "https://corp-gateway.example.com",
          ANTHROPIC_MODEL: "claude-sonnet-5-5",
        },
      },
      null,
      2,
    );
    writeFileSync(paths.claudeSettingsPath, origRaw);

    const first = enableClient("claude", paths, { port: 3426 });
    assert.equal(first.ok, true);
    assert.equal(first.mode, "enabled");
    assert.equal(first.detectedUpstream, "https://corp-gateway.example.com");

    const afterEnable = JSON.parse(readFileSync(paths.claudeSettingsPath, "utf8")) as {
      theme: string;
      env: Record<string, string>;
    };
    assert.equal(afterEnable.theme, "dark");
    assert.equal(afterEnable.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:3426");
    assert.equal(afterEnable.env.ANTHROPIC_MODEL, "claude-sonnet-5-5");

    // Re-running enable must NOT overwrite upstream with self-loop 127.0.0.1:3426!
    const second = enableClient("claude", paths, { port: 3426 });
    assert.equal(second.mode, "already-enabled");
    assert.equal(second.detectedUpstream, "https://corp-gateway.example.com");
    assert.equal(readProxyConfig(paths.proxyConfigPath).anthropicUpstream, "https://corp-gateway.example.com");

    // Unmodified since enable -> exact byte-for-byte restore
    const disabled = disableClient("claude", paths);
    assert.equal(disabled.ok, true);
    assert.equal(disabled.mode, "exact-restore");
    assert.equal(readFileSync(paths.claudeSettingsPath, "utf8"), origRaw);
    assert.deepEqual(listEnabledClients(paths), []);
  });

  it("surgically reverts Claude and Codex configs if user edited other fields after enable", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const paths = resolveClientPaths({
      homeDir,
      shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });

    // Claude surgical revert
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    writeFileSync(paths.claudeSettingsPath, JSON.stringify({ theme: "dark" }, null, 2));
    enableClient("claude", paths, { port: 3426 });

    const editedClaude = JSON.parse(readFileSync(paths.claudeSettingsPath, "utf8")) as Record<string, unknown>;
    editedClaude.theme = "light";
    writeFileSync(paths.claudeSettingsPath, JSON.stringify(editedClaude, null, 2));

    const claudeDisabled = disableClient("claude", paths);
    assert.equal(claudeDisabled.mode, "surgical-revert");
    const finalClaude = JSON.parse(readFileSync(paths.claudeSettingsPath, "utf8")) as Record<string, unknown>;
    assert.equal(finalClaude.theme, "light");
    assert.equal(finalClaude.env, undefined);

    // Codex surgical revert (preserving user's newer model change)
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    const origCodex = [
      'model = "gpt-example"',
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      "",
      "[mcp_servers]",
      "  [mcp_servers.other]",
      '    command = "echo"',
      "",
      "[model_providers]",
      "  [model_providers.magpie]",
      '    base_url = "http://127.0.0.1:3425/v1"',
      '    wire_api = "responses"',
      "",
    ].join("\n");
    writeFileSync(paths.codexConfigPath, origCodex);

    const enabledCodex = enableClient("codex", paths, { port: 3426 });
    assert.equal(enabledCodex.ok, true);
    assert.equal(enabledCodex.detectedUpstream, "http://127.0.0.1:3425");

    const codexDuring = readFileSync(paths.codexConfigPath, "utf8");
    assert.ok(codexDuring.includes('openai_base_url = "http://127.0.0.1:3426/backend-api/codex"'));
    assert.ok(codexDuring.includes('base_url = "http://127.0.0.1:3426/v1"'));
    assert.ok(codexDuring.includes("[mcp_servers.live_compact]"));

    // User changes model while enabled
    writeFileSync(paths.codexConfigPath, codexDuring.replace("gpt-example", "gpt-updated"));

    const codexDisabled = disableClient("codex", paths);
    assert.equal(codexDisabled.mode, "surgical-revert");
    const finalCodex = readFileSync(paths.codexConfigPath, "utf8");
    assert.ok(finalCodex.includes('model = "gpt-updated"'), "newer user edit must survive");
    assert.ok(finalCodex.includes('openai_base_url = "http://127.0.0.1:3425/backend-api/codex"'));
    assert.ok(finalCodex.includes('base_url = "http://127.0.0.1:3425/v1"'));
    assert.ok(!finalCodex.includes("[mcp_servers.live_compact]"));
    assert.ok(finalCodex.includes("[mcp_servers.other]"));
  });

  it("installs and cleanly removes decoupled AGY plugin bundle", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const paths = resolveClientPaths({
      homeDir,
      shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });

    const res = enableClient("agy", paths);
    assert.equal(res.ok, true);
    const hooks = JSON.parse(readFileSync(join(paths.agyPluginDir, "hooks.json"), "utf8"));
    const hookCmd = hooks["live-compact-ingress"].PostToolUse[0].hooks[0].command as string;
    assert.ok(hookCmd.includes("/opt/live-compact/dist/cli.js") && hookCmd.includes("agy-hook"));
    assert.ok(!hookCmd.includes("../dist"));

    const dis = disableClient("agy", paths);
    assert.equal(dis.ok, true);
    assert.equal(existsSync(paths.agyPluginDir), false);
  });

  it("detects self-proxy loopback URLs accurately", () => {
    assert.equal(isSelfProxyUrl("http://127.0.0.1:3426", 3426), true);
    assert.equal(isSelfProxyUrl("http://localhost:3426/backend-api/codex", 3426), true);
    assert.equal(isSelfProxyUrl("http://127.0.0.1:3425/v1", 3426), false);
    assert.equal(isSelfProxyUrl("https://api.anthropic.com", 3426), false);
  });
});

describe("Deploy UX — zero-config run wrapper & background service templates", () => {
  it("builds ephemeral run launch specs for claude, codex, and agy without touching real configs", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    writeFileSync(
      join(homeDir, ".codex", "config.toml"),
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:3425/v1"\n',
    );

    const claudeSpec = buildRunLaunchSpec(
      {
        client: "claude",
        clientArgs: ["-p", "hello"],
        cliEntryPath: "/opt/live-compact/dist/cli.js",
        nodePath: "/usr/local/bin/node",
        homeDir,
        shadowDir,
        env: { ANTHROPIC_BASE_URL: "https://custom.anthropic.test" },
      },
      "http://127.0.0.1:51234",
      51234,
    );
    t.after(() => {
      for (const f of claudeSpec.tempFiles) rmSync(f, { force: true });
    });
    assert.equal(claudeSpec.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:51234");
    assert.equal(claudeSpec.upstream.anthropicUpstream, "https://custom.anthropic.test");
    assert.equal(claudeSpec.args[0], "--mcp-config");
    assert.ok(claudeSpec.tempFiles.length === 1 && existsSync(claudeSpec.tempFiles[0]!));

    const codexSpec = buildRunLaunchSpec(
      {
        client: "codex",
        clientArgs: ["exec", "check tests"],
        cliEntryPath: "/opt/live-compact/dist/cli.js",
        nodePath: "/usr/local/bin/node",
        homeDir,
        shadowDir,
        env: {},
      },
      "http://127.0.0.1:51235",
      51235,
    );
    assert.equal(codexSpec.upstream.openaiUpstream, "http://127.0.0.1:3425");
    assert.ok(codexSpec.args.includes('openai_base_url="http://127.0.0.1:51235/backend-api/codex"'));
    assert.ok(codexSpec.args.includes('model_providers.magpie.base_url="http://127.0.0.1:51235/v1"'));
    assert.ok(codexSpec.args.some((a) => a.startsWith("mcp_servers.live_compact.command=")));

    const agySpec = buildRunLaunchSpec(
      {
        client: "agy",
        clientArgs: ["-p", "audit"],
        cliEntryPath: "/opt/live-compact/dist/cli.js",
        homeDir,
        shadowDir,
        env: {},
      },
      "http://127.0.0.1:51236",
      51236,
    );
    assert.equal(agySpec.env.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:51236");
    assert.equal(agySpec.upstream.geminiUpstream, "https://generativelanguage.googleapis.com");
  });

  it("renders valid launchd plist and systemd unit files in dry-run mode", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const svcPaths = resolveServicePaths({
      homeDir,
      shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });

    const plist = buildLaunchdPlist(svcPaths);
    assert.ok(plist.includes("<string>com.live-compact.proxy</string>"));
    assert.ok(plist.includes("<string>--config</string>"));
    assert.ok(plist.includes("<key>KeepAlive</key>"));

    const unit = buildSystemdUnit(svcPaths);
    assert.ok(unit.includes('ExecStart="/usr/local/bin/node" "/opt/live-compact/dist/cli.js" "start" "--config"'));
    assert.ok(unit.includes("Restart=on-failure"));

    const macDry = installService(svcPaths, { dryRun: true, platform: "darwin" });
    assert.equal(macDry.ok, true);
    assert.equal(existsSync(svcPaths.launchdPlistPath), false);

    const linuxDry = installService(svcPaths, { dryRun: true, platform: "linux" });
    assert.equal(linuxDry.ok, true);
    assert.equal(existsSync(svcPaths.systemdUnitPath), false);

    const uninstallDry = uninstallService(svcPaths, { dryRun: true, platform: "darwin" });
    assert.equal(uninstallDry.ok, true);
  });

  it("exposes agy-hook CLI subcommand cleanly via stdin/stdout", () => {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const stdout = execFileSync(process.execPath, [cli, "agy-hook"], {
      input: JSON.stringify({ error: "exit status 1", toolCall: { id: "t1", name: "run_command" } }),
      encoding: "utf8",
      timeout: 5000,
    });
    assert.deepEqual(JSON.parse(stdout.trim()), {});
  });
});

describe("Deploy UX — Codex P1 review regressions", () => {
  it("preserves user edits across re-enable -> disable and respects pre-existing Codex MCP & single-quoted TOML", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const paths = resolveClientPaths({
      homeDir,
      shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });

    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    const orig = [
      "openai_base_url = 'http://127.0.0.1:3425/backend-api/codex'",
      "",
      "[mcp_servers]",
      "  [mcp_servers.live_compact]",
      '    command = "custom-mcp"',
      "",
      "[model_providers.magpie]",
      '  name = "magpie"',
      "",
      "[model_providers.other]",
      '  base_url = "https://other.example/v1"',
      "",
    ].join("\n");
    writeFileSync(paths.codexConfigPath, orig);

    assert.equal(enableClient("codex", paths, { port: 3426 }).ok, true);
    const afterFirst = readFileSync(paths.codexConfigPath, "utf8");
    // Must not duplicate openai_base_url or mutate [model_providers.other].base_url
    assert.equal((afterFirst.match(/openai_base_url/g) || []).length, 1);
    assert.ok(afterFirst.includes('base_url = "https://other.example/v1"'));

    // User adds a new setting, then accidentally re-runs enable, then runs disable
    writeFileSync(paths.codexConfigPath, `${afterFirst}model = "gpt-example"\n`);
    assert.equal(enableClient("codex", paths, { port: 3426 }).mode, "already-enabled");
    const dis = disableClient("codex", paths);
    assert.equal(dis.mode, "surgical-revert");
    const finalToml = readFileSync(paths.codexConfigPath, "utf8");
    assert.ok(finalToml.includes('model = "gpt-example"'), "re-enable must not lose newer user edits");
    assert.ok(finalToml.includes('command = "custom-mcp"'), "pre-existing user live_compact MCP must survive");
    assert.ok(finalToml.includes('openai_base_url = "http://127.0.0.1:3425/backend-api/codex"'));
  });

  it("refuses to overwrite unmanaged AGY plugin dir and parses boolean flags without swallowing client args", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const paths = resolveClientPaths({
      homeDir,
      shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });

    mkdirSync(paths.agyPluginDir, { recursive: true });
    writeFileSync(join(paths.agyPluginDir, "custom.txt"), "keep-me");
    const agyRes = enableClient("agy", paths);
    assert.equal(agyRes.ok, false);
    assert.equal(existsSync(join(paths.agyPluginDir, "custom.txt")), true);

    // Verify boolean flag --dry-run before positional target does not swallow "codex"
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const out = execFileSync(process.execPath, [cli, "enable", "--dry-run", "codex"], {
      env: { ...process.env, HOME: homeDir, LIVE_COMPACT_DIR: shadowDir },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.ok(out.includes("codex:"));
    assert.ok(!out.includes("claude:"));
  });

  it("routes auxiliary GET requests to the right provider family, separates codexUpstream, and blocks loops with 508", async (t) => {
    const { shadowDir } = tempHome(t);
    let anthropicSawModels = false;
    let codexSawBackend = false;

    const anthServer = createServer((req, res) => {
      if (req.url === "/v1/models") anthropicSawModels = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"provider":"anthropic"}');
    });
    const codexServer = createServer((req, res) => {
      if (req.url === "/backend-api/codex/responses") codexSawBackend = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"provider":"codex"}');
    });

    await new Promise<void>((r) => anthServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => codexServer.listen(0, "127.0.0.1", r));
    t.after(() => anthServer.close());
    t.after(() => codexServer.close());
    const anthPort = (anthServer.address() as { port: number }).port;
    const codexPort = (codexServer.address() as { port: number }).port;

    const proxy = createLiveCompactProxy({
      port: 0,
      anthropicUpstream: `http://127.0.0.1:${anthPort}`,
      codexUpstream: `http://127.0.0.1:${codexPort}`,
      openaiUpstream: "http://127.0.0.1:9", // unreachable if misrouted
      compactOptions: { shadowDir },
    });
    const { host, port } = await proxy.listen();
    t.after(() => proxy.close());

    const mResp = await fetch(`http://${host}:${port}/v1/models`, {
      headers: { "anthropic-version": "2023-06-01" },
    });
    assert.equal(mResp.status, 200);
    assert.equal(anthropicSawModels, true);

    const cResp = await fetch(`http://${host}:${port}/backend-api/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-example", input: [] }),
    });
    assert.equal(cResp.status, 200);
    assert.equal(codexSawBackend, true);

    // Loop header guard returns 508
    const loopResp = await fetch(`http://${host}:${port}/v1/models`, {
      headers: { "anthropic-version": "2023-06-01", "x-live-compact-hop": "2" },
    });
    assert.equal(loopResp.status, 508);
  });

  it("checks shadow quota feasibility before evicting old backups and skips replaying missing backups", (t) => {
    const { shadowDir } = tempHome(t);
    const store = new ShadowStore(shadowDir, 1024 * 1024); // 1 MiB cap
    const saved = store.writeBackup("chat:s1", "old_ref", "keep-old-backup");
    assert.equal(saved.ok, true);

    // An incoming backup > 1 MiB must fail WITHOUT evicting old_ref
    const huge = "x".repeat(1024 * 1024 + 100);
    const failRes = store.writeBackup("chat:s2", "huge_ref", huge);
    assert.equal(failRes.ok, false);
    assert.equal(store.recall({ refId: "old_ref" }).ok, true);

    // If a committed backup file is removed externally, engine stops replaying it (fail-closed)
    const engine = new LiveCompactEngine({
      shadowDir,
      continuity: false,
      minTokens: 100,
      chunkMin: 200,
      keepRounds: 2,
      engine: "local",
    });
    const messages: Array<Record<string, unknown>> = [{ role: "user", content: "hi" }];
    for (let i = 0; i < 4; i += 1) {
      messages.push(
        { role: "assistant", tool_calls: [{ id: `c_${i}`, type: "function", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: `c_${i}`, content: "line\n".repeat(400) },
      );
    }
    const first = engine.processRequest({ model: "m", messages }, { protocol: "chat", sessionHint: "missing-bak" });
    assert.equal(first.newCuts, 1);
    const ledger = engine.store.readLedger(first.sessionKey, "chat");
    const shadowFile = ledger.cuts[0]!.shadowFile;
    const entries = engine.store.listRecentRefs(10);
    const targetRef = entries.find((e) => e.refId === ledger.cuts[0]!.refId)!;
    rmSync(join(engine.store.shadowRoot, targetRef.sessionKey, shadowFile));

    // Next call with backup deleted must not replay the broken cut
    const next = engine.processRequest({ model: "m", messages }, { protocol: "chat", sessionHint: "missing-bak" });
    assert.equal(next.replayedCuts, 0);
  });

  it("handles quoted TOML keys, preserves [mcp_servers] inline keys, blocks AGY symlinks, preserves proxy.json upstreams, redacts 508 creds, and protects in-flight backups", async (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const paths = resolveClientPaths({
      homeDir,
      shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });

    // 1. Quoted TOML key + [mcp_servers] inline keys
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    writeFileSync(
      paths.codexConfigPath,
      [
        'model = "gpt-example"',
        '"openai_base_url" = "https://custom.codex.example/v1"',
        "",
        "[mcp_servers]",
        'other = { command = "echo" }',
        "",
      ].join("\n"),
      "utf8",
    );

    // Pre-existing explicit proxy.json upstream must not be clobbered by enableClient
    mkdirSync(shadowDir, { recursive: true });
    writeFileSync(
      paths.proxyConfigPath,
      JSON.stringify({ port: 3426, anthropicUpstream: "https://corp-anth.internal" }, null, 2),
      "utf8",
    );

    enableClient("codex", paths, { port: 3426 });
    const afterCodex = readFileSync(paths.codexConfigPath, "utf8");
    assert.ok(afterCodex.includes('openai_base_url = "http://127.0.0.1:3426/backend-api/codex"'));
    assert.ok(!afterCodex.includes('"openai_base_url"'));
    // [mcp_servers] inline key must stay directly under [mcp_servers], before [mcp_servers.live_compact]
    const mcpHeaderIdx = afterCodex.indexOf("[mcp_servers]\n");
    const otherKeyIdx = afterCodex.indexOf('other = { command = "echo" }');
    const lcHeaderIdx = afterCodex.indexOf("[mcp_servers.live_compact]");
    assert.ok(mcpHeaderIdx >= 0 && otherKeyIdx > mcpHeaderIdx && lcHeaderIdx > otherKeyIdx);

    const cfgAfterCodex = readProxyConfig(paths.proxyConfigPath);
    assert.equal(cfgAfterCodex.anthropicUpstream, "https://corp-anth.internal");
    assert.equal(cfgAfterCodex.codexUpstream, "https://custom.codex.example");

    // 2. Enabling claude without explicit base URL preserves corp-anth.internal in proxy.json
    enableClient("claude", paths, { port: 3426 });
    const cfgAfterClaude = readProxyConfig(paths.proxyConfigPath);
    assert.equal(cfgAfterClaude.anthropicUpstream, "https://corp-anth.internal");

    // 3. AGY symlink refusal on enable
    const outsideDir = join(homeDir, "outside-sensitive");
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(paths.agyPluginDir, ".."), { recursive: true });
    symlinkSync(outsideDir, paths.agyPluginDir);
    const agyRes = enableClient("agy", paths, { port: 3426 });
    assert.equal(agyRes.ok, false);
    assert.match(agyRes.message, /symlink/i);

    // 4. 508 credential redaction
    const proxy = createLiveCompactProxy({
      port: 0,
      anthropicUpstream: "https://user:supersecret@api.example.com/v1?api_key=secret123",
      compactOptions: { shadowDir },
    });
    const { host, port } = await proxy.listen();
    t.after(() => proxy.close());
    const loopResp = await fetch(`http://${host}:${port}/v1/models`, {
      headers: { "anthropic-version": "2023-06-01", "x-live-compact-hop": "2" },
    });
    assert.equal(loopResp.status, 508);
    const loopBody = await loopResp.text();
    assert.ok(!loopBody.includes("supersecret"));
    assert.ok(!loopBody.includes("secret123"));

    // 5. ShadowStore extraProtected protects in-flight backup from eviction
    const smallStore = new ShadowStore(join(shadowDir, "tiny"), 1024 * 1024);
    const halfMiB = "a".repeat(600 * 1024);
    const b1 = smallStore.writeBackup("chat:s1", "ref_1", halfMiB);
    assert.equal(b1.ok, true);
    const b2 = smallStore.writeBackup("chat:s1", "ref_2", halfMiB, {}, new Set([b1.fullPath]));
    assert.equal(b2.ok, false);
    assert.equal(smallStore.recall({ refId: "ref_1" }).ok, true);

    // 6. Malformed URL credential redaction + inline/dotted [mcp_servers] detection
    const redactedMalformed = redactUrlForDisplay("http://u:p@ss@bad host:99999/v1?token=abc\nleak#frag");
    assert.equal(redactedMalformed, "[invalid-url]");

    const inlineHome = tempHome(t);
    const inlinePaths = resolveClientPaths({
      homeDir: inlineHome.homeDir,
      shadowDir: inlineHome.shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });
    mkdirSync(join(inlineHome.homeDir, ".codex"), { recursive: true });
    writeFileSync(
      inlinePaths.codexConfigPath,
      'mcp_servers = { live_compact = { command = "custom-mc" } }\n',
      "utf8",
    );
    enableClient("codex", inlinePaths, { port: 3426 });
    const inlineAfter = readFileSync(inlinePaths.codexConfigPath, "utf8");
    assert.ok(!inlineAfter.includes("[mcp_servers.live_compact]"));
    assert.ok(inlineAfter.includes('mcp_servers = { live_compact = { command = "custom-mc" } }'));

    // Empty inline `mcp_servers = {}` must fail closed instead of silently omitting live_compact MCP
    const emptyInlineHome = tempHome(t);
    const emptyInlinePaths = resolveClientPaths({
      homeDir: emptyInlineHome.homeDir,
      shadowDir: emptyInlineHome.shadowDir,
      cliEntryPath: "/opt/live-compact/dist/cli.js",
      nodePath: "/usr/local/bin/node",
    });
    mkdirSync(join(emptyInlineHome.homeDir, ".codex"), { recursive: true });
    writeFileSync(
      emptyInlinePaths.codexConfigPath,
      'mcp_servers = { other = { command = "tool" } } # live_compact = { command = "fake" }\n',
      "utf8",
    );
    const emptyInlineRes = enableClient("codex", emptyInlinePaths, { port: 3426 });
    assert.equal(emptyInlineRes.ok, false);
    assert.match(emptyInlineRes.message, /inline `mcp_servers/i);
  });
});

describe("CLI onboarding", () => {
  it("previews only detected clients without writing configs, service files or state", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    const output = execFileSync(process.execPath, [cli, "setup", "--port", "4444"], {
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, LIVE_COMPACT_DIR: shadowDir },
      encoding: "utf8",
    });
    assert.match(output, /\[dry-run\] Would route Codex to http:\/\/127\.0\.0\.1:4444/);
    assert.match(output, /run codex/);
    assert.doesNotMatch(output, /run claude|run agy/);
    assert.equal(existsSync(join(homeDir, ".codex", "config.toml")), false);
    assert.equal(existsSync(shadowDir), false);
    assert.equal(existsSync(join(homeDir, "Library")), false);
    assert.equal(existsSync(join(homeDir, ".config")), false);
  });

  it("does not configure all clients on a fresh machine or write files on invalid flags or help", (t) => {
    const { homeDir, shadowDir } = tempHome(t);
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const run = (...args: string[]) => execFileSync(process.execPath, [cli, "enable", "--no-service", ...args], {
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, LIVE_COMPACT_DIR: shadowDir },
      encoding: "utf8", stdio: "pipe",
    });
    assert.throws(() => run(), /No client configuration/);
    assert.throws(() => run("codex", "--port", "0"), /Expected --port/);
    assert.throws(() => run("codex", "--dryrun"), /Invalid option/);
    assert.match(run("codex", "--help"), /Quick Start/);
    assert.equal(existsSync(homeDir), false);
    assert.equal(existsSync(shadowDir), false);
  });
});
