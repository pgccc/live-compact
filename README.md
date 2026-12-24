# Live Compact

简体中文 | [English](README.en.md) · [版本更新](https://github.com/pgccc/live-compact/releases/latest) · [配置与工作原理](docs/ADVANCED.md)

长会话里，读过的文件、搜索结果和构建日志会不断占用上下文。Live Compact 把较早的工具输出换成摘录卡，保留最近的操作，需要核对细节时可从本机备份回查原文。

支持 Codex、Claude Code、Antigravity、Magpie 和 DeepSeek Harness（DSH）。可通过本地代理接入，也可使用宿主插件。项目受 [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) 启发。

[安装 DSH 插件](#安装-dsh-插件) · [接入 Codex](#一条命令接入-codex) · [临时试用](#临时试用)

默认使用自动策略。也可以选择保守、均衡或节省模式，并[按模型配置价格](docs/PRICING.md)。

## 查看压缩情况

用 `live-compact status --period 7d` 查看近七天的净输入变化。代理会计入旧卡重放，扣除单独回填的占用。DSH 设置页显示新增摘录和额外回填。上游回报的美元费用与目录估值分别统计。要判断少花了多少钱，请看[同任务开关对照](docs/TASK_AB.md)和[统计口径](docs/ADVANCED.md#实际少发多少费用怎么算)。

以下两张截图使用同一组**模拟数据**，展示 DSH 插件 0.3.0 和命令行 1.1.4 的统计功能。

### DSH 插件

在桌面版或网页版打开 **设置 → Live Compact**。选择今天、最近 7 天或最近 30 天，在「节省 tokens」和「压缩次数」之间切换。下方按模型列出各自的压缩次数和估算节省量。

<p align="center">
  <a href="docs/images/dsh-statistics.png"><img src="docs/images/dsh-statistics.png" width="480" alt="DSH 插件的七天压缩趋势柱状图和按模型统计表，使用模拟数据"></a>
</p>

### 命令行

```bash
npx --yes live-compact@latest status --period 7d
```

省略 `--period` 查看总览，或指定 `today`、`7d`、`30d` 展开明细。加 `--json` 可读取完整数值。命令会分别显示 DSH 和默认目录中已有的统计，最后列出代理服务状态。

<p align="center">
  <a href="docs/images/cli-status.png"><img src="docs/images/cli-status.png" width="760" alt="live-compact status 的压缩率、触发率、每日节省量和七天模型明细，使用模拟数据"></a>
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

- **何时压缩**。根据上下文窗口的占用和增长速度，优先处理重复读取、搜索列表和成功日志。尽量保留近期操作、失败信息和代码修改。压缩有损，建议保留客户端原生压缩。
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

想使用全局命令，可执行 `npm install -g live-compact@latest`。在源码仓库执行 `npm run install:global`，会构建并复制到 npm 全局目录，不依赖源码目录。也可以在构建机执行 `npm pack`，把生成的包交给其他机器，用 `npm install -g --ignore-scripts ./live-compact-1.2.0.tgz` 安装。手动常驻接入和上面的一键安装任选其一。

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
