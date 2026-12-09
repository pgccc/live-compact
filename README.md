# live-compact

受 [Tranquillitatis-Lab/dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) 启发的多端**边做边压（Live Compact）**引擎，同时支持 **Magpie 原生网关钩子集成** 与 **零依赖独立代理运行**，覆盖：

- **Codex CLI** & **Codex Desktop**（OpenAI Responses API：`/v1/responses`、`/backend-api/codex/responses`）
- **Claude Code CLI** & **Claude Desktop**（Anthropic Messages API：`/v1/messages`，含 Code / Chat / Cowork）
- **Antigravity (AGY App / CLI / IDE)**（网关模式走 OpenAI Chat / Gemini API 实现完整滞后回切；1P Google 登录模式走官方 `PostToolUse` Hook 实现入口大输出压缩）

## 核心机制

1. **零额外模型调用**：纯本地确定性切点规划与摘要卡片构建，毫秒级完成。
2. **Prefix Cache 友好（Content-Addressed Prefix Ledger）**：每笔小切绑定前驱锚点与区间指纹，后续轮次逐字节原样重放同一张卡片，新切点严格位于最新卡片右侧，切点前 KV Prefix Cache 保持命中；遇到 Rewind / Fork / 官方 `/compact` 自动失配回退。
3. **滞后保护与失败不丢诊断**：最近 `3` 个已完成工具轮保留原文；不越过最后一条真实用户消息；工具调用/结果严格配对；失败报错输出若无法完整放进卡片则 fail-closed 保留原段。
4. **Fail-Closed 私有备份 + 统一 MCP 精确召回**：压缩前原子写入本地备份（POSIX `0700`/`0600` + SHA-256 读回校验 + 256 MiB 轮转），模型需要被省略细节时通过 `live_compact_recall(ref_id, pattern?, start_line?, limit?)` 按需取回。

## 架构目录

```text
src/
├── core/
│   ├── types.ts        # 宿主无关 Canonical IR 与 Ledger/Stats 类型
│   ├── config.ts       # 配置解析（显式配置 > 环境变量 > 默认值）
│   ├── tokens.ts       # 中英混合 Token 估算、内容寻址指纹、云端/本地识别
│   ├── plan.ts         # 切点选择、失败诊断门槛、确定性卡片生成（移植自 dsh-live-compact）
│   ├── shadow.ts       # 0700/0600 原子备份、SHA-256 校验、256MB 轮转、Ledger 与 Recall 检索
│   └── engine.ts       # LiveCompactEngine（重放 + 规划 + Fail-Closed 提交 + Usage 统计）
├── protocols/
│   ├── anthropic.ts    # Anthropic Messages（含严格角色交替 & cache_control 断点迁移）
│   ├── responses.ts    # OpenAI Responses（含 reasoning 绑定 & previous_response_id 安全直通）
│   ├── chat.ts         # OpenAI Chat Completions
│   └── gemini.ts       # Google Gemini API
├── adapters/
│   ├── magpie.hooks.ts # Magpie 原生异步网关钩子（onRequest / onResponse，支持 agents 白名单）
│   └── agy-hook.ts     # AGY 1P PostToolUse 入口大输出压缩钩子（2 MiB 尾部有界读取）
├── proxy/server.ts     # 零外部依赖独立 HTTP/SSE 反向代理（含 zstd/gzip/br/deflate 解压与 SSE 用量合并）
├── mcp/server.ts       # 零外部依赖 MCP stdio 服务（live_compact_recall / live_compact_status / live_compact_list）
└── cli.ts              # 统一 CLI（start / mcp / stats / doctor / recall / setup）
agy-plugin/             # Antigravity 官方插件清单（plugin.json / hooks.json / mcp_config.json）
docs/BENCHMARK.md       # 历史 Codex A/B 对照实测数据表
```

## 构建与测试

```bash
npm install
npm run typecheck
npm run build
npm test
```

## 接入方式

### 方式 A：零配置试用（无 Magpie，不改任何本机配置，退出即清）

```bash
# 零安装直接体验（或先 npm install -g live-compact）：
npx live-compact run claude
npx live-compact run codex
npx live-compact run agy
```

自动拉起随进程生死的本地随机端口代理，自动继承你原有的 `ANTHROPIC_BASE_URL` / `openai_base_url` / `GOOGLE_GEMINI_BASE_URL` 并临时挂载 `live_compact_recall` MCP，关闭 CLI 后不留任何进程或配置改动。

### 方式 B：一键常驻模式（无 Magpie，覆盖 Codex Desktop / Claude Desktop / AGY App）

```bash
npm install -g live-compact
live-compact enable              # 自动注册 launchd/systemd 常驻代理 + 快照备份 + 增量接入已检测客户端
live-compact disable             # 一键停止后台服务并按快照还原原始配置
```

支持按端启用或演练：

```bash
live-compact enable codex --dry-run
live-compact enable codex claude
live-compact service status
```

### 方式 C：Magpie 原生插件（已有 Magpie 时最省心，零额外端口）

```bash
magpie plugin add "$PWD"
# 可选调参（例如仅对 Codex 启用）：
magpie plugin options live-compact '{"agents":["codex"],"minTokens":20000,"keepRounds":3,"engine":"auto"}'
```

查看接入指引、环境体检与统计：

```bash
live-compact doctor
live-compact stats
```

## 实测数据与对比表

完整 Codex 真实多轮 A/B 基准数据（6/6 零失忆、总输入 -30.7%、末轮窗口 -43.8%、单次代理延迟 4.65 ms）与逐刀明细见 [docs/BENCHMARK.md](docs/BENCHMARK.md)。
