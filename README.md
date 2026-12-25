# Live Compact

简体中文 | [English](README.en.md) · [配置与工作原理](docs/ADVANCED.md) · [版本记录](https://github.com/pgccc/live-compact/releases)

Live Compact 在长会话里优先原地瘦身较早的文件读取、搜索结果和构建日志，完整保留助手思考链、工具调用与近期操作；必要时再回退到跨轮摘录卡，并支持从本机备份按需回查原文。

支持 Codex、Claude Code、Antigravity、Magpie 和 DeepSeek Harness（DSH），可通过本地代理或宿主插件接入。

[安装 DSH 插件](#安装-dsh-插件) · [接入 Codex](#一条命令接入-codex) · [临时试用](#临时试用) · [查看统计](#查看压缩情况)

## 版本亮点 · [Live Compact 1.3.0](https://www.npmjs.com/package/live-compact/v/1.3.0) 与 [DSH 插件 0.5.0](https://www.npmjs.com/package/dsh-live-compact-pro/v/0.5.0)

- **保思考原地瘦身（Tier 1）**。在 DSH 与全部四个代理协议（Responses / Messages / Chat / Gemini）上，优先原地瘦身单条工具结果，完整保留每一条助手文本和工具调用，不插入伪对话节点。仅当原地瘦身无法满足最低净收益时，才回退到跨轮摘录卡（Tier 2）。
- **多语言代码骨架与核心函数内联**。源码、搜索列表、结构化配置、Markdown 和构建日志统一压缩为结构骨架；紧凑核心声明按原行号直接内联源码正文，降低压缩后的反复重读与回查。同时自动保护契约锚点文件及当前问题所指符号的定义文件。
- **回合边界压缩与去噪默认配置**。默认开启 `compactAtTurnBoundary`，非紧急状态下优先等待当前工具链结束（`mid-turn-wait`）再压缩，避免在多步调用中途打断模型推理节奏；已有压缩点后的常规增量瘦身同样要求净收益达到 `batchMinSavings`。高噪音自动提醒和符号模板（`workReminders`、`taskGuidance`、`structuredEncoding`）默认关闭，见[保思考与回合边界调度](docs/ADVANCED.md#保思考原地瘦身与回合边界调度)。

### 保思考架构实测（DSH 0.5.0 + DeepSeek-V4.1-Flash）

在独立 DSH 会话（30K 紧窗口、同一代码库）上的真实模型对照中：

- **5 轮审计与改造对照**（对比旧版跨轮摘录卡）：在保持 13/13 项事实与代码验收全部通过的前提下，工具调用由 32 次降至 **19 次（−40.6%）**，主动回查由 11 次降至 **1 次（−90.9%）**，总输入由 923K 降至 **719K（−22.1%）**，未命中输入由 183.4K 降至 **149.8K（−18.3%）**，未插入额外提醒。
- **15 轮紧窗口长会话**：共 55 次请求、5 批 9 处压缩（7 处原地瘦身 + 2 处紧急回退，净省 23,503 tokens），**9/9 项问答与代码验收全部通过**，全程 **0 报错、0 回查**，缓存命中 **93.4%**，单步平均压缩耗时 **2.75 ms**。
- **离线 60 轮压测**（4 代理协议 + DSH 共 300 轮）：代理单步 `p95 ≤ 10.2 ms`，DSH `p95 = 6.67 ms`，峰值内存 133 MiB，重启重放与备份回查全部通过。

## 3,200 轮真实回归

**DeepSeek-V4.1-Flash 在 3,200 轮中通过 3,161 轮，严格通过率为 98.78%。** 计价和队列两个工程各测试四种策略。每个组合在调整前后各跑两场，共 32 场独立会话，每场连续计分 100 轮，模型自由选择工具。

| 策略 | 计价 | 队列 | 严格通过 | 通过率 |
| --- | ---: | ---: | ---: | ---: |
| 自动 | 396/400 | 395/400 | 791/800 | 98.88% |
| 保守 | 389/400 | 393/400 | 782/800 | 97.75% |
| 均衡 | 399/400 | 395/400 | 794/800 | 99.25% |
| 节省 | 396/400 | 398/400 | 794/800 | 99.25% |

严格通过要求业务值、JSON 字段和编号正确，具备题目要求的读取或构建证据，且交付时没有工具请求被拒。160 次工程任务中，**159 次通过实际验收，158 次同时满足交付要求**。动态绑定通过 154/160，跨模块回滚通过 126/128，闭包与交错快照通过 64/64，连续事件通过 115/128。

[完整报告与逐请求数据](https://github.com/pgccc/live-compact/blob/main/docs/SIMULATION_100.md)包含失败记录和缓存等待对照。两次会后重放中断，全部 3,200 轮主试验均已计分。

## 查看压缩情况

以下两张截图来自 **DSH 插件 0.4.0** 和 **CLI 1.2.0**，使用同一组**模拟数据**。示例中，最近七天新增摘录减少约 1.47M tokens，扣除单独回填的 43.55K tokens 后，估算净减少约 1.43M tokens。

代理还会计入旧卡重放。要判断实际费用变化，请看[同任务开关对照](docs/TASK_AB.md)和[统计口径](docs/ADVANCED.md#实际少发多少费用怎么算)。

### DSH 插件

在桌面版或网页版打开 **设置 → Live Compact**。选择今天、最近 7 天或最近 30 天，在「节省 tokens」和「压缩次数」之间切换。下方按模型列出各自的压缩次数和估算节省量。

<p align="center">
  <a href="docs/images/dsh-statistics.png"><img src="docs/images/dsh-statistics.png" width="540" alt="DSH 插件 0.4.0 使用模拟数据展示七天压缩趋势、估算净输入变化及模型统计"></a>
</p>

### 命令行

```bash
npx --yes live-compact@latest status --period 7d
```

省略 `--period` 查看总览，或指定 `today`、`7d`、`30d` 展开明细。加 `--json` 可读取完整数值。命令会分别显示 DSH 和默认目录中已有的统计，最后列出代理服务状态。

<p align="center">
  <a href="docs/images/cli-status.png"><img src="docs/images/cli-status.png" width="760" alt="CLI 1.2.0 使用模拟数据展示七天净输入变化、回填开销和估算费用"></a>
</p>

**压缩率**按被替换原文计算，节省量已扣除摘录卡占用。**触发率**表示有新增压缩的步骤占比，同一步生成多张卡只计一次。实际费用还取决于缓存命中、模型定价和回查开销。

## 安装 DSH 插件

在 **插件 → 添加插件** 中输入 `dsh-live-compact-pro`，启用后按提示重新加载。插件直接处理 DSH 会话历史，无需启动代理。网页版也可运行 `dsh plugin --profile web add dsh-live-compact-pro`。

会话中输入 `/live-compact` 查看统计，输入 `/live-compact-answer` 在本机核验最近一次符合条件的精确提问。更多用法见 [DSH 插件指南](packages/dsh-live-compact-pro/README.md)。

## 一条命令接入 Codex

需要 Node.js 22.18+ 和已配置的 Codex，支持 macOS 和带 systemd 用户服务的 Linux。在任意目录执行一次即可，包括本仓库根目录和子目录。

```bash
npx --yes live-compact@latest init
```

保留 `@latest`，让 npx 按 npm 发布标签解析版本。使用 `@1` 时，npx 可能匹配同名源码仓库的本地版本，随后因找不到可执行命令而报错。如果项目使用未同步此包的私有 npm 源，可用下方离线安装器。

重新打开 Codex，之后照常用 `codex` 或桌面应用。无需每天启动代理、使用包装命令、手填价格或保留源码目录。安装器仅接入当前用户的 Codex，保留选用的模型、原上游和 RTK 配置，不修改 Claude 或 AGY。

安装器在当前用户目录下保存独立运行文件，备份 Codex 配置，启用本地代理和 MCP，注册登录自启并检查服务是否健康。首次安装默认使用 `127.0.0.1:3426`，占用时自动选择可用端口。请求会经本机代理转到原上游，摘录和备份可能包含敏感日志。重复执行安装命令可更新运行文件。仅安装 npm 依赖不会更改客户端。

**离线安装**：下载 [最新单文件安装器](https://github.com/pgccc/live-compact/releases/latest/download/live-compact.mjs) 后执行 `node live-compact.mjs`。完成后可以删除下载的文件，保留 Node.js 和用户目录下的运行文件。

| 需要时使用 | 命令 |
|---|---|
| 预览安装，不改客户端配置 | `npx --yes live-compact@latest init --dry-run` |
| 查看压缩效果与服务状态 | `npx --yes live-compact@latest status` |
| 查看统计 | `npx --yes live-compact@latest stats` |
| 撤销并移除自启、运行文件 | `npx --yes live-compact@latest uninstall` |

卸载会保留历史与统计。未改动过客户端配置时按原始快照还原，有后续改动时只回退管理的配置项。请在删除 Node.js 或运行文件前先卸载，避免 Codex 仍指向本机端口。使用自定义 Codex 配置目录或非标准供应商配置的用户，建议先预览。

### 临时试用

```bash
npx --yes live-compact@latest run codex
```

仅在本次 CLI 运行时启用代理。把 `codex` 换成 `claude` 或 `agy` 可启动对应 CLI。源码仓库内也可使用 `npm run quickstart -- codex` 临时试用，或 `npm run setup:codex` 完成常驻安装。

## 压缩和回查

- **何时压缩**。根据上下文窗口的占用和增长速度，非紧急时优先在回合边界（工具链结束后）原地瘦身较早的重复读取、搜索列表和成功日志，保留全部助手推理、近期操作、失败信息、契约文件与代码修改。压缩有损，建议保留客户端原生压缩。
- **如何回查**。替换前先备份文本并校验 SHA-256。Codex 发送完整历史时，自适应模式可按当前问题补回相关原文。终端可用 `live-compact list --limit 20` 列出引用，再用 `live-compact recall REF` 查原文。
- **如何保护缓存**。后续请求复用已验证的摘录卡，尽量保持前缀不变。云端 Responses 请求在常规压力下会评估重写与召回成本，收益不足时延后压缩。

[调度与诊断](docs/ADVANCED.md#预测调度与本地诊断) · [备份权限与清理](docs/ADVANCED.md#备份范围与清理) · [成本参数](docs/ADVANCED.md#手动设置成本参数可选) · [自动召回](docs/ADVANCED.md#codex-自动召回)

<details>
<summary>源码构建、测试和其他接入方式（Claude、AGY、Magpie）</summary>

## 构建与测试

```bash
npm install
npm run typecheck
npm run build
npm test
npm run test:installer
npm run test:package
npm run bench:proxy
npm run test:dsh  # 需要本机安装 DSH CLI
```

## 其他接入方式

### 方式 A：临时代理

```bash
node dist/cli.js run codex
node dist/cli.js run claude
node dist/cli.js run agy
```

临时代理监听本机随机端口，客户端退出后关闭，不改客户端配置。统计和备份会留在本地。Codex、Claude 默认尝试临时挂载 MCP，AGY 的 `run` 仅覆盖支持自定义 Gemini 网关的 CLI。使用 Google 登录的 AGY 插件请看方式 B。

### 方式 B：独立安装与常驻接入

想使用全局命令，可执行 `npm install -g live-compact@latest`。在源码仓库执行 `npm run install:global`，会构建并复制到 npm 全局目录，不依赖源码目录。也可以在构建机执行 `npm pack`，把生成的包交给其他机器，用 `npm install -g --ignore-scripts ./live-compact-1.3.0.tgz` 安装。手动常驻接入和上面的一键安装任选其一。

```bash
live-compact setup codex       # 只读预览，省略 codex 可检测本机配置目录
live-compact enable codex      # 确认后接入，macOS 用 launchd，Linux 用 systemd --user
live-compact service status
live-compact disable codex     # 撤销，建议在卸载软件前执行
```

可显式指定 `codex claude` 多个目标。AGY 通过 `live-compact enable agy` 安装插件。未指定目标且未检测到配置目录时，`enable` 退出并提示指定客户端。仅试用时无需执行 `enable`。

### 方式 C：Magpie 原生插件（已有 Magpie 时最省心，零额外端口）

```bash
magpie plugin add "$PWD"  # 在仓库根目录运行
# 可选调参（例如仅对 Codex 启用）：
magpie plugin options live-compact '{"agents":["codex"],"minTokens":20000,"keepRounds":3,"engine":"auto"}'
```

查看接入指引、环境体检与统计：

```bash
live-compact doctor
live-compact stats
```

</details>

## 测试与对照

[价格与策略配置](docs/PRICING.md) · [真实任务评测方法](docs/TASK_AB.md) · [配对回归](docs/PAIRED_AB.md)

运行 `npm run bench -- 1` 可离线复测本地摘录，无需模型或 API 密钥。线上评测会产生费用。分享日志前请检查其中的路由、路径和工具输出。

项目受 [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) 启发。
