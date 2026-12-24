// Contract test for the packed client. No conversation, chat view or model is mounted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

test("a local /live-compact command opens the shell overlay without chat", async () => {
  const { name, version } = JSON.parse(await readFile(new URL("../packages/dsh-live-compact-pro/package.json", import.meta.url)));
  const archive = fileURLToPath(new URL(`../.build/dsh/${name}-${version}.tgz`, import.meta.url));
  const entry = path => execFileSync("tar", ["-xOf", archive, "package/" + path], { encoding: "utf8" });
  const pkg = JSON.parse(entry("package.json"));
  assert.equal(pkg.dsh.client.platform, "web");
  let registration, execute, render, dashboard;
  const window = { __ModuleLoader__: { load(value) { registration = value; } } };
  runInNewContext(entry(pkg.exports["./client"].slice(2)), { window });
  assert.equal(registration.id, name);
  const modules = {
    react: { createElement: (type, props, ...children) => ({ type, props, children }) },
    "@deepseek-ai/dsh-client-ui-primitives/client": { Modal: "Modal" },
    "@deepseek-ai/dsh-client-store": {
      createSnapshotStore: value => ({ getSnapshot: () => value, set(next) { value = next; } }),
    },
  };
  const stats = { periods: [{ period: "7d", impact: {
    netTokens: -20, newTokens: 80, extraRecallTokens: 100, observations: 1,
    inputTokens: 900, cacheReadTokens: 600, outputTokens: 33,
  }}], measured: { batches: 0 }, compressionRate: null, cacheReadRate: null, triggerRate: null,
    savedTokens: 80, batches: 1, cards: 1, requests: 2 };
  Object.assign(modules.react, {
    useEffect() {}, useReducer: () => [0, () => {}],
    useState: initial => [initial === null ? stats : initial, () => {}],
  });
  const client = registration.factory(id => modules[id]);
  client.apply({
    on(event, callback) {
      assert.equal(event, "command/executed");
      execute = callback;
    },
    slots: {
      inject(slot, register) {
        assert.ok(["settings.section", "shell.overlay"].includes(slot));
        register();
      },
      register(options, component) {
        if (options.name === "settings.section") {
          assert.equal(options.label, "Live Compact");
          dashboard = component;
          return;
        }
        assert.equal(options.name, "shell.overlay");
        const { hooks, dismiss } = options.inject();
        render = () => component({ useLiveCompactResult: select => select(hooks.liveCompactResult.getSnapshot()), dismiss });
      },
    },
  });
  assert.equal(typeof dashboard, "function");
  const overview = dashboard().children.at(-1);
  const visible = node => Array.isArray(node) ? node.map(visible).join("") :
    typeof node === "object" && node ? visible(node.children) : String(node ?? "");
  const textOfOverview = visible(overview.type(overview.props));
  assert.match(textOfOverview, /最近 7 天 · 估算净增加20 tokens/);
  assert.match(textOfOverview, /另行回填占用100/);
  assert.match(textOfOverview, /输入 900（含缓存读取 600）/);
  assert.equal(render(), null);
  execute("blank", "compact", { kind: "success" });
  assert.equal(render(), null);
  const text = "本机累计估算减少 70187 tokens，6 批，14 张卡。\n本次加载后暂无会话数据。\n缓存读取占比 96.4%。";
  execute("blank", "live-compact", { kind: "success", text });
  const dialog = render();
  assert.equal(dialog.type, "Modal");
  assert.equal(dialog.props.open, true);
  const content = node => typeof node === "string" ? node : node.children.filter(Boolean).map(content).join("\n");
  assert.equal(content(dialog), text);
  dialog.props.onClose();
  assert.equal(render(), null);
  execute("existing", "live-compact", { kind: "success", text: "新统计\n本会话最近 2 步" });
  assert.equal(content(render()), "新统计\n本会话最近 2 步");
  execute("existing", "live-compact", { kind: "error", text: "读取失败" });
  assert.equal(render().props.title, "Live Compact 查询失败");
  assert.equal(content(render()), "读取失败");
  execute("blank", "live-compact", { kind: "success" });
  assert.equal(content(render()), "命令未返回统计内容。");
  execute("existing", "live-compact-check", { kind: "success", text: "worker.log\nABC-123" });
  assert.equal(render().props.title, "Live Compact 证据核对");
  assert.equal(content(render()), "worker.log\nABC-123");
  render().props.onClose();
  assert.equal(render(), null);
  execute("existing", "live-compact-answer", { kind: "success", text: "worker.log\nABC-123" });
  assert.equal(render().props.title, "Live Compact 本地答案");
  assert.equal(content(render()), "worker.log\nABC-123");
  execute("existing", "live-compact-answer", { kind: "error", text: "未找到唯一来源。" });
  assert.equal(render().props.title, "Live Compact 查询失败");
  assert.equal(content(render()), "未找到唯一来源。");
  render().props.onClose();
  assert.equal(render(), null);
});
