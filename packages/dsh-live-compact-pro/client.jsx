import * as React from "react";
import { Dashboard } from "./dashboard.jsx";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { Modal } from "@deepseek-ai/dsh-client-ui-primitives/client";

export const inject = ["slots", "commandUi"];

function Statistics({ useLiveCompactResult, dismiss }) {
  const result = useLiveCompactResult(value => value);
  if (!result) return null;
  const [summary, ...details] = result.text.split("\n");
  return (
    <Modal open onClose={dismiss} closeLabel="关闭"
      title={result.kind === "error" ? "Live Compact 查询失败" : result.title}>
      <div style={{
        maxHeight: "60vh", overflowY: "auto", overflowWrap: "anywhere",
        userSelect: "text", fontSize: 14, lineHeight: 1.65,
      }}>
        <strong>{summary}</strong>
        {details.length > 0 && (
          <div style={{ marginTop: 12, whiteSpace: "pre-wrap", color: "var(--dsw-alias-label-secondary)" }}>
            {details.join("\n")}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function apply(ctx) {
  ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section", id: "dsh-live-compact-pro", label: "Live Compact",
  }, Dashboard));
  const result = createSnapshotStore(null);
  // Only the submitting client receives this event. History replay must not open a dialog.
  ctx.on("command/executed", (_sessionId, name, outcome) => {
    const title = name === "live-compact-answer" ? "Live Compact 本地答案"
      : name === "live-compact-check" ? "Live Compact 证据核对"
      : name === "live-compact" ? "Live Compact 统计" : undefined;
    if (!title) return;
    result.set(outcome.text?.trim() ? { ...outcome, title }
      : { kind: "error", text: name === "live-compact" ? "命令未返回统计内容。" : "命令未返回核验结果。" });
  });
  // A command alone does not mount the chat view in a blank session.
  ctx.slots.inject("shell.overlay", () => ctx.slots.register({
    name: "shell.overlay",
    id: "dsh-live-compact-pro.statistics",
    inject: () => ({
      hooks: { liveCompactResult: result },
      dismiss: () => result.set(null),
    }),
  }, Statistics));
}
