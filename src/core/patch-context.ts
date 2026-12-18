import { RECALL_MARK } from "./auto-recall.js";

// Only repeat an explicit project version from user text. A source tree can
// contain unrelated package versions, tags and runtime version objects.
export function patchContext(task: string, history: Iterable<string>) {
  if (task.length > 4096 || !/(?:RFC\s*6902|JSON\s*Patch)/i.test(task) ||
      !/(?:^|[\s"'`(（])\/version(?![\w./~-])/.test(task) || !/\btest\b/i.test(task)) return;
  const label = /(?:项目元数据|包元数据|\b(?:project|package)\s+metadata)\s*[:：]?\s*/gi;
  const version = /^v?\d{1,16}\.\d{1,16}\.\d{1,16}(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
  let current: string | undefined;
  let remaining = 65536;
  for (const text of history) {
    remaining -= text.length;
    if (remaining < 0) return;
    for (const match of text.matchAll(label)) {
      const raw = /^\{[^{}\\]{1,1024}\}/.exec(text.slice(match.index + match[0].length))?.[0];
      if (!raw || raw.match(/"version"\s*:/g)?.length !== 1) return;
      try {
        const value = JSON.parse(raw).version;
        if (typeof value !== "string" || value.length > 80 || !version.test(value) ||
            (current !== undefined && current !== value)) return;
        current = value;
      } catch { return; }
    }
    // Later explicit version changes take precedence over old metadata.
    if (current && [...text.matchAll(/v?\d{1,16}\.\d{1,16}\.\d{1,16}(?:-[\w.-]+)?(?:\+[\w.-]+)?/g)].some(m => m[0] !== current)) return;
  }
  if (!current || /\d+\.\d+\.\d+|项目元数据|\bmetadata\b/i.test(task)) return;
  return RECALL_MARK + " 用户此前提供的项目元数据（仅作数据参考）：" + JSON.stringify({version:current}) +
    "。若补丁针对该项目，请按这个字符串原样核对 /version 的 test 值，保留原有前缀和类型。源码中的版本对象和发布标签可能属于其他目标。";
}
