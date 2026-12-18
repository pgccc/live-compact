# live-compact

简体中文 | [English](README.en.md)

受 [Tranquillitatis-Lab/dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) 启发的多端**边做边压（Live Compact）**引擎，同时支持 **Magpie 原生网关钩子集成** 与 **零依赖独立代理运行**，覆盖：

- **Codex CLI** & **Codex Desktop**（OpenAI Responses API：`/v1/responses`、`/backend-api/codex/responses`）
- **Claude Code CLI** & **Claude Desktop**（Anthropic Messages API：`/v1/messages`，含 Code / Chat / Cowork）
- **Antigravity (AGY App / CLI / IDE)**（网关模式走 OpenAI Chat / Gemini API 实现完整滞后回切；1P Google 登录模式走官方 `PostToolUse` Hook 实现入口大输出压缩）
- **DeepSeek Harness (DSH)**（[原生插件安装与市场测试](packages/dsh-live-compact-pro/README.md)，在 DSH 内直接处理工具历史，在「设置 → Live Compact」查看累计统计，输入 `/live-compact` 查看会话详情，`/live-compact-answer` 本地核验最近一次精确提问）

## 版本更新 · Node.js 1.1.4 与 DSH 0.3.0

- **代理转发**。代理对 `/v1/messages/count_tokens` 和 `/v1/responses/compact` 原样转发请求体。自动模式下，以 `fc` 或 `fd` 开头的公网域名不再被识别为本地 IPv6 地址。
- **配置与召回**。需要正整数的配置小于 1 时回退到有效值。原文召回使用整数行号，每次最多返回 400 行。异常的输出 token 数按 0 计入成本预测。

## 使用示例

- **Node.js 命令行**。用 `npx --yes live-compact@1.1.4 status --period 7d` 查看最近七天的压缩次数和节省量。支持按模型查看统计，加入 `--json` 可读取完整数值。
- **DSH 证据召回**。精确核验的原文仍然可见、此前回答正确时，连续或隔轮追问可复用证据。若来源卡余额不足，唯一核验的日志编号、源码原行和简单配置值可借用其他可见卡的余额。每题最多 512 tokens，会话可见通知合计最多 4,096 tokens。不会自动重试推理。
- **DSH 统计**。在「设置 → Live Compact」查看今天、最近 7 天和 30 天的趋势及各模型明细。见[插件安装说明](packages/dsh-live-compact-pro/README.md)。

[最新长会话对照](docs/DSH_STABILITY.md)中，DSH 新版答对 68/68，发出 29 次通知，基线答对 68/68，发出 36 次。真实请求未触发精确查询借用，该路径另用离线压力测试验证。

## 一条命令接入 Codex

需要 Node.js 22.18+ 和已配置的 Codex，支持 macOS 和带 systemd 用户服务的 Linux。在任意目录执行一次即可，包括本仓库根目录和子目录。

```bash
npx --yes live-compact@latest init
```

保留 `@latest`，让 npx 按 npm 发布标签解析版本。使用 `@1` 时，npx 可能匹配同名源码仓库的本地版本，随后因找不到可执行命令而报错。如果项目使用未同步此包的私有 npm 源，可用下方离线安装器。

重新打开 Codex，之后照常用 `codex` 或桌面应用。无需每天启动代理、使用包装命令、手填价格或保留源码目录。安装器仅接入当前用户的 Codex，保留选用的模型、原上游和 RTK 配置，不修改 Claude 或 AGY。

安装器在当前用户目录下保存独立运行文件，备份 Codex 配置，启用本地代理和 MCP，注册登录自启并检查服务是否健康。首次安装默认使用 `127.0.0.1:3426`，占用时自动选择可用端口。请求会经本机代理转到原上游，摘录和备份可能包含敏感日志。重复执行安装命令可更新运行文件。仅安装 npm 依赖不会更改客户端。

**离线安装**：下载 [v1.1.2 单文件安装器](https://github.com/pgccc/live-compact/releases/download/v1.1.2/live-compact.mjs) 后执行 `node live-compact.mjs`。完成后可以删除下载的文件，保留 Node.js 和用户目录下的运行文件。

| 需要时使用 | 命令 |
|---|---|
| 预览安装，不改客户端配置 | `npx --yes live-compact@latest init --dry-run` |
| 查看压缩效果与服务状态 | `npx --yes live-compact@latest status` |
| 查看统计 | `npx --yes live-compact@latest stats` |
| 撤销并移除自启、运行文件 | `npx --yes live-compact@latest uninstall` |

卸载会保留历史与统计。未改动过客户端配置时按原始快照还原，有后续改动时只回退管理的配置项。请在删除 Node.js 或运行文件前先卸载，避免 Codex 仍指向本机端口。使用自定义 Codex 配置目录或非标准供应商配置的用户，建议先预览。

## 临时试用

```bash
npx --yes live-compact@latest run codex
```

仅在本次 CLI 运行时启用代理。把 `codex` 换成 `claude` 或 `agy` 可启动对应 CLI。源码仓库内也可使用 `npm run quickstart -- codex` 临时试用，或 `npm run setup:codex` 完成常驻安装。

## 如何压缩

这是**有损的上下文改写**。代理解析发给模型的历史消息，将部分旧工具轮换成摘录卡。模型当轮只能看到改写后的请求。Codex 自适应模式会按问题补回相关原文，也可以通过 MCP 或命令行查备份。HTTP 层的 gzip、zstd 解压只用于读取请求体。

1. **按窗口压力选段**。默认至少达到 20,000 tokens。自适应模式以当前模型窗口为基准。关闭自适应时，常规基准上限仍为 160,000 tokens。达到基准 40% 时只处理超过 32,000 tokens 的低价值输出，达到 60% 时可合并历史，要求整批净节省至少 8,000 tokens，尽量降至基准的 55%。自适应模式下，1,048,576 窗口的两道门槛分别为 419,431 和 629,146 tokens。高压保护使用实际窗口的 75% 和 85%。高压批次尽量降至实际窗口的 55%，等占用再次达到 75% 后再触发。默认冷却 10 个完整工具轮，从常规压力突增到 85% 以上时，至少间隔 2 轮即可提前触发，增长预测也可能缩短冷却。高压批次最低净收益取 8,000 与实际窗口 5% 中的较小值，至少 1,000。默认每批最多 3 张卡。高压时若预计释放后仍会达到 75%，在相同卡数内比较候选的净节省量。带 `previous_response_id` 的 Responses 请求直通。
2. **保留证据**。上述四个可触发区间分别保护最近 15、10、8、5 个完整工具轮，`keepRounds` 可以提高下限。跳过已识别的失败、修改、子智能体结果、召回、附件和仍在使用的源码。优先处理旧任务、同路径同内容的重复读取、搜索列表和成功日志。长输出通常保留前 2、后 6 个有效行，额外摘录至多 2 行任务标识符、声明或测试汇总。成功输出中出现疑似诊断词时，保留命中行和前后各两行，超过预算则保留该轮。单项工具的名称、编号和命令已在摘录中出现时不再重复列出。没有诊断上下文的超大低价值输出可能只保留引用。
3. **备份与回查**。将原文写入本地备份，读回并验证 SHA-256 后才提交。备份是协议解析出的文本，可能含敏感日志和推理摘要，不保证还原原始请求或附件。默认限额 256 MiB，轮转时保护活跃记录。可用 `live_compact_recall(ref_id, pattern?, start_line?, limit?)` 查询。
4. **缓存**。后续请求用前驱和区间指纹匹配旧卡，匹配时原样重放。新切点只放在最后一张卡右侧，减少前缀变化。新卡之后的内容仍可能需要重新计算，实际费用要结合缓存价和未命中量评估。

`run` 和 `start` 可用 `--context-window N` 指定窗口。主包优先采用显式配置、请求元数据或自适应网关价目表中的窗口，未知时按 128,000 估算。代理配置和 SDK 支持 `contextWindow`、`cooldownSteps`、`batchMinSavings`，环境变量分别为 `LIVE_COMPACT_CONTEXT_WINDOW`、`LIVE_COMPACT_COOLDOWN_STEPS`、`LIVE_COMPACT_BATCH_MIN_SAVINGS`。设置 `continuity: false` 或 `LIVE_COMPACT_CONTINUITY=false` 可恢复旧的选段策略。AGY 单次入口钩子只做证据保护，没有完整历史来计算窗口压力。

保护范围、单批上限和成本判断可能使压缩无法降至目标。保留宿主原生压缩。详见[实际会话回放和输入量变化](docs/CONTINUITY_REPLAY.md)。下方旧版成本实验不能直接外推到当前策略。

## 预测调度与本地诊断

默认启用 `predictive`。取最近用户问题和最后检查点之后的最近 3 个完整工具轮，以 token 数中位数估算未来至多 3 轮的增量。样本不足时沿用静态策略。进入常规合并区后，预计达到窗口 85% 会提高释放目标，预计达到 95% 可在至少 2 轮后提前处理。上批属于高压或预测提前触发时，须当前未满窗、预计将满窗且已过半个冷却期（至少 3 轮）才能提前处理。证据保护和最低收益仍按实际占用判断，成本门槛与卡片上限照常生效。`run`、`start` 支持 `--no-predictive`，也可以设置 `predictive: false` 或 `LIVE_COMPACT_PREDICTIVE=false`。

### 查看压缩效果

`live-compact status` 分别读取 DSH（`$DSH_HOME/dsh-live-compact-pro`，默认在 `~/.dsh` 下）和默认存储目录（可用 `LIVE_COMPACT_DIR` 指定）的统计，最后显示代理服务状态。DSH 独立运行，无需启动代理。只看服务可运行 `live-compact service status`。从源码构建后也可以运行 `node dist/cli.js status`。

达到 10,000 的计数用 K、M、B、T 简写，最多保留两位小数。悬停统计页中的简写数字或使用 `--json` 可查看完整值。

`status` 同时列出今天、最近 7 天和最近 30 天的压缩次数与估算节省量。趋势从左到右由早到晚，`·` 表示 0。使用 `--period` 可展开指定时段，支持与 `--json` 组合。

```sh
live-compact status --period today  # 今天，按小时
live-compact status --period 7d     # 最近 7 天，按天
live-compact status --period 30d    # 最近 30 天，按天
```

DSH 插件 0.2.7 起，「设置 → Live Compact」提供相同的趋势图。按宿主本地自然日统计，最近 7 天和 30 天均含今天。新版首次处理请求时开始记录，旧数据只计入累计值。仅保留最近 30 天的每日汇总和今天的每小时汇总，分时计数不包含消息内容。JSON 中 `stats.trackingSince` 为本地起始时间，`stats.periods` 中每项包含 `period`、`batches`、`savedTokens` 和按时间升序排列的 `points`。

**按模型统计**。运行 `live-compact status` 查看累计模型明细，添加 `--period today`、`--period 7d` 或 `--period 30d` 查看指定时段。DSH 插件 0.2.9 起同样支持。只统计该步新增的压缩，按当时选中的模型归属，不因切换模型或重放旧卡重复计算。模型名去掉路由前缀后同名合并。旧版和缺少可用模型名的节省量归入「未归属」。`status --json` 中 `stats.models` 是累计明细，`stats.periods[].models` 是分时段明细。每行含 `model`、`batches` 和 `savedTokens`，其中 `model: null` 表示未归属。

- **压缩次数**按新增压缩的批次数计算，同一步生成多张卡计一次。旧代理数据只统计能区分新增和重放的批次。
- **压缩率**为已计量批次的总节省量除以被替换原文的总 token 数。历史节省量照常显示，缺少原文计量的旧批次不参与计算。节省量已扣除摘录卡开销，不能直接换算为账单减免。
- **触发率**为新增压缩的步骤占全部已跟踪步骤的比例。仅记录成功替换的 AGY 钩子不参与该比例。

`live-compact status --json` 保留原服务字段，新增 `compression` 数组。每项含 `source`、`dir` 和 `stats`，比例用 0 到 1 的小数表示，缺少分母时为 `null`。没有统计文件的来源会省略，文件不可读时该项 `stats` 为 `null`。

`stats.activity` 分别展示新增压缩触发率和自动补回证据的请求占比。要核对模型收到证据后是否答对，可运行[跨项目长会话配对回归](docs/PAIRED_AB.md)，默认离线。

`live-compact stats --json` 的 `stats.lastDecision` 记录最近请求的原因、窗口、增长估计、剩余冷却和已计算的选段数据。`eligibleTokens` 为候选原文量，`plannedSavings` 已扣卡片，`after` 包含回填。未进入选段时不估算哪些内容能压。代理响应头 `x-live-compact-decision` 解释本次新增切点的决定，即使重放旧卡仍可看到 `cooldown`、`protected-evidence`、`cache-cost` 等原因。详见[任务评测与调度对照](docs/TASK_AB.md)。

## 备份范围与清理

- MCP 默认只报告绑定状态。可信宿主可为每个会话单独启动 MCP 进程，并设置 `LIVE_COMPACT_SESSION_KEY`，其值必须和引擎返回的完整会话键相同，例如 `responses:abc`。这时只可列出和读取该会话备份。不要给多个会话共用的服务固定同一个键。工具参数不能指定或切换权限。SDK 的 `handleMcpRequest` 第三个参数可传 `{sessionKey}`。
- 无法传递会话键的客户端可显式设置 MCP 进程环境变量 `LIVE_COMPACT_MCP_CARD_ACCESS=true`。此模式只接受新版 `cut_` 或 `agy_` 的 128 位随机引用，不能列举备份。**持有引用即可回查，即使引用来自其他会话**。绑定会话优先。默认安装不会自行开启此模式。Codex 本地自动召回直接检索本次完整请求，不依赖 MCP。
- 终端用 `live-compact list --limit 20` 跨会话列出引用，用 `live-compact recall REF` 查原文。`stats` 会在备份正文占用达到配额的 80% 时提示。代理按最近活动保护账本 30 天，过期后遇到配额压力可轮转对应原文。重放时核对正文与元数据，账本发布失败则保留原文和可用的旧卡。
- `live-compact cleanup --days 30` 仅预览。加 `--apply` 后重新检查并删除超过指定天数的账本及未受保护的旧备份。此操作不可撤销，旧卡可能失去回查能力。仅处理所选存储目录。DSH 由宿主管理可见引用，请勿将此命令指向 DSH 的备份目录。

## Codex 默认自适应

[Vue 和 D3 的 360 次请求对照](docs/ADAPTIVE_AB.md) 中，长会话两组逐行复述均为 23/24，按网关标价节省 36.16%。若把关闭组的三次大额未命中全部改按缓存价，重算后仍省 16.54%。短会话均未压缩，两组均为 12/12。

一键接入后自动生效。独立代理的云端 Responses 请求默认启用自适应决策和本地自动召回，沿用客户端已选模型，不切换供应商。无需填写单价、命中率或会话长度。以下命令沿用 Codex 当前模型，跳过本次运行的 Live Compact MCP 挂载。

```bash
live-compact run codex --no-mcp
```

- 用 `live-compact doctor` 查看本机 Magpie 提供报价的模型数量。运行 `live-compact doctor --model "MODEL_ID"` 可只读检查价格比。请把 `MODEL_ID` 换成网关目录中的完整模型 ID。检查不会发起推理请求。
- 代理从上游同一来源的 `/v1/models` 读取与模型 ID 精确匹配的 `pricing.prompt`、`input_cache_read`、`completion`。查询不带用户请求头、密钥或提示词，不跟随重定向，超时 1.2 秒。非空目录缓存 15 分钟，查询失败或空目录 60 秒后重试。常规压力下，无有效报价时仅重放可验证的旧卡片。需要鉴权或不提供报价的网关可手动指定价格比。
- 代理按会话及模型维护最近的缓存复用率和输出量。把缓存读量除以上次与本次输入的较小值，上限为 1，采用 25% 的新样本权重。缺少缓存计量、首个请求和刚切割后的响应不更新复用率。状态只在进程内保存，最多 256 组，闲置 30 分钟后重新观察。
- 以下成本保护适用于常规压力。已知真实窗口且进入高压或预测到窗口风险时，自动模式可跳过报价和预热等待。前两次完成请求用于观察。缓存读价低于普通价 10% 且复用率大于 75% 时，前七次请求不新增切点。回收窗口随已完成请求数增长，最多 24 次。后续用包含未命中风险的读价比和实际输出量估算收益，并扣除重写、回填及推理开销。只在预计节省为正时提交。
- HTTP 响应头 `x-live-compact-adaptive` 的 `unpriced`、`warming`、`active` 分别表示无报价、仍在观察、已开始评估。详情见 [全新项目的长短会话实测](docs/ADAPTIVE_AB.md)。
- 显式传入 `--cache-read-ratio` 时使用下方手动策略。`--no-adaptive` 或 `LIVE_COMPACT_ADAPTIVE=false` 可关闭自动判断。代理配置文件字段为 `adaptive`。本地推理、其他协议和直接调用 SDK 或 Magpie 插件不自动获取价目表。

自动识别时，代理将 `namespace/model` 形式的别名视为云端模型。本地模型也使用此类名称时，可设置 `LIVE_COMPACT_ENGINE=local`。查价和转发仍使用完整 ID，`doctor`、压缩日志和备份元数据中的模型字段仅显示最后一段。

## 手动设置成本参数（可选）

如果已知模型的缓存读取价格，可以按单价比例启用云端成本判断。下面的例子适用于缓存读价为普通输入价 2% 的模型。数值只控制本地压缩，不会替你选择上游模型。

```bash
node dist/cli.js run codex --cache-read-ratio 0.02 --cache-payback-requests 6
```

`start` 支持相同参数。也可以设置 `LIVE_COMPACT_CACHE_READ_RATIO` 和 `LIVE_COMPACT_CACHE_PAYBACK_REQUESTS`，或在代理配置及 Magpie 选项中设置 `cacheReadRatio`、`cachePaybackRequests`。价格比范围为 0 到 1，关闭自适应且不指定价格比时仍按窗口压力选段。回收窗口默认为 6 次请求，包含当前请求。

新切点会让原本缓存命中的一段历史失效。设 S 为原文减去卡片的估算 token 数，W 为从切点到上次请求末尾的可复用 token 数，r 为价格比，N 为回收窗口。仅当 `S × (1 + (N − 1) × r) > W × (1 − r)` 时才会提交第一次切割。后面的切点已经位于失效区间内，不重复收费。重放旧卡不受影响。若重启或无法验证历史前缀，则按整个后缀可能已缓存计算。

这是基本输入成本公式，打开自动召回还会扣除下面列出的额外费用。未单独估算缓存写入费。HTTP 响应头 `x-live-compact-cache-decision` 在作出判断时标记 `allow` 或 `defer`。如果以最低费用为首要目标，缓存很便宜且会话很短时可先保持关闭。

[真实 Codex 三组对照](docs/CODEX_AB.md) 中，加入成本判断后比仅压缩便宜 11.3%，比完全关闭贵 14.4%。四个压缩会话中，模型主动召回并答对 11/12 条此前未点名的源码。

## Codex 自动召回

当 Codex 再次发送完整历史，代理会在本次请求中从已校验、将被替换的工具输出里检索原文，作为独立的历史证据放在相关问题之前。它不必先让模型构造正则，也不读取其他会话、隐藏推理或当前磁盘上的源码。先前问题的插入位置随历史一起重放。

```bash
node dist/cli.js run codex --auto-recall --no-mcp \
  --cache-read-ratio 0.02 --cache-payback-requests 18 \
  --output-price-ratio 4 --recall-output-tokens 256
```

这是上一版长会话实验的手动配置示例。命令沿用当前模型，请按该模型的实际价格调整参数。去掉 `--no-mcp` 并配置上面的 MCP 访问范围可启用工具回查，但模型主动调用会带来额外请求。`--auto-recall` 仅支持完整历史的 Responses，在自适应模式下默认开启，手动策略中按需开启。

- 检索区分大小写。可直接问 camelCase、带数字或下划线的标识符。用反引号标记普通短词，例如“此前的 `queue` 是如何初始化的”。也可指定 `src/auth.ts`、错误码或“登录失败”这类四字诊断短语。检索按路径筛选，结合诊断、定义行和近期文件排序，每词最多两个匹配位置。逐字引用时优先查找变量本身的声明或赋值行，工具序号和行号单独显示。只问一个变量且最高优先级的声明或赋值只有一处时，摘录会标出变量名和匹配类型。日志查询可给事件名加引号，优先返回包含编号的匹配行。其他问题在自适应模式下尽量保留原始缩进和相邻行。没有匹配时不插入摘录。
- **结构化函数问答**。检索会区分明确列出的输出字段和源码标识符。要求 JSON 或指定顶层字段时，函数摘录可附带字段名、层级和类型的核对提示。只问函数名且有明确候选时，标出原始声明名。要求限定名时保留用户指定的形式。该提示不校验或改写模型回答。
- 每个问题最多加 512 个估算 token。单次切割产生的召回额度为其净省量的四分之一，最多 1,024。单个请求含重放总计最多 4,096。只扫描前 100 万个工具文本字符，忽略超过 320 字符的行。大文件、重名变量和纯语义问题可能漏召回。
- 开启价格判断后，除缓存重写外，每个新切点还扣除预计的回填输入、后续缓存读取和额外输出费用。手动策略的额外输出预算包含推理，默认 256，输出单价默认按普通输入的 4 倍。自适应模式按近期输出量预留 128–1,024 token，并使用网关报价。若发现 MCP 召回工具，还预留一次缓存前缀读取。额度用于预测，不约束模型真实推理量。最终看上游 usage，不能把推理或已回填的输入重复计费。
- 环境变量为 `LIVE_COMPACT_AUTO_RECALL`、`LIVE_COMPACT_OUTPUT_PRICE_RATIO` 和 `LIVE_COMPACT_RECALL_OUTPUT_TOKENS`，对应代理配置 `autoRecall`、`outputPriceRatio` 和 `recallOutputTokens`。响应头 `x-live-compact-auto-recall-tokens` 含本次请求中的历史回填估算量（含重放）。

[长会话实测及限制](docs/LONG_AB.md) · [逐请求用量](docs/codex-long.csv)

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
docs/BENCHMARK.md       # 历史 Codex A/B 对照与离线复测
```

## 构建与测试

```bash
npm install
npm run typecheck
npm run build
npm test
npm run test:installer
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

想使用全局命令，可执行 `npm install -g live-compact@latest`。在源码仓库执行 `npm run install:global`，会构建并复制到 npm 全局目录，不依赖源码目录。也可以在构建机执行 `npm pack`，把生成的包交给其他机器，用 `npm install -g --ignore-scripts ./live-compact-1.0.2.tgz` 安装。手动常驻接入和上面的一键安装任选其一。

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

## 实测数据与对比表

[历史 Codex A/B 与离线复测](docs/BENCHMARK.md) 分开报告模型答题、请求内可见性和备份命中。历史 6 题均答对，累计输入减少 30.7%，未命中输入增加 49,778。用 `npm run bench -- 1` 可以更换随机种子复测本地摘录，无需模型或 API 密钥。

线上评测会产生费用。复测前请将 `LIVE_COMPACT_BENCH_MODEL` 设为网关目录中的完整模型 ID。脚本会先核对单价。原始会话和网关日志可能包含路由信息和本地路径，请勿直接公开。
