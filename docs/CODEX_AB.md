# Codex CLI 真实项目压缩对照 / Comparing three compaction modes in Codex CLI · 2026-12-16

[简体中文](#简体中文) | [English](#english)

## 简体中文

**这次最便宜的是关闭压缩。** 加入缓存成本判断后，四个会话比仅压缩少花约 $0.003115（11.3%），比关闭压缩多花约 $0.003092（14.4%）。节省上下文空间和减少费用需要分别衡量。

### 用量和费用

两个项目，每组各跑两次，共 12 个独立会话，150 个请求。每行汇总 4 个会话。按 [逐请求 CSV](codex-ab.csv) 中的实际 usage 和测试时网关 `/v1/models` 返回的单价计算。所有请求都用 response ID 对上网关的路由、模型、HTTP 200、未缓存输入、缓存读取、缓存写入及输出。金额是按网关标价折算的美元估值，未核实折扣、套餐和最终扣款。

| 模式 | 请求 | 输入（含缓存） | 缓存读 | 未命中 | 输出 | 输入费用 | 总费用 | 原文逐行答对 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| off 关闭压缩和 MCP | 44 | 1,053,756 | 956,288 | 97,468 | 6,515 | $0.017489 | $0.021398 | 12/12 |
| legacy 压缩和 MCP，不判断成本 | 53 | 804,413 | 681,984 | 122,429 | 11,991 | $0.020410 | $0.027605 | 12/12 |
| on 压缩和 MCP，判断成本 | 53 | 814,638 | 710,656 | 103,982 | 11,268 | $0.017729 | $0.024490 | 11/12 |

每百万 token 计价为未缓存输入 $0.15、缓存读取 $0.003、输出 $0.60。缓存写入量为 0，输出已含推理量，不重复相加。

```text
USD = ((input - cached) × 0.15 + cached × 0.003 + output × 0.60) / 1,000,000
```

三组正式实验共约 $0.07349。计入工具输出截断预跑、召回权限排查和小请求诊断，整个实验约 $0.10824。仅统计本次发起的 Codex 测试，未计开发对话。

| 两次重复合计 | 关闭压缩 | 仅压缩 | 判断成本 | 判断成本相对关闭 |
|---|---:|---:|---:|---:|
| Lodash | $0.010374 | $0.016777 | $0.014005 | +35.0% |
| Axios | $0.011025 | $0.010828 | $0.010485 | −4.9% |

- 对比关闭，成本策略减少 22.7% 总输入，但未命中量增加 6,514，输出增加 4,753，输入费用增加 $0.000240，输出费用增加 $0.002852。第三轮核对原文的费用从 $0.001737 增至 $0.004288，约占总差额的 82.5%。其中包含模型推理差异、召回结果与追加请求，不能把整个差额都归给工具。
- 对比仅压缩，成本判断在两次 Lodash 会话各推迟了一次切割，等两段长输出都可压时一起处理。总切割数从 6 减至 4，估算重写后缀从 21,899 降至 3,196。Axios 两种策略都只切一次，费用差异也受缓存冷热、模型输出和召回次数影响。
- 两批合计的成本策略费用分别为 $0.011094 和 $0.013396，关闭压缩分别为 $0.009567 和 $0.011831。只有两份公开源码、六个不同问题，每题重复两次。真实执行的是受控源码审阅任务，不能推算到所有仓库或长期编程会话。

### 未提前点名的内容

[脚本](../scripts/codex-ab.mjs) 通过 `codex exec` 和两次 `exec resume` 运行。第一轮分两次读取第 1–1050、1051–2040 行，再查总行数、包信息和许可。第二轮查 README 和文件大小。两轮只问概要，不要求记忆任何探针。第三轮才提出三个精确源码问题，禁止 shell、重新打开项目或联网，未提供引用编号和搜索表达式。卡片本身会提示可按需召回。

- 测试使用 npm 发布的 [Lodash 4.17.21](https://www.npmjs.com/package/lodash/v/4.17.21) 中的 lodash.js，以及 [Axios 1.7.9](https://www.npmjs.com/package/axios/v/1.7.9) 中的 dist/esm/axios.js。均为原始文件，脚本校验 SHA-256，没有插入测试值。
- 问题取自这两份文件的中段。对每个会话都检查第三轮首个请求中三行目标原文是否存在。压缩前全在，两个压缩组发给上游时全部消失。关闭组中三行始终可见。模型通过 MCP 自行选择引用和正则，未读磁盘源码。评分要求回答逐行包含完整源码，忽略首尾缩进，保留转义符和标点。
- 成本组 9 次召回，工具实际返回 11/12 条目标原文，模型答对 11/12。第二次 Axios 测验中模型把猜测的 `stack = []` 写入正则，漏掉 `const stack = new Array(10);`，最终给出了错误答案。仅压缩组 9 次召回取回并答对 12/12。样本不足以认定成本判断降低准确率。
- 预跑发现 CLI 缺少对应模型的专用元数据，回退配置在代理之前截断了长输出。显式设定 `tool_output_token_limit = 20000` 后重新核对原文。第二次接入测试中，非交互 CLI 拒绝需要确认的 MCP 调用，两组压缩会话都答出三行 UNKNOWN。正式实验仅在各自隔离的测试目录按 [Codex MCP 单工具配置](https://developers.openai.com/codex/config-reference/) 允许只读 `live_compact_recall`，工具只接触本轮独立备份。未修改用户的 Codex 配置。上述预跑单列，不混入正式比较。
- Codex 收到 SSE `response.completed` 后有时先于上游 EOF 断开，旧代理统计会漏记。正式实验使用 Codex 的逐请求记录并和网关对账。此后已独立修复代理的计数时机，未改动压缩决策。

### 实验条件与复现

Codex CLI 0.178.0，Node 26.15.0，所有组使用同一模型，推理 low，独立只读沙箱和会话目录。按项目交叉安排开关顺序，第二批交换顺序。每个会话使用独立编号，未清空上游共享缓存。模型输出、缓存命中和请求次数会波动。legacy 使用同一实现，仅省去缓存成本判断，并非历史版本的完整重建。

读取两个项目之前已固定算法，云端默认阈值，保留 3 个完整工具轮，价格比 0.02，回收窗口 6 次请求。核心决策文件 `src/core/cost.ts` 和 `src/core/engine.ts` 的 SHA-256 分别为 `2c387035a5537c91aa666f0f768788ba151965b1bf5a990d377e250af1e7736f` 和 `038b0b4d98eeee39953b1657e9ca3865c3aa1e335540b1196c088483f32a7f29`。没有根据项目答题结果修改参数。

以下命令在新的源码目录运行。模型测试**会产生实际费用**。先构建，再下载公开源码，脚本不运行两个包的安装脚本。

复测需要 Codex CLI 和本地网关（默认端口 3425）。将 `MODEL_ID` 替换为网关目录中的完整模型 ID。脚本会核对上文列出的三项单价，报价缺失或不符时停止。可选的 `USAGE_LOG` 指向网关的 JSONL 用量日志，未设置时只汇总 Codex 记录。

```bash
npm ci
export LIVE_COMPACT_BENCH_MODEL="MODEL_ID"
node dist/cli.js doctor --model "$LIVE_COMPACT_BENCH_MODEL"
mkdir -p .build/holdout/lodash .build/holdout/axios
(
  cd .build/holdout
  npm pack --ignore-scripts lodash@4.17.21
  npm pack --ignore-scripts axios@1.7.9
  tar -xzf lodash-4.17.21.tgz --strip-components=1 -C lodash package/lodash.js package/package.json package/LICENSE package/README.md
  tar -xzf axios-1.7.9.tgz --strip-components=1 -C axios package/dist/esm/axios.js package/package.json package/LICENSE package/README.md
)
node scripts/codex-ab.mjs lodash on
node scripts/codex-ab.mjs axios off
node scripts/codex-ab.mjs lodash off
node scripts/codex-ab.mjs axios on
node scripts/codex-ab.mjs lodash legacy
node scripts/codex-ab.mjs axios legacy
# 再执行一批，把前两组与中间两组交换顺序。
node scripts/report-ab.mjs > .build/measured.csv
if [ -n "${USAGE_LOG:-}" ]; then
  node scripts/report-ab.mjs "$USAGE_LOG" > .build/verified.csv
fi
```

脚本每次只运行一个会话，核对模型和单价并限制请求次数。报告脚本汇总 `.build/ab/` 下的所有会话。CSV 中 `visible` 是当次请求可见的目标原文行数，`recovered` 和 `correct` 仅在各会话最后一行填入，分别是工具实际取回和最终答对的行数。原始记录不随包分发。

---

## English

**Turning compaction off cost the least in this experiment.** Across four sessions, accounting for cache costs saved about $0.003115 (11.3%) compared with compaction alone, but cost about $0.003092 (14.4%) more than leaving compaction off. Context size and cost need separate measurements.

### Usage and cost

We tested two projects twice in each of three modes, for 12 independent sessions and 150 requests. Each row combines four sessions. Estimates use the [per-request CSV](codex-ab.csv) and the prices returned by the gateway’s `/v1/models` endpoint at test time. We matched every response ID against the gateway’s route, model, HTTP 200 status, uncached input, cache reads and writes, and output. These are USD estimates at list prices. We did not verify discounts, plan allowances, or final charges.

| Mode | Requests | Input incl. cache | Cache reads | Uncached input | Output | Input cost | Total cost | Exact lines |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| off · Compaction and MCP disabled | 44 | 1,053,756 | 956,288 | 97,468 | 6,515 | $0.017489 | $0.021398 | 12/12 |
| legacy · Compaction and MCP, no cost check | 53 | 804,413 | 681,984 | 122,429 | 11,991 | $0.020410 | $0.027605 | 12/12 |
| on · Compaction and MCP with a cost check | 53 | 814,638 | 710,656 | 103,982 | 11,268 | $0.017729 | $0.024490 | 11/12 |

Prices per million tokens were $0.15 for uncached input, $0.003 for cache reads, and $0.60 for output. Cache writes were zero. Output already includes reasoning tokens.

```text
USD = ((input - cached) × 0.15 + cached × 0.003 + output × 0.60) / 1,000,000
```

The three comparison groups cost about $0.07349 in total. Including the truncation pilot, recall permission checks, and small diagnostic requests brought the experiment to about $0.10824. This covers only the Codex test runs and excludes development conversations.

| Two runs combined | Off | Compaction alone | Cost-aware | Cost-aware vs. off |
|---|---:|---:|---:|---:|
| Lodash | $0.010374 | $0.016777 | $0.014005 | +35.0% |
| Axios | $0.011025 | $0.010828 | $0.010485 | −4.9% |

- Compared with leaving compaction off, the cost-aware policy reduced total input by 22.7% but added 6,514 uncached input tokens and 4,753 output tokens. Input cost rose by $0.000240 and output cost by $0.002852. The source quiz in turn 3 cost $0.004288 compared with $0.001737, accounting for about 82.5% of the overall gap. Reasoning, retrieved text, and additional requests all contributed.
- Compared with compaction alone, the cost check deferred one cut in each Lodash session so the proxy could compact both long outputs together. The number of cuts fell from 6 to 4 and the estimated rewritten suffix from 21,899 to 3,196 tokens. Both Axios policies made one cut per run. Cache state, model output, and the number of recall calls also affected costs.
- The two batches cost $0.011094 and $0.013396 with the cost check, compared with $0.009567 and $0.011831 with compaction off. We used two public source files and six distinct questions, each asked twice. This controlled review task cannot establish results for all repositories or long coding sessions.

### Retrieving details that earlier prompts did not name

The [harness](../scripts/codex-ab.mjs) ran `codex exec` followed by two `exec resume` calls. In turn 1 the model read lines 1–1050 and 1051–2040 separately, then checked the line count, package metadata, and license. Turn 2 covered the README and file sizes. Both prompts asked only for summaries. Turn 3 introduced three exact source questions and prohibited shell commands, reopening the project, and network access. The prompt supplied neither reference IDs nor search expressions. The checkpoint card itself mentioned recall.

- We used the unmodified npm releases of `lodash.js` from [Lodash 4.17.21](https://www.npmjs.com/package/lodash/v/4.17.21) and `dist/esm/axios.js` from [Axios 1.7.9](https://www.npmjs.com/package/axios/v/1.7.9). The harness checked SHA-256 hashes. No test values were inserted.
- Questions covered lines in the middle of each file. We inspected the first request of turn 3 in every session. All three lines were present before compaction. Both compaction modes removed all three from the request sent upstream. With compaction off they remained visible. The model chose its own MCP references and regular expressions without rereading project files. Each answer had to include the complete line with escapes and punctuation intact. Scoring ignored leading and trailing whitespace.
- The cost-aware group made nine recall calls. The tool retrieved 11/12 target lines and the model reproduced 11/12. In the second Axios run, the model searched for its guess, `stack = []`, and missed `const stack = new Array(10);`. It then answered incorrectly. The group without the cost check also made nine calls and retrieved and reproduced 12/12. The sample is too small to attribute an accuracy change to the cost check.
- In a pilot, missing model-specific CLI metadata caused fallback settings to truncate long output before it reached the proxy. We set `tool_output_token_limit = 20000` and verified the original lines again. In a second setup test, the noninteractive CLI rejected MCP calls that required confirmation. Both compacted sessions returned three lines of UNKNOWN. For the formal runs we allowed the read-only `live_compact_recall` tool through [Codex’s per-tool MCP settings](https://developers.openai.com/codex/config-reference/) in isolated directories. Each tool instance could access only its session’s backups. The user’s Codex configuration remained unchanged. Both pilots are excluded from the comparison.
- Codex sometimes disconnected after receiving the SSE `response.completed` event but before the upstream connection closed. The old proxy could miss usage in that case. We reconciled per-request Codex records with gateway logs. A later fix changed when the proxy records usage and left the compaction policy unchanged.

### Test conditions and reproduction

All groups used Codex CLI 0.178.0, Node 26.15.0, the same model, low reasoning effort, and separate read-only sandboxes and session directories. We alternated the order of the modes across projects and reversed it in the second batch. Each session had a unique ID. We did not flush the shared upstream cache. Model output, cache hits, and request counts can vary. The `legacy` group used the same implementation with the cost check disabled. It does not reproduce an entire earlier release.

We froze the algorithm before reading either project. We used the default cloud thresholds, protected the three most recent completed tool rounds, and set a cache read price ratio of 0.02 with a payback window of six requests. The SHA-256 digests of `src/core/cost.ts` and `src/core/engine.ts` were `2c387035a5537c91aa666f0f768788ba151965b1bf5a990d377e250af1e7736f` and `038b0b4d98eeee39953b1657e9ca3865c3aa1e335540b1196c088483f32a7f29`, respectively. We did not tune parameters against the answers.

Run these commands in a fresh checkout. **The model calls incur charges.** The commands build the project and download public source without running the two packages’ install scripts.

You need Codex CLI and a local gateway (default port 3425). Replace `MODEL_ID` with the full ID from the gateway catalog. The script stops if any of the three rates listed above is missing or differs. Optionally set `USAGE_LOG` to the gateway’s JSONL usage log. Without it the report uses only Codex records.

```bash
npm ci
export LIVE_COMPACT_BENCH_MODEL="MODEL_ID"
node dist/cli.js doctor --model "$LIVE_COMPACT_BENCH_MODEL"
mkdir -p .build/holdout/lodash .build/holdout/axios
(
  cd .build/holdout
  npm pack --ignore-scripts lodash@4.17.21
  npm pack --ignore-scripts axios@1.7.9
  tar -xzf lodash-4.17.21.tgz --strip-components=1 -C lodash package/lodash.js package/package.json package/LICENSE package/README.md
  tar -xzf axios-1.7.9.tgz --strip-components=1 -C axios package/dist/esm/axios.js package/package.json package/LICENSE package/README.md
)
node scripts/codex-ab.mjs lodash on
node scripts/codex-ab.mjs axios off
node scripts/codex-ab.mjs lodash off
node scripts/codex-ab.mjs axios on
node scripts/codex-ab.mjs lodash legacy
node scripts/codex-ab.mjs axios legacy
# Repeat the batch, swapping the first two runs with the next two.
node scripts/report-ab.mjs > .build/measured.csv
if [ -n "${USAGE_LOG:-}" ]; then
  node scripts/report-ab.mjs "$USAGE_LOG" > .build/verified.csv
fi
```

The harness runs one session per invocation, verifies the model and prices, and limits the number of requests. The report combines all sessions under `.build/ab/`. In the CSV, `visible` counts target lines present in each request. Only the last row of a session contains `recovered` and `correct`, the numbers of lines the tool retrieved and the model reproduced correctly. The package excludes raw session records.
