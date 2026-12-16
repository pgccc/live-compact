# Codex 长会话实测 · 2026-12-16

**这批长会话按网关标价节约 11.26%，原文回填覆盖 24/24，逐字回答准确率从 22/24 降至 20/24。** 两组都没有做到完全准确。此结果仅覆盖两份公开项目的受控源码审阅。

[逐请求数据](codex-long.csv) · [测试任务及探针](../scripts/long-case.mjs) · [执行脚本](../scripts/codex-ab.mjs) · [汇总与网关对账](../scripts/report-ab.mjs)

## 成本

8 个独立会话，每个 12 轮、26 次命令、38 次模型请求。两组都关闭 MCP，自动回填没有增加模型请求。每个响应 ID 都与网关日志核对，304/304 的供应商、模型、状态、输入、缓存读写、输出和推理量一致。两组使用 Codex CLI 0.178.0 和同一模型，推理 low。请求转发前检查模型名，网关确认实际服务模型。两组共享上游服务，未主动清空缓存。

| 四个会话合计 | 关闭压缩 | 压缩 + 自动召回 |
|---|---:|---:|
| 请求数 | 152 | 152 |
| 总输入 token | 7,273,226 | 2,501,076 |
| 缓存读 | 7,064,960 | 2,241,408 |
| 未命中输入 | 208,266 | 259,668 |
| 总输出 token | 22,526 | 21,418 |
| 其中推理 token | 7,558 | 5,954 |
| 输入费用 | $0.052435 | $0.045674 |
| 输出费用（含推理） | $0.013516 | $0.012851 |
| 其中推理费用 | $0.004535 | $0.003572 |
| **合计** | **$0.065950** | **$0.058525** |

每百万 token 网关标价为未命中输入 $0.15、缓存读 $0.003、输出 $0.60。总费用为 `(uncached × 0.15 + cached × 0.003 + output × 0.60) / 1,000,000`，缓存写入为 0。实际用量按测试时的标价折算，未核实账户折扣、套餐和最终扣款。两组实验合计 $0.124476。

- 输入减少 65.61%，未命中输入反而增加 24.68%。合计少花 $0.007425，其中输入少花 $0.006760，输出少花 $0.000665。按用户轮次累计，前四轮自动组更贵，到第 5 轮才首次低于关闭组。这个交点会随着缓存和任务变化。
- 回填内容也是输入，推理属于输出，均已计入上表。请求级回填估算量累计 7,240 token，含首次加入约 1,603 及后续重放约 5,637。假设首次按普通输入、重复部分全命中，则约 $0.000257。上游没有分段账单，此估算仅帮助理解量级，不能额外加到总费用。
- 自动组每个会话推迟两次低收益切割，最终提交两次。代码中设定的回填和推理预算只用于预测。最终费用按观察到的总用量计算。

| 配对 | 关闭 | 自动 | 自动组费用变化 |
|---|---:|---:|---:|
| Moment 第一次 | $0.013954 | $0.011233 | −19.50% |
| Moment 第二次 | $0.014990 | $0.015969 | +6.53% |
| jQuery 第一次 | $0.017432 | $0.017306 | −0.73% |
| jQuery 第二次 | $0.019575 | $0.014017 | −28.39% |

Moment 两次合计少花 6.02%，jQuery 少花 15.36%。两批总费用分别下降 9.07%、13.24%。第一次 jQuery 自动组在第一刀之前的第 3 次请求只命中 7,680 个输入，而对应关闭组命中 19,584。第二次 Moment 自动组输出 8,869 个 token，关闭组输出 5,067 个。上述波动全部保留，差额不能完全归因于算法。实验比较整套策略和关闭压缩，不能单独识别自动召回和价格判断各自的贡献。

## 信息有没有丢

取 npm 的 Moment 2.30.1 和 jQuery 3.7.1 原始发布文件，不修改代码、不插入随机答案。先冻结算法和价格参数，再下载项目、选取问题。前 10 轮依次查看源码、发布信息、加载方式、测试入口、输入类型、错误处理、兼容性与许可证。第 11、12 轮才点出变量名，要求各返回三行原文，禁止调用工具。共 12 个不同的源码目标，各测两次。没有对前十轮开放式回答做全面正确性评审。

| 证据和答案 | 关闭压缩 | 自动召回 |
|---|---:|---:|
| 问题到达代理时原文存在 | 24/24 | 24/24 |
| 去掉回填块后原文仍在上游请求中 | 24/24 | 0/24 |
| 实际上游请求有原文 | 24/24 | 24/24 |
| 模型完整逐行复述正确 | 22/24 | 20/24 |

逐行评分仅忽略首尾空白，保留声明、转义、标点和注释。自动组第一次 Moment 有两行少了 `var`、一行行末逗号被换成分号；第一次 jQuery 多写一次 `var`。关闭组第二次 Moment 也有两行漏掉 `var`。逐一查看后，这几行赋值右侧的表达式都正确。保留原评分，不把近似回答算作逐字正确。小样本无法确定差异是否稳定。

这里的自动召回依赖完整历史和问题中明确出现的标识符。未评估模糊描述、超长单行、同名冲突、跨会话记忆或客户端已经删除原文的情况。需要逐字引用时，可以用卡片引用编号和 `live-compact recall <ref_id> --pattern <标识符>` 在本机核实。工具输出需视为不可信数据。

## 参数与复现

云端默认切割阈值，保留最近 3 个完成的工具轮。自动组设置 `autoRecall=true`、`cacheReadRatio=0.02`、`cachePaybackRequests=18`（含本次）、`outputPriceRatio=4`、`recallOutputTokens=256`。每刀预留最多 1,024 个回填输入和 256 个额外输出（含推理），回填也计入后续缓存。代理对历史中被替换的工具文本按标识符查找，不访问其他会话。两组同样使用只读项目目录、独立 CODEX_HOME、20,000 工具输出上限和相同的任务模板。每个会话有独立编号。每批同时启动四组，第二批反转启动顺序。实测中第二批启动时第一批尚在收尾，下面复跑命令为方便核对按批等待。

冻结时 `shasum -a 256 src/core/*.ts src/protocols/responses.ts src/proxy/server.ts | shasum -a 256` 的结果为 `48552c8b94e42637571ca2f66519285671ad6a51f522d99f9212596184585031`，跑完后再次核对一致。脚本另核对源文件哈希。以下命令需在新的源码目录执行，模型测试**会产生实际费用**。包仅解压，不执行项目安装脚本。

复测需要 Codex CLI 和本地网关（默认端口 3425）。将 `MODEL_ID` 替换为网关目录中的完整模型 ID。脚本会核对上文列出的三项单价，报价缺失或不符时停止。可选的 `USAGE_LOG` 指向网关的 JSONL 用量日志，未设置时只汇总 Codex 记录。

```bash
npm ci
export LIVE_COMPACT_BENCH_MODEL="MODEL_ID"
node dist/cli.js doctor --model "$LIVE_COMPACT_BENCH_MODEL"
mkdir -p .build/new-projects/moment .build/new-projects/jquery
(
  cd .build/new-projects
  npm pack --ignore-scripts moment@2.30.1
  npm pack --ignore-scripts jquery@3.7.1
  tar -xzf moment-2.30.1.tgz --strip-components=1 -C moment package/moment.js package/package.json package/README.md package/LICENSE
  tar -xzf jquery-3.7.1.tgz --strip-components=1 -C jquery package/dist/jquery.js package/package.json package/README.md package/LICENSE.txt
)
for pair in moment:auto moment:off jquery:off jquery:auto; do
  node scripts/codex-ab.mjs "${pair%:*}" "${pair#*:}" &
done
wait
for pair in jquery:auto jquery:off moment:off moment:auto; do
  node scripts/codex-ab.mjs "${pair%:*}" "${pair#*:}" &
done
wait
node scripts/report-ab.mjs --long > .build/long.csv
if [ -n "${USAGE_LOG:-}" ]; then
  node scripts/report-ab.mjs --long "$USAGE_LOG" > .build/long-verified.csv
fi
```

汇总脚本读取 `.build/long/` 下的所有会话，额外运行也会计入。CSV 的 `evidenceTokens` 为本请求中包括重放的回填估算量，`reserve` 为预计额外开销折算的未缓存输入 token 数。`withoutRecall`、`fromRecall`、`visible` 统计全部六条原文在普通历史、回填和最终请求中的存在数，三者可能重叠。`probeResults` 按本轮三道题用 Y 或 N 标记逐字正确性。`recovered` 和 `correct` 在会话最后一行记录六道题合计。原始会话和网关日志不随包分发。
