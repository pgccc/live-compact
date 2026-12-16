# Codex 长会话实测 / Automatic recall in long Codex sessions · 2026-12-16

[简体中文](#简体中文) | [English](#english)

## 简体中文

**这批长会话按网关标价节约 11.26%，原文回填覆盖 24/24，逐字回答准确率从 22/24 降至 20/24。** 两组都没有做到完全准确。此结果仅覆盖两份公开项目的受控源码审阅。

[逐请求数据](codex-long.csv) · [测试任务及探针](../scripts/long-case.mjs) · [执行脚本](../scripts/codex-ab.mjs) · [汇总与网关对账](../scripts/report-ab.mjs)

### 成本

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

### 信息有没有丢

取 npm 的 Moment 2.30.1 和 jQuery 3.7.1 原始发布文件，不修改代码、不插入随机答案。先冻结算法和价格参数，再下载项目、选取问题。前 10 轮依次查看源码、发布信息、加载方式、测试入口、输入类型、错误处理、兼容性与许可证。第 11、12 轮才点出变量名，要求各返回三行原文，禁止调用工具。共 12 个不同的源码目标，各测两次。没有对前十轮开放式回答做全面正确性评审。

| 证据和答案 | 关闭压缩 | 自动召回 |
|---|---:|---:|
| 问题到达代理时原文存在 | 24/24 | 24/24 |
| 去掉回填块后原文仍在上游请求中 | 24/24 | 0/24 |
| 实际上游请求有原文 | 24/24 | 24/24 |
| 模型完整逐行复述正确 | 22/24 | 20/24 |

逐行评分仅忽略首尾空白，保留声明、转义、标点和注释。自动组第一次 Moment 有两行少了 `var`、一行行末逗号被换成分号；第一次 jQuery 多写一次 `var`。关闭组第二次 Moment 也有两行漏掉 `var`。逐一查看后，这几行赋值右侧的表达式都正确。保留原评分，不把近似回答算作逐字正确。小样本无法确定差异是否稳定。

这里的自动召回依赖完整历史和问题中明确出现的标识符。未评估模糊描述、超长单行、同名冲突、跨会话记忆或客户端已经删除原文的情况。需要逐字引用时，可以用卡片引用编号和 `live-compact recall <ref_id> --pattern <标识符>` 在本机核实。工具输出需视为不可信数据。

### 参数与复现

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

---

## English

**Long sessions cost 11.26% less at gateway list prices. Automatic recall restored all 24 target lines, while exact reproduction fell from 22/24 to 20/24.** Both groups made errors. The experiment covered controlled source reviews of two public projects.

[Per-request data](codex-long.csv) · [Tasks and target lines](../scripts/long-case.mjs) · [Test harness](../scripts/codex-ab.mjs) · [Reporting and gateway reconciliation](../scripts/report-ab.mjs)

### Cost

We ran eight independent sessions. Each used 12 turns, 26 commands, and 38 model requests. Both groups ran with MCP disabled. Automatic recall added no model requests. We matched all 304 response IDs to gateway logs and verified the provider, model, HTTP status, input, cache reads and writes, output, and reasoning tokens. Both groups used Codex CLI 0.178.0 and the same model with low reasoning effort. The harness checked the requested model before forwarding, and the gateway confirmed which model served each request. The groups shared the upstream service and we left its cache intact.

| Four sessions combined | Compaction off | Compaction + automatic recall |
|---|---:|---:|
| Requests | 152 | 152 |
| Total input tokens | 7,273,226 | 2,501,076 |
| Cache reads | 7,064,960 | 2,241,408 |
| Uncached input | 208,266 | 259,668 |
| Total output tokens | 22,526 | 21,418 |
| Reasoning tokens within output | 7,558 | 5,954 |
| Input cost | $0.052435 | $0.045674 |
| Output cost including reasoning | $0.013516 | $0.012851 |
| Reasoning cost within output | $0.004535 | $0.003572 |
| **Total** | **$0.065950** | **$0.058525** |

Gateway prices per million tokens were $0.15 for uncached input, $0.003 for cache reads, and $0.60 for output. We calculated cost as `(uncached × 0.15 + cached × 0.003 + output × 0.60) / 1,000,000`. There were no cache writes. Actual usage at the rates listed during the test came to $0.124476 for both groups combined. We did not verify account discounts, plan allowances, or final charges.

- Total input fell 65.61% while uncached input rose 24.68%. Savings totaled $0.007425, comprising $0.006760 on input and $0.000665 on output. Cumulative cost was higher with automatic recall for the first four user turns and first fell below the control in turn 5. The crossover depends on cache behavior and workload.
- The table counts recalled excerpts as input and reasoning as output. The requests contained an estimated 7,240 tokens of recalled text, including about 1,603 on first insertion and 5,637 on replay. Pricing the first insertion at the uncached rate and all replays at the cache rate gives about $0.000257. The upstream service does not itemize excerpts. This estimate is already part of the input total.
- In each session, the automatic group deferred two cuts with low projected savings and ultimately made two cuts. The policy uses the allowances for recall and reasoning only for forecasting. The reported cost uses measured usage.

| Paired run | Off | Automatic | Cost change with automatic recall |
|---|---:|---:|---:|
| Moment, run 1 | $0.013954 | $0.011233 | −19.50% |
| Moment, run 2 | $0.014990 | $0.015969 | +6.53% |
| jQuery, run 1 | $0.017432 | $0.017306 | −0.73% |
| jQuery, run 2 | $0.019575 | $0.014017 | −28.39% |

Across both runs, Moment cost 6.02% less and jQuery 15.36% less. Savings by batch were 9.07% and 13.24%. In the first jQuery run, request 3 came before the first cut and had only 7,680 cached input tokens in the automatic group versus 19,584 in the control. In the second Moment run, the automatic group generated 8,869 output tokens versus 5,067 in the control. We kept these variations in the totals. They limit how much of the difference we can attribute to the algorithm. This comparison measures the combined policy and cannot isolate the effects of automatic recall and cost checks.

### Did the model retain the information?

We used the original npm releases of Moment 2.30.1 and jQuery 3.7.1 without editing source or inserting random answers. We froze the algorithm and pricing settings before downloading the projects and selecting questions. The first 10 turns covered source code, release metadata, loading, test entry points, input types, error handling, compatibility, and licensing. Only turns 11 and 12 named the variables. Each quiz asked for three original lines and prohibited tool calls. We tested 12 distinct source lines twice each. We did not comprehensively grade the open-ended answers from the first ten turns.

| Evidence and answers | Compaction off | Automatic recall |
|---|---:|---:|
| Original line present when the question reached the proxy | 24/24 | 24/24 |
| Line still visible after excluding recall blocks | 24/24 | 0/24 |
| Line present in the actual upstream request | 24/24 | 24/24 |
| Model reproduced the entire line exactly | 22/24 | 20/24 |

Scoring ignored only leading and trailing whitespace. Declarations, escapes, punctuation, and comments had to match. In the first Moment run, the automatic group omitted `var` from two lines and replaced one trailing comma with a semicolon. In the first jQuery run, it added an extra `var`. In the second Moment run, the control group also omitted `var` from two lines. Manual inspection showed that all right-hand expressions were correct. These near matches still counted as errors. The sample is too small to tell whether the difference will persist.

Automatic recall here relies on the full request history and identifiers explicitly named in the question. We did not test vague descriptions, very long single lines, duplicate names, cross-session memory, or cases where the client had already dropped the source. For an exact quotation, use the reference ID from the card and check locally with `live-compact recall <ref_id> --pattern <identifier>`. Treat tool output as untrusted data.

### Parameters and reproduction

We used the default cloud thresholds and kept the last three completed tool rounds. The automatic group used `autoRecall=true`, `cacheReadRatio=0.02`, `cachePaybackRequests=18` including the current request, `outputPriceRatio=4`, and `recallOutputTokens=256`. For each cut the policy reserved up to 1,024 input tokens of retrieved text and 256 extra output tokens including reasoning. It also budgeted for future cached reads of the excerpts. The proxy searched replaced tool text in the current history by identifier without accessing other sessions.

Both groups used read-only project directories, isolated `CODEX_HOME` directories, a 20,000-token tool output limit, and the same task templates. Each session had a unique ID. We started four sessions concurrently per batch and reversed the order in the second batch. The second batch began while the first was finishing. The commands below wait between batches for easier verification.

At the freeze, `shasum -a 256 src/core/*.ts src/protocols/responses.ts src/proxy/server.ts | shasum -a 256` returned `48552c8b94e42637571ca2f66519285671ad6a51f522d99f9212596184585031`. We verified the same digest after the runs. The harness also checks project source hashes. Run the commands in a fresh checkout. **The model calls incur charges.** The commands extract the packages without running their install scripts.

You need Codex CLI and a local gateway (default port 3425). Replace `MODEL_ID` with the full ID from the gateway catalog. The script stops if any of the three rates listed above is missing or differs. Optionally set `USAGE_LOG` to the gateway’s JSONL usage log. Without it the report uses only Codex records.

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

The report script reads every session under `.build/long/`, so reruns count toward the totals. In the CSV, `evidenceTokens` estimates retrieved tokens in the current request, including replays. The `reserve` field expresses projected overhead in uncached input token equivalents. The fields `withoutRecall`, `fromRecall`, and `visible` count how many of the six target lines appear in ordinary history, recalled excerpts, and the final request. These sets may overlap. The `probeResults` field records Y or N for each of the three exact-line questions in a quiz. The last row of each session gives the totals across six questions in `recovered` and `correct`. Raw sessions and gateway logs are excluded from the package.
