# 真实任务对照评测

技术目标是比较同一模型和任务在关闭压缩、自动、保守、均衡、节省模式下的完成率和费用。仓库不附带个人会话、网关输出或本机测试报告。请在独立评测环境中准备公开语料并明确设置专用上游。对照会调用模型且产生费用。

`report:work` 的 `differenceUSD` 为关闭组估算费用减去开启组估算费用，正数表示少花，负数表示多花。`byComponentUSD` 分列未缓存输入、缓存读取和输出。只有两组全部交付成功且开启组产生新卡时，才提供 `estimatedSavingsUSD`。

## 运行方式

真实 Codex 会话会产生模型费用。需要已构建的主包、Codex CLI、明确指定的测试网关和提供输入、缓存读取、输出单价的模型。将公开的 Vue 3.5.13 和 D3 7.9.0 分别解压到 `.build/adaptive-src/vue` 与 `.build/adaptive-src/d3`。设置 `LIVE_COMPACT_BENCH_UPSTREAM` 为测试网关源地址（不含路径和凭据），`LIVE_COMPACT_BENCH_MODEL` 为完整模型 ID，`LIVE_COMPACT_STRATEGY` 分别设为 `auto`、`conservative`、`balanced`、`economy`。只需准备源码，无需运行历史实验循环。每条命令启动一个独立的只读会话，最多 48 次模型请求，沿用实验的 low 推理设置。

```sh
node scripts/codex-ab.mjs vue off work
node scripts/codex-ab.mjs vue auto work
node scripts/codex-ab.mjs d3 auto work
node scripts/codex-ab.mjs d3 off work
```

将同一项目输出的两条 `Task report` 路径按 off、auto 的顺序传给报告命令。以下环境变量分别指向两个 result.json。

```sh
npm run report:work -- "$OFF_REPORT" "$AUTO_REPORT"
```

报告检查项目、源码和清单哈希、模型、价格和任务完整性。原始命令、回答、会话记录和备份只留在各自的 `.build/adaptive-work` 子目录，可能含敏感内容。对外分享时只使用汇总报告。两个组都挂载独立目录的按卡回查 MCP，只有 auto 组允许新增压缩。不要把评测的 MCP 配置复制到日常共享目录。

## 判分与解释

前十轮复用长会话源码审阅流程。第一轮约定后续交付要附带审阅编号。第十一轮要求诊断 Vue 内联样式解析或 D3 最近索引的边界行为，允许只读调查。第十二轮要求仅凭会话记录返回可检查版本的 JSON Patch。评分程序逐项比较结构、值和数组顺序，不执行模型输出，也不改写项目。

- `scores` 分开列出业务答案正确、遵守历史约束、两者同时达成。非法 JSON 计为失败。第二项任务额外检查没有工具调用。
- `readCalls` 和 `repeatedReads` 按成功的常见读取命令及完全相同命令的重复次数统计。失败命令同理。不同写法、不同范围或不同参数无法合并。两项都只能作为重复工作的线索。
- `recallCalls` 和 `successfulRecalls` 统计主动调用和至少返回一行的次数。自动回填的估算量含历史重放，单独计入 `evidenceTokens`。命中行不保证答案正确。
- `nativeCompactions` 统计 Codex 会话日志中的 `compacted` 事件。若客户端使用其他记录格式，此值可能偏低。
- `estimatedUSD` 按请求的未命中输入、缓存读取和含推理的输出乘以网关报价。缓存写入非零或用量记录缺失会中止。费用是估算值，未核对供应商账单。
- `exercised: false` 表示 auto 组没触发新切割，此时不能据此推断压缩效果。建议交换顺序、多次独立重复，分别报告成功率和费用。此实验覆盖只读排查和补丁生成，不代表完整仓库修复的通过率。

## 独立 DSH 编程回归

在源码仓库中运行 `npm run bench:coding` 可离线检查隔离工作区能否读写、构建、修复并运行独立测试。实际模型回归要求单独配置评测环境，使用新输出目录。只有用户有意选择 `--live` 时才调用模型。另可使用 `--native` 向模型提供函数工具。工具协议会明显影响结果，汇总脚本禁止把不同协议的会话混为一组。

### 50 轮多文件任务

在源码仓库运行 `npm run bench:multi` 可用临时项目演练语法诊断、类型检查、跨模块修复、声明生成和产物验收。正式评测显式指定 `--live`、策略和全新输出目录。模型全程自由选择固定的三个函数，不强制写入或执行构建。每个修改题都要求本题改变指定文件，最后一次修改后构建通过，并在单独进程中通过 121 组输入。失败题不替换答案。查看项目内的 docs/MULTI_50.md 了解结果。

第二个工程项目为重试队列调度器。运行 `npm run bench:multi -- --project queue --window 36000` 离线验证语法及跨文件故障、三版调度规则和两种优先级的 242 组输入。真实模式需要显式传入 `--live` 并指定单独的输出目录。详见源码仓库中的 `docs/QUEUE_50.md`。

### 回滚预算、空答续行与缓存等待期

在下述命令上加 `--recovery`，对同一历史轮换三档输出预算。用 `--verifyBindings` 在自动和均衡模式重放已送达的绑定提示。单独用 `--interrupt write` 或 `--interrupt pass` 运行短工程中断演练，分别在两次写入后和成功构建后模拟零计量空答。缓存实验单独运行 `scripts/dsh-recovery-wait.mjs`，只在临时副本中改变等待条件。详见源码仓库中的 `docs/RECOVERY_100.md`。

### 缓存恢复、跨模块回滚与状态提醒

在下述命令上增加 `--rollback`。第一批第 81 轮使用临时新前缀，第 82 轮切回原前缀。第二批第 81 到 83 轮分别使用新前缀，此后沿用最后一个。第 79、93 轮仅在内存中保存待答历史。主会话结束后各做一组同预算对照，双方保留相同交付字段，仅一方有状态核对提示。用 `node scripts/report-dsh-state.mjs DIR PREFIX --rollback` 校验所有会话、输出格式分类和提醒顺序。对自动和均衡模式追加 `--confirm` 可重新运行新版，主任务预算不变，两道题的提醒重放预算均为 2,400 tokens。以 `node scripts/report-dsh-state.mjs DIR PREFIX --confirm` 单独输出这八场结果。详见源码仓库的 `docs/ROLLBACK_100.md`。

### 全局依赖、连续状态和输出预算

在下述手写源码任务命令上增加 `--state`，使用新版四种策略、关闭组及旧版保守模式。每场第 88、92、93、95 题主试验预算为 2,400 tokens，其他题为 1,200 tokens。结束后分别对第 92、93 题的原始可见历史做两档输出预算的配对请求。独立计费，探针不写回主会话。运行 `node scripts/report-dsh-state.mjs DIR PREFIX` 校验并导出主请求、切点和预算明细。详见源码仓库的 `docs/STATE_100.md`。

### 手写源码、多语言诊断与嵌套任务

在源码仓库执行 `node scripts/deep-corpus.mjs` 准备并校验只读公开语料，需要 Python 3 和 Clang。随后以 `--free --hundred --evolution --deep` 运行两个项目。只有显式添加 `--live` 才会产生模型费用。主实验使用 `scripts/report-dsh-long.mjs` 的 `--deep` 选项，自动模式边界复测用 `--paired` 单独计量。详见源码仓库的 `docs/DEEP_100.md`。

### 跨版本重构、依赖与混合输入

`npm run bench:multi -- --free --hundred --evolution --project pricing --window 36000` 离线演练五个版本的计价任务，替换为 `queue` 可演练队列任务。仅显式加 `--live` 并配置独立测试入口才调用模型。运行 `node scripts/report-dsh-long.mjs DIR requests.csv --evolution cuts.csv artifacts.csv` 可分别校验逐请求计量、切点和同文件读前读后增量。完整结果见源码仓库中的 `docs/EVOLUTION_100.md`。

### 第二次及后续改写对照

在下述 100 轮工程中，使用旧版均衡作为附加对照，运行 `node scripts/report-dsh-long.mjs DIR report.csv --renew`。新工具结果折叠会核对输入中的实际工具调用和返回编号。对照同时检查切点所在用户轮、下一切点之前和到会话末尾的费用。结果见源码仓库的 `docs/RENEW_100.md`。

### 100 轮多次压缩回归

使用 `npm run bench:multi -- --free --hundred --project queue --window 36000` 进行离线演练，另一个工程为 `pricing`。模型实测需要显式提供 `--live` 和独立的输出目录。两个工程沿用前 50 轮的业务任务，继续执行日志核查和两次跨文件变更。同一请求中有多张卡时只计算一次压缩批次。详见源码仓库的 `docs/LONG_100.md`。

### 热缓存与自由工具选择

`npm run bench:multi -- --free --project queue --window 36000` 在本地演练自由工具模式。另一个项目使用 `--project pricing`。离线演练使用合成调用，真实模式必须显式添加 `--live`。真实运行保持版本标记和原始业务题，工具选择交给模型。每次请求记录脱敏的切点预测和实际用量，用 `node scripts/report-dsh-free.mjs DIR report.csv` 校验成对的完整会话。见源码仓库中的 `docs/FREE_50.md`。

### 固定工具轨迹与缓存实验

运行 `npm run bench:multi -- --fixed --project pricing` 或把 `pricing` 改为 `queue` 做离线演练。在独立评测环境显式添加 `--live` 才会调用模型。固定轨迹由脚本驱动 DSH 执行读写和构建，模型负责交付。第 14 轮允许压缩。第一批换新前缀，第二批沿用已有前缀。额外探针在主试验结束后使用相同历史比较冷启动、预热旧前缀后的首次请求和完整重放。`--interference` 只适用于独立的均衡模式短测，注入一个错误业务值验证后续恢复。详细数据见源码仓库中的 `docs/FIXED_50.md`。

### 参数错误和版本歧义

同一工程题遇到无效参数，评测桥最多返回两次固定错误反馈，计入 12 步上限。它会继续使用自动选择工具，模型可以更正或停止。未授权的工具、只读题的写入请求、非工程题和最终答错的情况不走纠错流程。使用 `--probe` 单独演练参数缺失，或 `--versions --window 30000` 演练同一文件的最早和最近快照。两类附加测试不会补写正式成绩。用 `npm run report:repeat -- DIR report.csv` 在本地合并两批正式数据。

## 策略验收

使用同一份公开任务，交替交换开关顺序，按策略分别报告执行成功率、历史约束、重复读取、复测失败、未缓存输入、回填、输出和费用。应覆盖同名日志、多个文件交错修改、修复后复测以及长会话约束撤销。触发新卡前后的读取关联只能提示调查方向，不能证明因果。只有真实任务对照支持时再调整保留轮数、冷却和压力阈值。

## 调度回放

可用同一批 DSH 本地日志比较固定调度和预测调度。两次都要使用相同窗口、起止时间和代码。回放不会发起模型调用，原日志包含私有历史，须自行选择可用于实验的数据。

```sh
PREDICTIVE=0 WINDOWS=512000,256000 node scripts/replay-dsh.mjs "$FIXTURE_DIR"
PREDICTIVE=1 WINDOWS=512000,256000 node scripts/replay-dsh.mjs "$FIXTURE_DIR"
```

重点对照超窗步骤、连续触发、累计输入量、最少保留工具轮和备份核验数。回放固定原模型回复，不模拟原生压缩或新增自动召回对后续回答的影响。
