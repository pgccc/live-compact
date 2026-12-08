# Live Compact 实测报告与数据对比

## 1. 实验环境与口径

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

## 2. 核心数据对比表

### 2.1 总体指标对照（Baseline OFF vs Live Compact ON）

| 指标 | Baseline (OFF) | Live Compact (ON) | 变化 / 差异 |
|---|---:|---:|---:|
| **6 题回忆准确率** | **6 / 6 (100%)** | **6 / 6 (100%)** | 持平（零失忆） |
| **总输入 Tokens（含缓存读）** | 1,154,365 | **800,175** | **-30.7% (-354,190)** |
| **末轮上下文窗口（Turn 6 总输入）** | 92,928 | **52,188** | **-43.8% (-40,740)** |
| **峰值单轮累计输入（Turn 5）** | 348,829 | **107,720** | **-69.1% (-241,109)** |
| **缓存读取 Tokens (`cache_read`)** | 1,060,224 | 656,256 | -38.1% |
| **未命中输入 Tokens (`uncached`)** | 94,141 | 143,919 | +49,778（切点一次性重写代价） |
| **全程加权 KV 缓存命中率** | 91.84% | 82.01% | -9.83 pp（稳定后 Turn 5/6 达 90.3% / 99.3%） |
| **小切刀数 / 确定性重放次数** | 0 / 0 | **5 刀 / 20 次重放** | — |
| **单轮净省 Tokens（累计切掉）** | 0 | **33,627** | — |
| **代理重写后缀 Tokens (`rewriteTokens`)** | 0 | 77,836 | — |
| **代理压缩总耗时 (`compactMs`)** | 0 ms | **102.32 ms**（22 次请求，均 **4.65 ms/req**） | 几乎零延迟 |
| **6 轮总墙钟时间** | 74.18 s | 80.20 s | +6.02 s（主要在 Turn 1 波动 +11.6 s；Turn 5/6 更快） |

### 2.2 逐轮明细对比（Turn 1 → Turn 6）

| 轮次 | Baseline 总输入 | Live Compact 总输入 | 总输入变化 | Baseline 缓存命中 | Live Compact 缓存命中 | Baseline 耗时 | Live Compact 耗时 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Turn 1** (`plan.js`) | 91,818 | 92,800 | +1.1% | 57.2% | 56.3% | 18.8 s | 30.4 s |
| **Turn 2** (`raw.js`) | 140,413 | 143,297 | +2.1% | 90.5% | 90.7% | 12.2 s | **9.7 s** |
| **Turn 3** (`shadow.js` 1–1200) | 183,253 | 178,405 | -2.6% | 92.0% | 82.2%（触发首次小切） | 11.6 s | **10.7 s** |
| **Turn 4** (`shadow.js` 1201–2400) | 297,124 | **225,765** | **-24.0%** | 95.2% | 79.0%（触发后续小切） | 13.2 s | 14.9 s |
| **Turn 5** (`index.js` 1–1200) | 348,829 | **107,720** | **-69.1%** | 96.4% | **90.3%**（未命中 10,440 < 12,445） | 13.1 s | **9.5 s (-27.5%)** |
| **Turn 6**（6 题回忆测验） | 92,928 | **52,188** | **-43.8%** | 99.9% | **99.3%** | 5.3 s | **5.1 s (-3.8%)** |

### 2.3 逐刀切割明细（`cuts.jsonl` 原始记录）

| 刀次 | 引用 ID (`refId`) | 原始消息区间 | 原始 Tokens | 卡片 Tokens | 净省 Tokens |
|---:|---|---|---:|---:|---:|
| #1 | `cut_mxev17yl_ad8a13d5` | `[13..15]` | 11,244 | 301 | **10,943** |
| #2 | `cut_mxev1e25_cf5bab7d` | `[16..17]` | 4,363 | 346 | **4,017** |
| #3 | `cut_mxev1g7q_40abb76a` | `[20..22]` | 13,272 | 272 | **13,000** |
| #4 | `cut_mxev1hx7_2df92be3` | `[23..24]` | 1,469 | 322 | **1,147** |
| #5 | `cut_mxev1pxt_1c591a9c` | `[27..29]` | 4,815 | 295 | **4,520** |
| **合计** | 5 刀（20 次确定性重放） | — | **35,163** | **1,536** | **33,627** |

---

## 3. 实测表现分析与工程洞察

1. **真实压缩效率与速度**：
   - 在完全不调用额外模型、本地平均仅耗 **4.65 ms/req** 的前提下，将第 5 轮总输入压降 **69.1%**、末轮窗口压降 **43.8%**，第 5 轮墙钟速度反超 Baseline **27.5%**（9.5 s vs 13.1 s），且 6 题跨轮精确回忆保持 **6/6**。
2. **开发过程中通过真实狗粮发现并修复的两个根因**：
   - **Codex `zstd` 压缩请求体**：Codex CLI 发往 `/backend-api/codex/responses` 的 POST body 默认带压缩编码；Phase A 新增 Node 内置 `node:zlib`（`zstd`/`gzip`/`br`/`deflate`）透明解压后，代理拦截与重放 100% 生效。
   - **Magpie 本机回环被误判为 `local` 引擎**：在 Phase B 狗粮实测中，回环地址触发了 `local` 模式（49 轮切了 45 刀、缓存命中仅 75.5%）；Phase C 修复 `resolveEngineMode` 对本机网关后云端模型的识别并提高云端批切门槛至 `8,000` tokens 后，6 轮长文件会话仅切 5 刀，稳定后 Turn 5/6 缓存命中回升至 **90.3% / 99.3%**。
3. **短会话 vs 长会话的缓存盈亏边界（透明结论）**：
   - 在仅 6 轮的短会话中，Turn 3–4 切分造成的一次性后缀缓存重写使累计 `uncached` 输入从 `94,141` 增至 `143,919`（`+49,778`）；但从 Turn 5 开始，压缩后每轮不仅总输入少 4 万+ tokens，连单轮 `uncached` 也低于 Baseline（`10,440` vs `12,445`）。
   - 同时观察到切点 #4 仅切 `1,469` tokens（因总上下文越过 `urgentTokens=48,000` 解除了 8k 批切门槛）。后续若追求更极致云端费用，可将云端默认 `urgentTokens` 调高至 `80,000` 或为 `urgent` 模式保留最小批切门槛（如 `4,000` tokens），进一步减少小刀次数。
4. **验证边界声明**：
   - 端到端真实模型流量仅实测了 **Codex CLI** 经独立代理串联 Magpie 链路；
   - **Anthropic Messages（Claude Code / Claude Desktop）**、**OpenAI Chat / Gemini（AGY 网关模式）**、**AGY 1P PostToolUse Hook**、**Magpie 原生 `magpie.hooks.ts`（已验证 Bun 1.4.3 零构建原生加载）** 与 **MCP Recall/Status/List** 均通过完整单元测试与本地回环集成测试（34/34 通过），尚未接入真实 Claude / AGY 线上会话。
