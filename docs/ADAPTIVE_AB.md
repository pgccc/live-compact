# 自适应压缩的 Codex 长短会话对照 / Adaptive compaction in short and long Codex sessions · 2026-12-16

[简体中文](#简体中文) | [English](#english)

## 简体中文

**长会话的逐行准确率持平，按网关用量折算的总费用下降 36.16%。短会话全部保持原文，未观察到可归因于压缩的节省。** 这次只有两个项目，不能据此保证所有任务都不损失准确率。

[长会话 304 笔记录](adaptive-long.csv) · [短会话 56 笔记录](adaptive-short.csv)

### 结果

每一行合计四个独立会话，包括两个项目各两次重复。通过网关逐响应 ID 核对 360/360 笔请求的模型、HTTP 状态、普通输入、缓存读写、输出和推理用量。全部请求使用同一模型，推理档位 low。

| 会话和模式 | 请求 | 输入（含缓存） | 缓存读取 | 未命中 | 输出（含推理） | 其中推理 | 费用估值 | 逐行准确率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 短 · 关闭 | 28 | 735,953 | 630,912 | 105,041 | 5,241 | 1,970 | $0.020793 | 12/12 |
| 短 · 自适应 | 28 | 730,281 | 635,712 | 94,569 | 3,591 | 1,482 | $0.018247 | 12/12 |
| 长 · 关闭 | 152 | 7,726,817 | 7,283,200 | 443,617 | 25,594 | 6,515 | $0.103749 | 23/24 |
| 长 · 自适应 | 152 | 2,819,462 | 2,507,904 | 311,558 | 19,958 | 7,894 | $0.066232 | 23/24 |

测试时网关每百万 token 的标价为普通输入 $0.15、缓存读 $0.003、输出 $0.60。每笔费用按 `(uncached × 0.15 + cached × 0.003 + output × 0.60) / 1,000,000` 计算。缓存写入量为 0。推理已计入输出，自动回填及重放已计入输入，均不重复相加。16 个会话总计约 $0.20902，未核实账户折扣、套餐或最终扣款。

短会话没有提交任何切割或回填。两组实际相差 $0.002546，来自输出长度、缓存命中等运行波动。没有证据说明自适应逻辑能让未改写的短会话更便宜。

长会话累计少花 $0.037516，输入总量减少 63.51%，未命中量减少 29.77%。输入费用从 $0.088392 降至 $0.054257，输出费用从 $0.015356 降至 $0.011975。推理部分反而增加了 1,379 token（约 $0.000827）。加权缓存命中率从 94.26% 降至 88.95%，较小的上下文降低了每次未命中的绝对成本。

| 长会话配对 | 关闭费用 | 自适应费用 | 费用下降 | 准确率（关闭 → 自适应） | 自适应新增切点所在请求 |
|---|---:|---:|---:|---:|---|
| D3 第一次 | $0.029169 | $0.021331 | 26.87% | 6/6 → 6/6 | 8、14、15 |
| D3 第二次 | $0.017299 | $0.014574 | 15.75% | 6/6 → 6/6 | 9、15 |
| Vue 第一次 | $0.033587 | $0.013357 | 60.23% | 5/6 → 6/6 | 9、15 |
| Vue 第二次 | $0.023694 | $0.016971 | 28.37% | 6/6 → 5/6 | 8、15 |

四组长会话均省钱，D3 合计省 22.73%，Vue 省 47.05%。两批合计分别省 44.73%、23.05%。其中 Vue 第二次自适应少答对一条。9 次切割、5 次明确的成本延后均保留在记录中。回填共约 14,742 个估算 token（含重放），未增加额外模型调用。

### 复述差错与缓存波动

长会话提问时，24 个目标在原始请求中全部存在，剔除自动回填后全部从压缩请求消失，回填后 24/24 再次可见。关闭组和自适应组各错一条，均为 Vue 的 `shallowReactiveHandlers` 定义少写了 `/* @__PURE__ */` 注释，发生在不同重复中。使用严格评分，仍计为错误。原文可见不代表模型一定会准确复述。

关闭组第一次 D3 第 38 次、第一次 Vue 第 35 和 38 次请求各有 59,359、52,783 和 53,807 个未命中输入 token。它们放大了组间差异。以下为事后敏感性分析，调整仅对关闭组有利，自适应组费用不变。

| 假设 | 关闭组重算费用 | 自适应组相对节省 |
|---|---:|---:|
| 原始用量 | $0.103749 | 36.16% |
| 将上述三笔共 165,949 个未命中 token 全部改按缓存价计费 | $0.079354 | 16.54% |
| 仅保留每个会话首次请求及四次大文件读取后的请求（第 1、2、3、11、12 次）的实际未命中，其余 132 笔输入全部按缓存价 | $0.071997 | 8.01% |

这些计算没有消除模型随机性、并发竞争或缓存差异，也不是未来收益的置信区间。若同一份历史长时间原样复用，或经常需要返回大量省略细节，结果可能不同。

### 实验设计

- 两组均通过 Codex CLI 0.178.0 和同一网关，固定模型、low 推理、20,000 工具输出上限。关闭组与自适应组使用同一代理，区别只有 `enabled`。没有向引擎传入模型价格、缓存率、预测窗口、测试长度或答案。两组均不挂载 MCP，测试本地自动回填。模型请求只允许指定模型，价格目录查询不产生推理调用。
- 算法先冻结，再用 npm 下载此前没有用于本项目调参的 Vue 3.5.13 和 D3 7.9.0 发布源码。未注入测试标记。用 `shasum -a 256 src/core/*.ts src/proxy/*.ts src/protocols/responses.ts | shasum -a 256` 校验，摘要为 `2f32a20b4aa9404a32be991bcca3d293191b5e3eecdc95f8a3d5f2c4d4f42cff`。两个项目的代码哈希、分段和问题见 [任务定义](../scripts/long-case.mjs)。
- 短会话第一轮分两次读源码并检查包信息和许可，第二轮提问，合计 5 条命令和 7 个模型请求。长会话以同样的任务开头，又读两段源码并检查发布、加载、测试入口、类型、错误处理、兼容性和许可。第 11、12 轮才提出原文核对问题，合计 26 条命令和 38 个模型请求。每次提问要求给出三行指定标识符的完整赋值定义，禁止调用工具。此前任务未点名这些标识符。
- 每项目、每长度、每模式各运行两次，第二批交换启动顺序，各自使用独立会话、存储和编号。存在并发和批次重叠，上游缓存冷热无法完全控制。每个项目长会话 6 个目标，短会话复用前 3 个目标。评分只去掉行首尾空白，不放宽标点、声明或转义。只测这些具体问题，没有人工评估之前的所有审阅结论，也不能推断其他模型、服务商和所有长度的表现。

### 自适应判断

价格从当前上游模型目录按 ID 精确匹配，无有效价格不新增压缩。用 `cached / min(previousInput, input)` 估计可复用的前缀命中率，最大取 1。首次、无缓存计量或刚切割的响应不更新该估计。按旧值 75%、新值 25% 平滑得到 h，初始按全命中。这样能区分新增输入和已有内容未命中。

令 r 为缓存读价除以普通输入价，预计下次读取的相对成本取 `r + 0.25 × (1 − r) × (1 − h)`。较小的权重用于降低偶发未命中的影响。每个会话按模型单独累计成功请求数 k。前两次请求只观察，若 r 低于 10% 且 h 高于 75%，前七次只观察。回收窗口取 `1 + 2 × (k − 4)`，截在 1–24 之间。它是启发式估计，不知道会话何时结束。

每次评估都扣除失去的缓存折扣、回填及其后续重放费用、最近输出长度平滑值对应的额外输出成本（含推理，预算截在 128–1,024 token）。同一请求的后续切割不重复收取前缀失效成本。若还有可用的 MCP 召回工具，额外预留一次缓存前缀读取。自动召回优先匹配标识符定义，把相邻源码、缩进及声明以独立证据段保留在问题之前。每个问题上限仍为 512 个估算 token。

### 复现与数据

请在新的源码目录运行，避免混入旧会话。下列模型测试**会产生实际费用**。

复测需要 Codex CLI 和本地网关（默认端口 3425）。将 `MODEL_ID` 替换为网关目录中的完整模型 ID。脚本会核对上文列出的三项单价，报价缺失或不符时停止。可选的 `USAGE_LOG` 指向网关的 JSONL 用量日志，未设置时只汇总 Codex 记录。

```bash
npm ci
export LIVE_COMPACT_BENCH_MODEL="MODEL_ID"
node dist/cli.js doctor --model "$LIVE_COMPACT_BENCH_MODEL"
mkdir -p .build/adaptive-src/vue .build/adaptive-src/d3
(
  cd .build/adaptive-src
  npm pack --ignore-scripts vue@3.5.13
  npm pack --ignore-scripts d3@7.9.0
  tar -xzf vue-3.5.13.tgz --strip-components=1 -C vue package/dist/vue.global.js package/package.json package/README.md package/LICENSE
  tar -xzf d3-7.9.0.tgz --strip-components=1 -C d3 package/dist/d3.js package/package.json package/README.md package/LICENSE
)
for length in long short; do
  for order in "d3:auto d3:off vue:off vue:auto" "vue:auto vue:off d3:off d3:auto"; do
    for pair in $order; do
      node scripts/codex-ab.mjs "${pair%:*}" "${pair#*:}" "$length" &
    done
    wait
  done
done
node scripts/report-ab.mjs --adaptive --short "${USAGE_LOG:-}" > .build/short.csv
node scripts/report-ab.mjs --adaptive "${USAGE_LOG:-}" > .build/long.csv
```

循环使用 Bash 语法，方便分批复测。省略网关日志路径时只汇总 Codex 记录。[代理与客户端测量](../scripts/codex-ab.mjs) 和 [汇总脚本](../scripts/report-ab.mjs) 会分别检查模型、单价和逐请求记录。记录中的 `reuse` 为决策前可复用前缀命中率，`forecast` 和 `reserve` 为折算后的普通输入 token 估值。`evidenceTokens` 含已回填片段的重放。每轮 `probeResults` 用 Y/N 表示精确复述结果，`withoutRecall`、`fromRecall`、`visible` 分别统计普通历史、自动摘录和最终上游请求中存在的目标行数。最后一个请求上的 `correct`、`recovered` 是整个会话累计量。

---

## English

**In long sessions, adaptive compaction reduced estimated cost by 36.16% and matched the control group’s exact-line score. In short sessions, the proxy left every request unchanged, so we cannot attribute any savings to compaction.** The study covered two projects. Accuracy may differ on other tasks.

[304 long-session requests](adaptive-long.csv) · [56 short-session requests](adaptive-short.csv)

### Results

Each row combines four independent sessions, two runs per project. We matched all 360 requests to the gateway logs by response ID and verified the model, HTTP status, uncached input, cache reads and writes, output, and reasoning tokens. All sessions used the same model with reasoning effort set to `low`.

| Session and mode | Requests | Input incl. cache | Cache reads | Uncached input | Output incl. reasoning | Reasoning | Estimated cost | Exact lines |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Short · Off | 28 | 735,953 | 630,912 | 105,041 | 5,241 | 1,970 | $0.020793 | 12/12 |
| Short · Adaptive | 28 | 730,281 | 635,712 | 94,569 | 3,591 | 1,482 | $0.018247 | 12/12 |
| Long · Off | 152 | 7,726,817 | 7,283,200 | 443,617 | 25,594 | 6,515 | $0.103749 | 23/24 |
| Long · Adaptive | 152 | 2,819,462 | 2,507,904 | 311,558 | 19,958 | 7,894 | $0.066232 | 23/24 |

At the time of the test, the gateway listed prices per million tokens of $0.15 for uncached input, $0.003 for cache reads, and $0.60 for output. We priced each request as `(uncached × 0.15 + cached × 0.003 + output × 0.60) / 1,000,000`. There were no cache writes. Output includes reasoning, and input includes retrieved excerpts and replays. We counted each once. The 16 sessions cost an estimated $0.20902. We did not verify account discounts, plan allowances, or final charges.

In short sessions, the proxy made no cuts and inserted no excerpts. Differences in output length and cache hits can explain the $0.002546 gap. These runs provide no evidence that adaptive mode lowers the cost of requests it leaves unchanged.

Long sessions saved $0.037516 in total. Input fell 63.51% and uncached input fell 29.77%. Estimated input cost dropped from $0.088392 to $0.054257 and output cost from $0.015356 to $0.011975. Reasoning increased by 1,379 tokens, about $0.000827. The weighted cache hit rate fell from 94.26% to 88.95%, but the smaller context limited the number of tokens exposed to a cache miss.

| Long-session pair | Off | Adaptive | Savings | Exact lines (off → adaptive) | Requests that introduced cuts |
|---|---:|---:|---:|---:|---|
| D3, run 1 | $0.029169 | $0.021331 | 26.87% | 6/6 → 6/6 | 8, 14, 15 |
| D3, run 2 | $0.017299 | $0.014574 | 15.75% | 6/6 → 6/6 | 9, 15 |
| Vue, run 1 | $0.033587 | $0.013357 | 60.23% | 5/6 → 6/6 | 9, 15 |
| Vue, run 2 | $0.023694 | $0.016971 | 28.37% | 6/6 → 5/6 | 8, 15 |

Adaptive mode cost less in all four pairs. Combined savings were 22.73% for D3 and 47.05% for Vue. Savings by batch were 44.73% and 23.05%. In the second Vue run, adaptive mode reproduced one fewer line correctly. The logs record nine cuts and five decisions to defer a cut on cost grounds. Automatic recall inserted an estimated 14,742 tokens including replays, with no extra model calls.

### Errors in quoted lines and variation in cache hits

All 24 target lines were present in the original long-session requests at quiz time. Removing the recall blocks from the compacted requests left none of the target lines visible. Restoring the blocks brought back all 24. Both groups missed one line, in different runs. Each omitted the `/* @__PURE__ */` comment from Vue’s `shallowReactiveHandlers` definition. Both omissions counted as errors. A model can see the source and still reproduce it incorrectly.

In the control group, request 38 of the first D3 run had 59,359 uncached input tokens. Requests 35 and 38 of the first Vue run had 52,783 and 53,807 respectively. These misses widened the cost gap. The following post hoc sensitivity analysis gives the control group more favorable pricing while holding adaptive costs fixed.

| Assumption | Repriced control | Adaptive savings |
|---|---:|---:|
| Recorded usage | $0.103749 | 36.16% |
| Price all 165,949 uncached tokens in those three requests as cache hits | $0.079354 | 16.54% |
| Keep actual misses only for each session’s first request and the four requests after large reads (requests 1, 2, 3, 11, 12). Price all input in the remaining 132 requests as cache hits. | $0.071997 | 8.01% |

These scenarios do not control for model randomness, concurrency, or cache state. They do not give a confidence interval for future savings. Results may differ when the same history stays cached for a long time or when users often need large portions of omitted text.

### Study design

- Both groups used Codex CLI 0.178.0, the same gateway and model, low reasoning effort, and a 20,000-token tool output limit. Only `enabled` differed between proxy configurations. The engine received no preset prices, hit rate, forecast window, test length, or answers. Both groups ran without MCP to isolate local recall. The harness allowed only the selected model. Price catalog lookups made no inference calls.
- We froze the algorithm before downloading the npm releases of Vue 3.5.13 and D3 7.9.0. Neither project had been used for tuning. We inserted no test markers. The command `shasum -a 256 src/core/*.ts src/proxy/*.ts src/protocols/responses.ts | shasum -a 256` produced `2f32a20b4aa9404a32be991bcca3d293191b5e3eecdc95f8a3d5f2c4d4f42cff`. The [task definitions](../scripts/long-case.mjs) contain the project hashes, source ranges, and questions.
- Short sessions began with two source reads and checks of package metadata and licensing. The quiz came in turn 2. Each session used five commands and seven model requests. Long sessions started the same way, then read two more source ranges and reviewed packaging, loading, test entry points, types, errors, compatibility, and licensing. The quizzes came in turns 11 and 12, after 26 commands and with 38 model requests in total. Each quiz asked for three complete assignment lines by identifier and prohibited tool calls. Earlier prompts did not name the identifiers.
- Each project, length, and mode combination ran twice, with launch order reversed in the second batch. Sessions had separate storage and IDs. Runs overlapped, so we could not fully control the upstream cache. Each project had six long-session targets. Short sessions reused the first three. Scoring ignored only leading and trailing whitespace. Punctuation, declarations, and escapes had to match. We did not grade all earlier review conclusions. The results cover only these questions and settings.

### How the adaptive policy works

The proxy looks up an exact model ID in the upstream catalog. Without a valid price it makes no new cuts. It estimates prefix reuse as `cached / min(previousInput, input)`, capped at 1. The first response, responses without cache metrics, and responses to requests that introduced cuts do not update the estimate. The smoothed value h starts at full reuse and gives 75% weight to the previous estimate and 25% to the new sample. This prevents newly appended input from counting as a miss on reusable history.

Let r be the cache read price divided by the uncached input price. The estimated relative cost of the next read is `r + 0.25 × (1 − r) × (1 − h)`. The small weight limits the impact of occasional misses. The proxy counts successful requests k separately for each session and model. It observes the first two requests without making new cuts. If r is below 10% and h exceeds 75%, this observation period extends to the first seven requests. The payback window is `1 + 2 × (k − 4)`, bounded to 1–24 requests. It is a heuristic because the session’s end is unknown.

The estimate deducts the lost cache discount, the cost of recalled excerpts and their replays, and an allowance for extra output including reasoning. The output allowance uses a smoothed recent output length bounded to 128–1,024 tokens. Only the first cut in a request incurs the prefix invalidation cost. When an MCP recall tool is available, the policy also reserves one cached prefix read. Automatic recall favors identifier definitions and inserts nearby source with indentation and declarations intact in a separate evidence block before the question. The limit is 512 estimated tokens per question.

### Reproduction and data

Use a fresh checkout to keep previous sessions out of the totals. **The model calls below incur charges.**

You need Codex CLI and a local gateway (default port 3425). Replace `MODEL_ID` with the full ID from the gateway catalog. The script stops if any of the three rates listed above is missing or differs. Optionally set `USAGE_LOG` to the gateway’s JSONL usage log. Without it the report uses only Codex records.

```bash
npm ci
export LIVE_COMPACT_BENCH_MODEL="MODEL_ID"
node dist/cli.js doctor --model "$LIVE_COMPACT_BENCH_MODEL"
mkdir -p .build/adaptive-src/vue .build/adaptive-src/d3
(
  cd .build/adaptive-src
  npm pack --ignore-scripts vue@3.5.13
  npm pack --ignore-scripts d3@7.9.0
  tar -xzf vue-3.5.13.tgz --strip-components=1 -C vue package/dist/vue.global.js package/package.json package/README.md package/LICENSE
  tar -xzf d3-7.9.0.tgz --strip-components=1 -C d3 package/dist/d3.js package/package.json package/README.md package/LICENSE
)
for length in long short; do
  for order in "d3:auto d3:off vue:off vue:auto" "vue:auto vue:off d3:off d3:auto"; do
    for pair in $order; do
      node scripts/codex-ab.mjs "${pair%:*}" "${pair#*:}" "$length" &
    done
    wait
  done
done
node scripts/report-ab.mjs --adaptive --short "${USAGE_LOG:-}" > .build/short.csv
node scripts/report-ab.mjs --adaptive "${USAGE_LOG:-}" > .build/long.csv
```

Run the loops in Bash to reproduce the batches. The [client and proxy harness](../scripts/codex-ab.mjs) and [report script](../scripts/report-ab.mjs) check model identity, prices, and individual requests. In the CSV, `reuse` is the estimated prefix hit rate before the decision. `forecast` and `reserve` are estimates in uncached input token equivalents. `evidenceTokens` includes replays of previously retrieved excerpts. For each quiz, `probeResults` marks exact matches with Y and misses with N. The fields `withoutRecall`, `fromRecall`, and `visible` count target lines in ordinary history, recalled excerpts, and the final upstream request. On the last request, `correct` and `recovered` give session totals.
