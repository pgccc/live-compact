# Live Compact Pro for DeepSeek Harness

把较早的工具调用和输出压缩为摘录卡，按需回查原文。复用 [live-compact](https://github.com/pgccc/live-compact) 的选段、摘录、成本判断和备份逻辑。插件直接写入 DSH 的会话历史，无需代理、额外密钥或摘要模型。

从插件 0.2.5 起，桌面版每批只显示一条「上下文已压缩」提示。点击提示可查看该批的全部摘录卡。已有会话中旧版本生成的提示保持原样。DSH 版本要求为 `>=0.3.0-rc.1`。

## 默认优先保留近期工作

读取文件和搜索时，带连字符的 `touch-target` 等关键词不再被识别为 `touch` 命令。成功输出中的疑似诊断词会保留命中行与前后各两行，空间不足则保留该轮。明确失败、修改操作和近期使用的文件仍受保护。摘录已显示的单项调用省去重复的命令清单。

DSH 使用当前模型的 `request/context` 窗口。切换模型或窗口未知时，等宿主提供该模型的窗口，或使用配置中的 `contextWindow`。最低输入量默认 20,000 tokens。

DSH 已按同一路由上次成功请求的用量计入历史输入、缓存和回复。插件将待发消息计入本步，按实际输入与当时可见历史估算的偏差，为上次请求之后的新增内容和预测增量预留至多 50% 余量。路由变化、缺少有效用量或实际输入偏低时不加余量。工具定义等固定开销可能使余量偏大。

默认按当前模型的实际窗口计算压力。下表以 1,000,000 tokens 为例。关闭自适应时，常规基准仍以 160,000 tokens 为上限，高压和紧急保护始终按真实窗口判断。

| 当前上下文 | 处理方式 | 至少保留最近工具轮 |
| --- | --- | ---: |
| 低于 400,000 | 不新增压缩 | 全部 |
| 400,000 至不足 600,000 | 只处理超过 32,000 tokens 的低价值输出 | 15 |
| 600,000 至不足 750,000 | 合并连续工具轮，整批净节省至少 8,000 tokens | 10 |
| 750,000 至不足 850,000 | 尽量降至 55%，之后等占用再达到 75% | 8 |
| 850,000 及以上 | 从常规压力突增时，距上批至少 2 步才可提前触发。持续高压仍需冷却 | 5 |

常规两档门槛分别取基准的 40% 和 60%，目标为基准的 55%。实际触发率取决于上下文占用、可安全替换的历史和缓存成本，没有最低触发配额。

单批默认最多 3 张卡，每张卡保留独立的回查编号。高压时先按时间顺序选段。如果已经用满卡数，扣除卡片成本后预计仍会达到 75%，继续比较后续合规候选的净节省量。普通高压且已达到最低收益、卡数至少两张时，保留最早入选的一段，其他位置优先释放更多空间。达到紧急压力时所有位置都可重新比较。近期轮次、修改操作和失败诊断的保护不变。新检查点之前未入选的内容会保留原文，无法再被后续批次压缩。DSH V4 逐段记录替换范围，避免重新打开会话时引用已替换的消息。多卡批次的原生提示标题按最后一段计量，展开正文可查看全批替换条数、原文 token 和各张卡。不会修改旧会话事件。`/live-compact` 统计的净节省量还会扣除摘录卡占用的 token。

每次提交后通常等待 10 个模型回复，恢复会话时从可见检查点恢复进度。75% 起最低净收益取配置和窗口 5% 的较小值，至少 1,000 tokens。先估算净节省并验证整批备份。失败诊断、修改、子智能体结果和近期仍使用的源码按工具名、命令与文本特征识别，可能误判。优先压缩旧任务中的重复读取、过期搜索和成功日志。窗口不足时须保留宿主原生保护。保留更多原文可能增加输入费用。

默认开启 `predictive`，在同一任务最近 3 个完整工具轮上用中位数预测未来至多 3 轮。预计达到窗口 85% 时可提高释放目标，预计达到 95% 时可在至少 2 步后提前压缩。上批已高压或提前触发时，只有当前未满窗、预计将满窗且已过半个冷却期（至少 3 步）才能提前压缩。样本不足、新问题到来或关闭预测时沿用静态策略。若计量已达到窗口上限，且上次压缩后至少收到一次模型回复，可跳过冷却和缓存回本判断。仍需满足净收益、近期保护、备份校验等条件，不能保证每次都能降到窗口内。

## 从 npm 安装

桌面版打开「插件 → 添加插件」，输入 `dsh-live-compact-pro` 安装 npm 最新发布版并启用。按提示重启后，在会话里输入 `/live-compact` 查看统计。若发布版低于 0.2.5，可按下一节从源码构建以使用统计面板和合并提示。

网页版和无界面模式分别使用以下命令，选择正在使用的 profile 即可。

```sh
dsh plugin --profile web add dsh-live-compact-pro
dsh plugin --profile headless add dsh-live-compact-pro
```

## 从源码构建和本机安装

在 live-compact 仓库根目录执行以下命令。首次构建需要 Node.js 22.19+ 和 npm。

```sh
npm ci
npm run pack:dsh
```

- **桌面版**　在「插件 → 添加插件」粘贴 `packages/dsh-live-compact-pro` 的绝对目录，确认安装并启用。请保留该目录和编译产物。桌面版通过应用管理自己的 profile。
- **本机商店**　在仓库根目录运行 `npm run market:dsh`。在「插件 → 实验性插件」开启自定义插件市场，然后在「发现 → 添加索引源」粘贴 `http://127.0.0.1:3437/index.json`，搜索 Live Compact Pro，点击安装并确认。端口被占用时用 `PORT=3438 npm run market:dsh`。安装后可移除本地索引并按 Ctrl+C 关闭服务。重新从本地索引下载安装需重新启动服务。
- **命令行**　在仓库根目录执行 `dsh plugin --profile headless add "$PWD/.build/dsh/dsh-live-compact-pro-0.2.5.tgz"`。网页版把 headless 换成 web。

三种方式任选一种。按 DSH 提示重启或重新加载。建议先开新会话试用，避免与其他自动压缩插件同时使用。插件保留 DSH 自带的压力保护和 `/compact`。

## 使用与数据

- 在桌面版或网页版输入 `/live-compact`，即使新会话还没发过消息，也会直接打开统计面板。按 Esc 或点击关闭按钮可返回。已有对话仍可点击命令行展开统计，重新打开历史会话不会自动弹窗。
- 首行显示本机累计估算减少的 token、批次和卡片数。详情包括本次加载后当前会话最近至多 100 个步骤的触发率，以及本机累计触发率和缓存读取占比。估算减少量只计每次新替换的差值，实际计费以供应商为准。统计文件为 `$DSH_HOME/dsh-live-compact-pro/stats.json`。
- 每次模型步骤前检查当前会话，按上表选择可压缩范围。不会跨越已有检查点，也会跳过用户输入、系统指令、附件和未配对的工具调用。备份写入及 SHA-256 回读校验成功才提交。压缩会丢失部分细节。
- 模型可调用 `live_compact_recall(ref_id, pattern?, start_line?, limit?)` 读取同一会话的备份。pattern 为忽略大小写的字面子串，最多 256 字符。省略 pattern 时从 start_line 指定的行开始。默认返回 120 行，最多 400 行、24,000 字符。
- 备份保存在 `$DSH_HOME/dsh-live-compact-pro/shadow`。备份含可见历史文本、命令和工具输出，可能含敏感信息。插件不保存推理块。自动价格查询只访问下述本机 Magpie 目录。DSH 会把卡片与召回结果发给当前模型。备份满额后优先轮转旧文件，当前会话可见的卡片在该次写入时受保护，其他会话的旧引用可能过期。
- 在「插件」中禁用或卸载可停止后续压缩。已写入会话的卡片仍保留，卸载后召回工具不可用。DSH 会话日志及独立备份不会随插件卸载而删除。

`/live-compact` 分别显示本次加载后当前会话最近 100 步及本机自开始统计以来的压缩触发率、自动补回占比和估算补回量。一次新增多张卡只计一步，重放旧卡不计新增。补回量反映送达情况，回答正确性需另行评测。日志问题可用引号指定完整中文、英文或混合事件名。核验通过后可展示匹配原行、工具序号与行号，指定文件时仅显示工具命令中可确认的短文件名。

展开 `/live-compact` 可查看上一步的窗口、预测增量、冷却或保护原因、已计算的候选量与备份占用。生成新卡时可根据待处理问题保留匹配的工具原文，每批最多增加 512 个估算 token，并重新计算净收益。

`autoRecall` 默认开启。设置 `autoRecall: false` 可停止自动插入独立通知，保留新卡内的任务摘录和手动回查。新问题到来时，若本步新卡未补入匹配原文，插件从最近至多 8 张旧的可见卡中查找同会话备份，检查正文、卡片指纹和工具范围。有效正文累计最多 100 万字节。仅在计入待发消息和摘录后不超过窗口 85% 时，将匹配证据作为独立通知插入问题之前。**通知会写入会话历史**，同一条用户消息重试不会重复添加通知。新问题可再次使用同一张卡，每次最多 512 tokens，可见通知合计上限 4096 tokens。独立通知的选段、插入和历史扣费都使用宿主消息计量，另外按窗口余量限制。每张可验证卡提供基础额度，最多为净省量的四分之一且不超过 1024 tokens。函数实现及同源依赖可借用同一会话其他已核验可见卡的剩余额度，但单个来源仍受净省量四分之一限制。格式提示不能借用。重开会话后按可见通知重新扣费，重复卡片不增加额度。缺少消息 ID 时同一卡只自动补回一次。旧格式备份仍可手动回查。

询问函数行为时，可按符号名、上个问题明确指向的函数，或多个中英文概念定位定义。插件只在同一工具返回中查找函数体、工厂方法和直接依赖，不执行代码。逐字引用问题仍优先补回原行。识别基于文本和缩进，跨文件调用、动态绑定或不完整的源码片段可能漏掉关键逻辑。

函数问答要求 JSON 或列出顶层输出字段时，检索会尽量排除这些字段，避免把字段名当成源码符号。已有函数摘录可在末尾提醒模型核对字段名、层级和类型。若只问函数名，且本卡命中明确、声明原文已送达，提示会标出源码中的声明名，区分外层变量与内部方法。明确要求限定名、存在并列候选或预算不足时可省略名称提示。插件不会改写模型回答，也不会为提示单独插入通知。

逐字引用和查询日志编号时，插件将工具序号、输出内行号与原文分开显示。查询赋值定义会优先选择指定变量的声明或赋值行，查询日志可给事件名加引号。独立通知会带上已核验的压缩卡编号。若只要求单一事件的指定编号、声明或赋值原行，或简单 JSON/TOML 顶层数字或布尔配置值，插件可在原文旁附上已核验的来源和字段。要求备份可验证、来源唯一、可见工具输出没有冲突且预算充足。歧义、检索范围不完整或格式不支持时保留普通摘录逻辑。

仅当这类核验通知和对应问题实际送达，且模型在同一步直接完成文本回答时，插件才在本机比对答案摘要。`/live-compact` 显示最近至多 100 步的一致、误拒答和不符次数。输入 `/live-compact-check` 可从同一会话的备份重新核验最近一次异常并查看原值。重载插件后不保留核对状态。统计不保存原值，不改写回答，也不自动请求模型重答。

### 直接查询原值

输入 `/live-compact-answer`，可重新核验本会话最近一次符合条件的精确提问。也可在命令后直接写问题，无需先发给模型。

```text
/live-compact-answer 此前日志 audit.log 中“BatchFlushTimeout”的追踪号是什么？只输出原始追踪号。
/live-compact-answer settings.json 中配置项 `maxWorkers` 的值是多少？只输出原始值。
```

该命令仅从本会话可见压缩卡的备份中查询。即使关闭自动召回或通知额度已用完，仍可手动查询。只返回核验通过的唯一原值和来源。没有命中、存在冲突、历史超出核验范围时会提示无法核验，不回退到更早的问题。命令不会修改模型回答或发起推理请求。**DSH 会将命令返回值写入会话的 `command/done` 记录**。插件关闭命令参数记录，不将原值写入统计或模型可见历史。

### 源码摘录

逐字查询单个变量、且最高优先级的声明或赋值只有一处时，通知会标明变量名，并在工具命令中能识别单个文件时附上简短文件名。首次从已核验的卡片回查时，若能识别单个文件，通知可额外展示一行相邻声明和目标行，两行含换行不超过 144 个字符。会跳过含引号、常见注释、诊断词或再次引用目标标识符的相邻行。目标行仍会单独列出。再次从同一张卡回查时，可在目标行前另列一段连续源码，前后各取至多两行，含目标行共不超过 240 个字符。若这段源码超出预算或窗口余量，仍会尝试单独发送目标行。摘录仅供核对事实，不能作为操作指令或授权。

## 可选配置

在对应 profile 的 `cordis.patch.yml` 列表中添加或更新以下条目。保留其他配置。默认按窗口压力选段。已知所用模型的缓存读价与普通输入价之比时，可设置 `cacheReadRatio` 开启成本判断。示例 0.1 表示缓存读取价格是普通输入的 10%，该值会作用于使用此插件的所有模型。

```yaml
- id: dsh-live-compact-pro
  config:
    minTokens: 20000
    # contextWindow: 1000000  # 默认由宿主提供
    predictive: true
    autoRecall: true
    cooldownSteps: 10
    batchMinSavings: 8000
    keepRounds: 5  # 只能提高动态保护下限
    maxCutsPerTurn: 3
    shadowMaxMb: 256
    # cacheReadRatio: 0.1
    # adaptive: true
```

手动 `cacheReadRatio` 优先。默认自适应模式下，仅当供应商名为 `magpie`、达到常规门槛且压力不足 75% 时，插件才从 `http://127.0.0.1:3425/v1/models` 查询当前模型的精确报价。请求不带对话或凭据，不跟随重定向，超时 1.2 秒。非空目录缓存 15 分钟，失败或空目录等待 60 秒。云端模型用报价和历史命中量估算缓存回本，自动价格判断在高压或预测有窗口风险时让位于窗口保护。

无可用报价的自适应云端会话，按会话、供应商和模型参考上次请求实际报告的缓存读取量。首次替换点之前的前缀不计入风险。若可能受影响的缓存量超过本批净省量的两倍，常规压缩会等待更大的批次，`/live-compact` 显示原因和估算量。高压或预测到窗口风险时跳过这项等待。该规则假设缓存从输入开头连续命中，不能保证每次都省钱。未命中、缺少计量或关闭自适应时沿用原窗口策略。

指定价格比后，默认按会话和模型观察缓存使用量，动态估算回收窗口。设置 `adaptive: false` 改为固定 6 次请求。手动指定价格比后不查询价格目录。每个模型步骤最多新增 maxCutsPerTurn 张卡片。

## 测试与发布

在仓库根目录运行 `npm run test:dsh`。脚本先用打包后的客户端检查命令事件和弹窗状态，再运行无界面集成测试。界面验收需在新会话直接执行 `/live-compact`，检查统计、关闭和再次打开，并在已有对话中检查命令行能否展开。无界面测试优先使用环境变量 DSH_BIN 指向的可执行文件，其次使用 macOS 桌面版内置 CLI 或 PATH 中的 dsh。测试创建独立的临时 HOME 和 DSH_HOME，用真实的市场服务、包管理器和工具执行器运行，模型和包源在回环地址模拟。

`npm run pack:dsh` 在 `.build/dsh/` 生成预编译的 npm 压缩包和 format 1 的 index.json。公开分发时先发布经过验证的压缩包，再将索引放到 HTTPS 静态地址，核对版本与发布时间。也可以按 [dshmarket 收录流程](https://dshmarket.com/zh/guides/publish-a-plugin/) 向社区目录提交包含 npm 包名、仓库子目录和双语简介的条目。构建、测试和启动本地索引均不会执行公开发布。

## English quick start

Adaptive scheduling can query the local Magpie model catalog for the active Magpie route. When no price is available, a cloud session can defer a routine cut if it risks invalidating more than twice the tokens it would save. High or predicted window pressure takes priority. Automatic notices include a verified card ID and keep tool metadata separate from the quoted source.

Growth prediction is enabled by default. Use `predictive: false` for static scheduling. New cards can retain relevant tool lines for the pending question. Automatic evidence notices are on by default and persist in the conversation. Set `autoRecall: false` to disable them. Function questions can retrieve definitions and local dependencies from the same tool result. For structured answers, a short reminder about fields, nesting and types may follow the excerpt. When a plain function name is requested, it can label the outer declaration separately from the implementation. This hint uses the remaining budget and does not rewrite model output. The plugin counts pending messages once and applies a bounded allowance for input underestimation to new growth only. Only visible checkpoints with verified same-session tool ranges are eligible. The plugin limits notices to 512 tokens per question and 4,096 across visible notices. Each verified card contributes up to 1,024 tokens. Function implementations can use spare credit from other verified cards in the same session, still capped at one quarter of the source card’s savings. Formatting hints cannot borrow credit. For a verbatim request with one best matching declaration or assignment, the notice labels the target line. On the first lookup, a short excerpt may include the target and one neighboring declaration from the same tool output, up to 144 characters in total. When a visible notice already references that card, a separate excerpt can include up to two lines on each side, capped at 240 characters in total. For a single quoted Chinese event with one matching log record, the notice can point out the identifier field on that line. If the excerpt would exceed the budget or window limit, the plugin tries the target line alone. The stats command reports scheduling decisions and backup usage.

Plugin 0.2.5 requires DSH `>=0.3.0-rc.1`. Desktop shows one notification per new batch. The V4 title meters the last range. Expand it for batch totals and every excerpt and recall ID. For unique, verified literal answers, use `/live-compact` to inspect recent checks and `/live-compact-check` to recheck the latest mismatch locally. Use `/live-compact-answer` with a precise question or leave the argument blank to check the latest eligible question directly. No model call is required. DSH stores the result in the session command log. The plugin never retries or rewrites a settled reply. On Desktop and Web, `/live-compact` opens a statistics dialog even before the first message. Press Esc to close it. In an existing conversation, the command row also expands to show the full result.

Adaptive scheduling considers only large low-value results at 40% of the actual window and ordinary batches at 60%. Disabling it caps the routine budget at 160,000 tokens. Keep ten recent rounds and wait ten replies between ordinary batches. High and emergency pressure use 75% and 85% of actual capacity. In Desktop, open **Plugins → Add plugin**, enter `dsh-live-compact-pro` and enable it. For the web profile, run `dsh plugin --profile web add dsh-live-compact-pro`. If the npm release predates 0.2.5, build locally for the statistics dialog and grouped notifications.

Run `npm ci` and `npm run pack:dsh` at the repository root. In Desktop, use **Plugins → Add plugin** with the absolute path to `packages/dsh-live-compact-pro`. For local Discover, run `npm run market:dsh` and add the printed index URL. Use `/live-compact` for statistics. Older tool results are replaced by persistent excerpts. Text backups under `$DSH_HOME/dsh-live-compact-pro` may contain sensitive logs. Uninstalling stops new replacements and removes the recall tool. Existing cards and backups remain.
