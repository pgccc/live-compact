# Live Compact 实测报告与数据对比 / Live Compact benchmark results

[简体中文](#简体中文) | [English](#english)

## 简体中文

[Codex 三组线上对照与费用明细](CODEX_AB.md#简体中文) 单独报告了网关用量和 MCP 主动召回。

### 2026-12-16 复核与离线对照

#### 旧报告能证明什么

下文第 1–3 节记录历史版本的一次 Codex 会话。逐轮输入与逐刀净省的算术合计一致。仓库没有当次原始请求、模型答卷、判分脚本或完整卡片，无法核对每题答案在提问前是否已经被切走，也无法独立重跑该次在线 A/B。

- 被测文件名、常量与压缩器移植所参考的项目高度重叠，原文件未随报告提供。初始提交 `17c8613` 已用 `SMALL_TOOL_CHARS` 和 `TOOL_BUDGET` 控制摘录长度，早于报告提交 `5d222d7`。未发现按这些题名、文件名或答案改写输出的分支。压缩器内部常量不会自动发送给模型。
- 实测又用于修改云端识别和批量门槛，任务与开发过程有重叠。多数常量在前几轮被要求提取，答案可能留在助手回复、未切历史或卡片里。6/6 仅代表这次回忆测验，不能推出任意中段细节都能保留。
- 按历史表，少读了 403,968 个缓存 token，多用了 49,778 个未命中 token。假设只计这两类输入、单价不随上下文变化，缓存读单价需要高于未命中单价的 **12.32%**，这次输入费用才会下降。未计输出、缓存写入、召回和延迟。

#### 离线实验

在源码仓库执行 `npm ci` 和 `npm run bench -- 1`。对比旧版时，把同一份 `scripts/bench.mjs` 放到 `a7ab350` 的 `scripts/` 下，使用同一份锁文件构建后运行 `node scripts/bench.mjs 1`。种子 1、99、1677 在新版得到相同的下表结果。表中按单个种子报告，不把重复使用的文件当成独立样本。

脚本从锁定版本的 `@types/node` 中取 fs、net、http、process 声明文件，每份截取前 42,000 个字符。每组放入四对随机键值，首尾各一对，中间两对位置随机。中英文问题交替，只提及一个中段键名，不含答案。附加三个受保护工具轮，再用默认阈值、云端策略处理 Responses 请求。直接检查发出请求中是否包含随机值，另用已知引用和键名查备份。

| 单个种子，32 组 | 旧版 a7ab350 | 当前实现 |
|---|---:|---:|
| 开头 / 末尾值可见 | 各 32/32 | 各 32/32 |
| 问题点名的中段值可见 | 0/32 | 32/32 |
| 未点名的中段值可见 | 0/32 | 0/32 |
| 脚本按键查询备份命中 | 128/128 | 128/128 |
| 单长读取组累计估算输入，原始 788,184 | 428,584 | 430,112 |
| 另测三次连续长读取，原始 47,336 | 36,173 | 13,876 |
| 连续长读取新增卡片数 / 估算重写后缀 | 1 / 13,128 | 3 / 13,623 |

旧版从最新可压缩长读取开始，早先读取会留在检查点左侧。新版从最早符合条件的长读取开始，单个样例的输入缩减比例从 23.6% 提高到 70.7%，重写后缀增加 495。单长读取组为了保留匹配行，平均每组多约 48 个估算 token。

匹配仅检查切卡时最新真实用户文本前 4,096 个字符里的 ASCII 标识符（至少 4 个字符、区分大小写），在不超过 240 个字符的中段行里优先选出现次数少的词，每个词取首次出现行。最多增加两行，沿用 2,400 字符的工具摘录预算。重复定义、普通中文描述、超长单行、仅引用卡和制卡后才提出的问题仍可能需要主动召回。

这是针对实现行为的回归测试，开发中使用了这些样例。它不测模型是否知道该调用召回工具、回答是否正确或实际账单变化。下一步可冻结算法后用未参与调参的真实会话，分开测试关闭压缩、仅卡片、卡片加召回，统一记录答题准确率、工具次数、上游 usage 及费用。

---

### 1. 历史实验环境与口径

- **测试日期**：2026-12-08
- **代码基线**：`live-compact` commit `85844fa`（Phase A + B + C 全部完成并通过 34/34 单元测试）
- **被测客户端**：Codex CLI（通过 `acpx` 持久化多轮会话，仅接入 Codex，未修改 Claude / AGY / Magpie 配置）
- 两组使用同一个云端模型。
- **接入链路**：`Codex CLI → live-compact-proxy → 网关`
- **配置参数**：
  - **Baseline (OFF)**：`LIVE_COMPACT_ENABLED=false`（100% 透明直通，不改写任何字节，仅观测上游 SSE Usage）
  - **Live Compact (ON)**：`LIVE_COMPACT_ENABLED=true`, `minTokens=20000`, `keepRounds=3`, `chunkMin=1000`, `chunkMax=32000`, `urgentTokens=48000`, `engine=auto`（自动识别为 `cloud` 模式）, `agents=["codex"]`
- **测试任务（6 轮同口径大文件审计 + 跨轮回忆测验）**：
  - Turn 1：`cat plan.js`（62 KB），提取 `RAIL_TOKENS`、`TRUNK_SCOPE`、`TOOL_BUDGET`
  - Turn 2：`cat raw.js`（51 KB），提取 `PRUNE_MARKER` 与 `rawName()`
  - Turn 3：`sed -n '1,1200p' shadow.js`，提取 `ROTATION_LOCK`、`ROTATION_OWNER`
  - Turn 4：`sed -n '1201,2400p' shadow.js`，总结轮转与 ACL 策略
  - Turn 5：`sed -n '1,1200p' index.js`，提取 `SPINE_SOURCE_KIND` 与 `HOST_INJECTED_MESSAGE_KINDS`
  - Turn 6：**无磁盘读取 6 题精确回忆测验**（覆盖 Turn 1–5 常量，含 Turn 1 未在回答中提及、位于 `plan.js` 中段的 `SMALL_TOOL_CHARS=512`）

---

### 2. 核心数据对比表

#### 2.1 总体指标对照（Baseline OFF vs Live Compact ON）

| 指标 | Baseline (OFF) | Live Compact (ON) | 变化 / 差异 |
|---|---:|---:|---:|
| **6 题回忆准确率** | **6 / 6 (100%)** | **6 / 6 (100%)** | 本次测验持平 |
| **总输入 Tokens（含缓存读）** | 1,154,365 | **800,175** | **-30.7% (-354,190)** |
| **末轮上下文窗口（Turn 6 总输入）** | 92,928 | **52,188** | **-43.8% (-40,740)** |
| **峰值单轮累计输入（Turn 5）** | 348,829 | **107,720** | **-69.1% (-241,109)** |
| **缓存读取 Tokens (`cache_read`)** | 1,060,224 | 656,256 | -38.1% |
| **未命中输入 Tokens (`uncached`)** | 94,141 | 143,919 | +49,778（切点一次性重写代价） |
| **全程加权 KV 缓存命中率** | 91.84% | 82.01% | -9.83 pp（稳定后 Turn 5/6 达 90.3% / 99.3%） |
| **小切刀数 / 确定性重放次数** | 0 / 0 | **5 刀 / 20 次重放** | — |
| **五次切割净省估算 Tokens** | 0 | **33,627** | — |
| **代理重写后缀 Tokens (`rewriteTokens`)** | 0 | 77,836 | — |
| **代理压缩总耗时 (`compactMs`)** | 0 ms | **102.32 ms**（22 次请求，均 **4.65 ms/req**） | 几乎零延迟 |
| **6 轮总墙钟时间** | 74.18 s | 80.20 s | +6.02 s（主要在 Turn 1 波动 +11.6 s；Turn 5/6 更快） |

#### 2.2 逐轮明细对比（Turn 1 → Turn 6）

| 轮次 | Baseline 总输入 | Live Compact 总输入 | 总输入变化 | Baseline 缓存命中 | Live Compact 缓存命中 | Baseline 耗时 | Live Compact 耗时 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Turn 1** (`plan.js`) | 91,818 | 92,800 | +1.1% | 57.2% | 56.3% | 18.8 s | 30.4 s |
| **Turn 2** (`raw.js`) | 140,413 | 143,297 | +2.1% | 90.5% | 90.7% | 12.2 s | **9.7 s** |
| **Turn 3** (`shadow.js` 1–1200) | 183,253 | 178,405 | -2.6% | 92.0% | 82.2%（触发首次小切） | 11.6 s | **10.7 s** |
| **Turn 4** (`shadow.js` 1201–2400) | 297,124 | **225,765** | **-24.0%** | 95.2% | 79.0%（触发后续小切） | 13.2 s | 14.9 s |
| **Turn 5** (`index.js` 1–1200) | 348,829 | **107,720** | **-69.1%** | 96.4% | **90.3%**（未命中 10,440 < 12,445） | 13.1 s | **9.5 s (-27.5%)** |
| **Turn 6**（6 题回忆测验） | 92,928 | **52,188** | **-43.8%** | 99.9% | **99.3%** | 5.3 s | **5.1 s (-3.8%)** |

#### 2.3 逐刀切割明细（`cuts.jsonl` 原始记录）

| 刀次 | 引用 ID (`refId`) | 原始消息区间 | 原始 Tokens | 卡片 Tokens | 净省 Tokens |
|---:|---|---|---:|---:|---:|
| #1 | `cut_mxev17yl_ad8a13d5` | `[13..15]` | 11,244 | 301 | **10,943** |
| #2 | `cut_mxev1e25_cf5bab7d` | `[16..17]` | 4,363 | 346 | **4,017** |
| #3 | `cut_mxev1g7q_40abb76a` | `[20..22]` | 13,272 | 272 | **13,000** |
| #4 | `cut_mxev1hx7_2df92be3` | `[23..24]` | 1,469 | 322 | **1,147** |
| #5 | `cut_mxev1pxt_1c591a9c` | `[27..29]` | 4,815 | 295 | **4,520** |
| **合计** | 5 刀（20 次确定性重放） | — | **35,163** | **1,536** | **33,627** |

---

### 3. 实测表现分析与工程洞察

1. **真实压缩效率与速度**：
   - 在完全不调用额外模型、本地平均仅耗 **4.65 ms/req** 的前提下，将第 5 轮总输入压降 **69.1%**、末轮窗口压降 **43.8%**，第 5 轮墙钟速度反超 Baseline **27.5%**（9.5 s vs 13.1 s），且 6 题跨轮精确回忆保持 **6/6**。
2. **开发过程中通过真实狗粮发现并修复的两个根因**：
   - **Codex `zstd` 压缩请求体**：Codex CLI 发往 `/backend-api/codex/responses` 的 POST body 默认带压缩编码；Phase A 新增 Node 内置 `node:zlib`（`zstd`/`gzip`/`br`/`deflate`）透明解压后，代理拦截与重放 100% 生效。
   - **网关回环地址被误判为 `local` 引擎**：在 Phase B 狗粮实测中，回环地址触发了 `local` 模式（49 轮切了 45 刀、缓存命中仅 75.5%）；Phase C 修复 `resolveEngineMode` 对本机网关后云端模型的识别并提高云端批切门槛至 `8,000` tokens 后，6 轮长文件会话仅切 5 刀，稳定后 Turn 5/6 缓存命中回升至 **90.3% / 99.3%**。
3. **短会话 vs 长会话的缓存盈亏边界（透明结论）**：
   - 在仅 6 轮的短会话中，Turn 3–4 切分造成的一次性后缀缓存重写使累计 `uncached` 输入从 `94,141` 增至 `143,919`（`+49,778`）；Turn 5 的单轮 `uncached` 低于 Baseline（`10,440` vs `12,445`）。按表中命中率估算，Turn 6 的未命中量反而更高。
   - 同时观察到切点 #4 仅切 `1,469` tokens（因总上下文越过 `urgentTokens=48,000` 解除了 8k 批切门槛）。后续若追求更极致云端费用，可将云端默认 `urgentTokens` 调高至 `80,000` 或为 `urgent` 模式保留最小批切门槛（如 `4,000` tokens），进一步减少小刀次数。
4. **验证边界声明**：
   - 端到端真实模型流量仅实测了 **Codex CLI** 经独立代理串联网关的链路；
   - **Anthropic Messages（Claude Code / Claude Desktop）**、**OpenAI Chat / Gemini（AGY 网关模式）**、**AGY 1P PostToolUse Hook**、**Magpie 原生 `magpie.hooks.ts`（已验证 Bun 1.4.3 零构建原生加载）** 与 **MCP Recall/Status/List** 均通过完整单元测试与本地回环集成测试（34/34 通过），尚未接入真实 Claude / AGY 线上会话。

---

## English

The [three-way Codex comparison and cost breakdown](CODEX_AB.md#english) reports gateway usage and model-initiated MCP recall separately.

### Review and offline comparison · 2026-12-16

#### What the original report establishes

Sections 1–3 below document a single historical Codex comparison. The per-turn input counts and the net savings from individual cuts add up to the reported totals. The repository does not contain the original requests, model answers, scoring script, or complete cards. We cannot determine whether each answer had already been removed by quiz time or independently reproduce that online run.

- The filenames and constants overlap substantially with those in the project that inspired this port. The report did not include the original files. The initial commit `17c8613` already used `SMALL_TOOL_CHARS` and `TOOL_BUDGET` to limit excerpt length, before the report in `5d222d7`. We found no branches that rewrote output for these questions, filenames, or answers. Internal constants do not automatically enter the model’s context.
- The developers also used the exercise to refine cloud detection and batching thresholds. Most constants had already been requested in earlier turns. Answers could have remained in assistant replies, untouched history, or cards. The 6/6 score establishes performance on this quiz alone. Arbitrary details in the middle of long outputs may still be lost.
- The historical comparison recorded 403,968 fewer cached input tokens and 49,778 more uncached tokens. With fixed prices and only these two input categories, the run saves money when the cache read rate exceeds **12.32%** of the uncached rate. This calculation excludes output, cache writes, recall, and latency.

#### Offline experiment

Run `npm ci` and `npm run bench -- 1` in the repository. To compare the earlier implementation, put the same `scripts/bench.mjs` under `scripts/` in a checkout of `a7ab350`, build with the same lockfile, and run `node scripts/bench.mjs 1`. Seeds 1, 99, and 1677 gave identical results for the newer implementation. The table reports one seed because reusing the same files does not yield independent samples.

The script takes the first 42,000 characters from each of the fs, net, http, and process declaration files in the pinned version of `@types/node`. Each case adds four random key-value pairs, one at each end and two at random positions in the middle. Prompts alternate between Chinese and English. They name one middle key and omit its value. The script appends three protected tool rounds and processes a Responses request with the default thresholds and cloud policy. It checks whether the outgoing request contains each random value, then separately queries the backup with a known reference and key.

| One seed, 32 cases | Earlier version a7ab350 | Newer implementation |
|---|---:|---:|
| First and last values visible | 32/32 each | 32/32 each |
| Named middle value visible | 0/32 | 32/32 |
| Unnamed middle value visible | 0/32 | 0/32 |
| Successful backup lookups by key | 128/128 | 128/128 |
| Estimated input across single-read cases, originally 788,184 | 428,584 | 430,112 |
| Separate three-read case, originally 47,336 | 36,173 | 13,876 |
| New cards / estimated rewritten suffix in the three-read case | 1 / 13,128 | 3 / 13,623 |

The earlier planner cut the newest eligible long read first, leaving older reads to the left of the checkpoint. Starting with the oldest eligible read raised the input reduction in the three-read example from 23.6% to 70.7% and added 495 tokens to the rewritten suffix. In single-read cases, retaining matching lines cost about 48 extra estimated tokens per case.

At card creation time, the matcher examines ASCII identifiers of at least four characters in the first 4,096 characters of the latest genuine user message. Matches are case-sensitive. Among middle lines no longer than 240 characters, it favors rare terms and takes the first occurrence of each. It adds at most two lines within the existing 2,400-character tool excerpt budget. Repeated definitions, ordinary Chinese descriptions, long single lines, pointer-only cards, and questions asked after card creation may still require explicit recall.

The developers used these cases during implementation. This regression test measures text retention and lookup behavior. It cannot tell whether the model will invoke recall, answer correctly, or cost less. A stronger follow-up would freeze the algorithm before selecting new real sessions and compare compaction off, cards alone, and cards with recall using the same accuracy, tool count, upstream usage, and cost metrics.

---

### 1. Historical setup and measurements

- **Test date** was 2026-12-08.
- **Baseline commit** was `85844fa` of `live-compact`. Phases A, B, and C were complete and 34/34 unit tests passed.
- **Client** was Codex CLI with a persistent multi-turn session managed by `acpx`. Only Codex was connected. Claude, AGY, and Magpie configurations remained unchanged.
- Both groups used the same cloud model.
- **Request path** was `Codex CLI → live-compact-proxy → gateway`.
- **Configuration**
  - **Baseline (OFF)** used `LIVE_COMPACT_ENABLED=false`. The proxy passed through 100% of request bytes unchanged and recorded usage from upstream SSE events.
  - **Live Compact (ON)** used `LIVE_COMPACT_ENABLED=true`, `minTokens=20000`, `keepRounds=3`, `chunkMin=1000`, `chunkMax=32000`, `urgentTokens=48000`, `engine=auto` (resolved to `cloud`), and `agents=["codex"]`.
- **Six-turn source review and recall quiz**
  - Turn 1 ran `cat plan.js` (62 KB) and asked for `RAIL_TOKENS`, `TRUNK_SCOPE`, and `TOOL_BUDGET`.
  - Turn 2 ran `cat raw.js` (51 KB) and asked for `PRUNE_MARKER` and `rawName()`.
  - Turn 3 ran `sed -n '1,1200p' shadow.js` and asked for `ROTATION_LOCK` and `ROTATION_OWNER`.
  - Turn 4 ran `sed -n '1201,2400p' shadow.js` and asked for a summary of rotation and ACL policies.
  - Turn 5 ran `sed -n '1,1200p' index.js` and asked for `SPINE_SOURCE_KIND` and `HOST_INJECTED_MESSAGE_KINDS`.
  - Turn 6 asked six exact-recall questions covering turns 1–5 **without disk reads**. One target was `SMALL_TOOL_CHARS=512`, located in the middle of `plan.js` and absent from the turn 1 answer.

---

### 2. Results

#### 2.1 Overall comparison

| Metric | Baseline (OFF) | Live Compact (ON) | Change or observation |
|---|---:|---:|---|
| **Six-question recall accuracy** | **6 / 6 (100%)** | **6 / 6 (100%)** | Tied on this quiz |
| **Total input tokens including cache reads** | 1,154,365 | **800,175** | **-30.7% (-354,190)** |
| **Final context window (turn 6 total input)** | 92,928 | **52,188** | **-43.8% (-40,740)** |
| **Input in the baseline’s busiest turn (turn 5)** | 348,829 | **107,720** | **-69.1% (-241,109)** |
| **Cache read tokens (`cache_read`)** | 1,060,224 | 656,256 | -38.1% |
| **Uncached input tokens (`uncached`)** | 94,141 | 143,919 | +49,778 from rewriting the suffix after cuts |
| **Weighted KV cache hit rate** | 91.84% | 82.01% | -9.83 pp. Turns 5 and 6 reached 90.3% and 99.3%. |
| **Cuts / deterministic replays** | 0 / 0 | **5 cuts / 20 replays** | — |
| **Estimated net tokens saved by five cuts** | 0 | **33,627** | — |
| **Rewritten suffix tokens (`rewriteTokens`)** | 0 | 77,836 | — |
| **Total proxy compaction time (`compactMs`)** | 0 ms | **102.32 ms** over 22 requests, **4.65 ms/req** | Small proxy overhead |
| **Wall time across six turns** | 74.18 s | 80.20 s | +6.02 s overall. Turn 1 accounted for +11.6 s. Turns 5 and 6 were faster. |

#### 2.2 Per-turn comparison

| Turn | Input, off | Input, on | Change | Cache hit rate, off | Cache hit rate, on | Time, off | Time, on |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Turn 1** (`plan.js`) | 91,818 | 92,800 | +1.1% | 57.2% | 56.3% | 18.8 s | 30.4 s |
| **Turn 2** (`raw.js`) | 140,413 | 143,297 | +2.1% | 90.5% | 90.7% | 12.2 s | **9.7 s** |
| **Turn 3** (`shadow.js` 1–1200) | 183,253 | 178,405 | -2.6% | 92.0% | 82.2% (first cut) | 11.6 s | **10.7 s** |
| **Turn 4** (`shadow.js` 1201–2400) | 297,124 | **225,765** | **-24.0%** | 95.2% | 79.0% (further cuts) | 13.2 s | 14.9 s |
| **Turn 5** (`index.js` 1–1200) | 348,829 | **107,720** | **-69.1%** | 96.4% | **90.3%** (10,440 uncached vs. 12,445) | 13.1 s | **9.5 s (-27.5%)** |
| **Turn 6** (six-question recall quiz) | 92,928 | **52,188** | **-43.8%** | 99.9% | **99.3%** | 5.3 s | **5.1 s (-3.8%)** |

#### 2.3 Individual cuts recorded in `cuts.jsonl`

| Cut | Reference ID (`refId`) | Original message range | Original tokens | Card tokens | Net tokens saved |
|---:|---|---|---:|---:|---:|
| #1 | `cut_mxev17yl_ad8a13d5` | `[13..15]` | 11,244 | 301 | **10,943** |
| #2 | `cut_mxev1e25_cf5bab7d` | `[16..17]` | 4,363 | 346 | **4,017** |
| #3 | `cut_mxev1g7q_40abb76a` | `[20..22]` | 13,272 | 272 | **13,000** |
| #4 | `cut_mxev1hx7_2df92be3` | `[23..24]` | 1,469 | 322 | **1,147** |
| #5 | `cut_mxev1pxt_1c591a9c` | `[27..29]` | 4,815 | 295 | **4,520** |
| **Total** | 5 cuts (20 deterministic replays) | — | **35,163** | **1,536** | **33,627** |

---

### 3. Interpretation and engineering findings

1. **Compaction and latency.** The proxy used no additional model calls and averaged **4.65 ms/req** locally. Input fell **69.1%** in turn 5 and **43.8%** in the final window. Turn 5 took **27.5%** less time (9.5 s vs. 13.1 s). Both groups answered **6/6** recall questions correctly.
2. **Two issues found during development**
   - **Compressed Codex requests.** The tested Codex CLI sent `zstd`-encoded POST bodies to `/backend-api/codex/responses`. Phase A added transparent decoding with Node’s built-in `node:zlib` for `zstd`, `gzip`, `br`, and `deflate`. The original trial reported successful inspection and replay for 100% of the requests.
   - **Loopback gateways.** In Phase B, a loopback address triggered `local` mode, resulting in 45 cuts over 49 turns and a 75.5% cache hit rate. Phase C updated `resolveEngineMode` to recognize cloud models behind a local gateway and raised the cloud batching threshold to 8,000 tokens. The six-turn review made five cuts. Cache hit rates reached **90.3%** and **99.3%** in turns 5 and 6.
3. **When cache savings can cover rewrite costs**
   - Rewriting the cached suffix in turns 3–4 increased cumulative `uncached` input from `94,141` to `143,919` (`+49,778`). Turn 5 used fewer uncached tokens with compaction (`10,440` vs. `12,445`). The reported hit rates suggest the opposite in turn 6.
   - Cut #4 covered just `1,469` tokens. Total context had exceeded `urgentTokens=48,000`, lifting the 8,000-token batching threshold. The original report proposed raising `urgentTokens` to `80,000` or retaining a minimum batch size such as `4,000` tokens in urgent mode to reduce small cuts.
4. **Scope of validation**
   - Only **Codex CLI** sent live end-to-end traffic through the standalone proxy and gateway.
   - The 34/34 unit and loopback integration tests covered **Anthropic Messages** (Claude Code and Claude Desktop), **OpenAI Chat and Gemini** (AGY gateway mode), the **AGY first-party PostToolUse hook**, **Magpie’s native `magpie.hooks.ts`** (loaded directly with Bun 1.4.3 without a build), and **MCP Recall, Status, and List**. The team had not run live Claude or AGY sessions at that stage.
