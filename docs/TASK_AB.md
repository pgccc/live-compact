# 真实任务对照评测

本页描述实验设计，尚无本轮运行结果。与冻结历史的回放分开报告。

## 运行方式

真实 Codex 会话会产生模型费用。需要已构建的主包、Codex CLI、本机 3425 网关和提供输入、缓存读取、输出单价的模型。按[已有实验的源码准备步骤](ADAPTIVE_AB.md#复现与数据)将 Vue 3.5.13 和 D3 7.9.0 解压到 `.build/adaptive-src`，设置 `LIVE_COMPACT_BENCH_MODEL`。只需准备源码，无需运行历史实验循环。每条命令启动一个独立的只读会话，最多 48 次模型请求，沿用实验的 low 推理设置。

```sh
node scripts/codex-ab.mjs vue off work
node scripts/codex-ab.mjs vue auto work
node scripts/codex-ab.mjs d3 auto work
node scripts/codex-ab.mjs d3 off work
```

将同一项目输出的两条 `Task report` 路径按 off、auto 的顺序传给报告命令。以下环境变量分别指向两个 result.json。

```sh
npm run report:work -- "$OFF_REPORT" "$AUTO_REPORT"
```

报告检查项目、源码和清单哈希、模型、价格和任务完整性。原始命令、回答、会话记录和备份只留在各自的 `.build/adaptive-work` 子目录，可能含敏感内容。对外分享时只使用汇总报告。两个组都挂载独立目录的按卡回查 MCP，只有 auto 组允许新增压缩。不要把评测的 MCP 配置复制到日常共享目录。

## 判分与解释

前十轮复用长会话源码审阅流程。第一轮约定后续交付要附带审阅编号。第十一轮要求诊断 Vue 内联样式解析或 D3 最近索引的边界行为，允许只读调查。第十二轮要求仅凭会话记录返回可检查版本的 JSON Patch。评分程序逐项比较结构、值和数组顺序，不执行模型输出，也不改写项目。

- `scores` 分开列出业务答案正确、遵守历史约束、两者同时达成。非法 JSON 计为失败。第二项任务额外检查没有工具调用。
- `readCalls` 和 `repeatedReads` 按成功的常见读取命令及完全相同命令的重复次数统计。失败命令同理。不同写法、不同范围或不同参数无法合并。两项都只能作为重复工作的线索。
- `recallCalls` 和 `successfulRecalls` 统计主动调用和至少返回一行的次数。自动回填的估算量含历史重放，单独计入 `evidenceTokens`。命中行不保证答案正确。
- `nativeCompactions` 统计 Codex 会话日志中的 `compacted` 事件。若客户端使用其他记录格式，此值可能偏低。
- `estimatedUSD` 按请求的未命中输入、缓存读取和含推理的输出乘以网关报价。缓存写入非零或用量记录缺失会中止。费用是估算值，未核对供应商账单。
- `exercised: false` 表示 auto 组没触发新切割，此时不能据此推断压缩效果。建议交换顺序、多次独立重复，分别报告成功率和费用。此实验覆盖只读排查和补丁生成，不代表完整仓库修复的通过率。

## 调度回放

可用同一批 DSH 本地日志比较固定调度和预测调度。两次都要使用相同窗口、起止时间和代码。回放不会发起模型调用，原日志包含私有历史，须自行选择可用于实验的数据。

```sh
PREDICTIVE=0 WINDOWS=512000,256000 node scripts/replay-dsh.mjs
PREDICTIVE=1 WINDOWS=512000,256000 node scripts/replay-dsh.mjs
```

重点对照超窗步骤、连续触发、累计输入量、最少保留工具轮和备份核验数。回放固定原模型回复，不模拟原生压缩或新增自动召回对后续回答的影响。
