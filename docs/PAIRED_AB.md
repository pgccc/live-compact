# 跨项目长会话配对回归

用同一路由和同一组固定工具输出比较两个 DSH 引擎，也可加入关闭插件的对照组。脚本模拟宿主计量和检查点插入。真实执行时，模型依次生成摘要和答案，后续请求沿用本组自己的历史。工具读取顺序固定，不执行源码中的命令，不读取用户历史，也不测桌面界面或自主选工具能力。

## 准备

在仓库根目录使用 Node.js 22.18 以上版本和项目开发依赖。将 [语料清单](../scripts/paired-corpus.json) 指向的四份发布包按 SHA-256 核对后解包。将项目根目录分别放在 `.build/source/gin`、`click`、`zod`、`lodash`，去掉发布包外层目录。比如 Gin 下直接包含 gin.go，Click 下直接包含 src/click。准备脚本逐段校验全部 84 份读取结果，拒绝覆盖不一致的旧语料。

`BASE` 指向保存旧版源码的本地项目目录。可在修改前先执行 A 的构建命令。A/B 需要导出兼容的 DshCompact 和 dshInputPressure。两组共用同一个计量模块。只加载可信本地模块。

```sh
mkdir -p .build/paired
node scripts/paired-prepare.mjs .build/source .build/paired/corpus
node_modules/.bin/esbuild "$BASE/src/adapters/dsh.ts" --bundle --platform=node --format=esm --outfile=.build/paired/a.mjs
node_modules/.bin/esbuild src/adapters/dsh.ts --bundle --platform=node --format=esm --outfile=.build/paired/b.mjs
node_modules/.bin/esbuild src/core/tokens.ts --bundle --platform=node --format=esm --outfile=.build/paired/meter.mjs
LIVE_COMPACT_PAIRED_ENGINE=.build/paired/b.mjs LIVE_COMPACT_PAIRED_CORPUS=.build/paired/corpus node --test scripts/paired-*.test.mjs
```

## 执行与恢复

先运行离线演练。使用 1,048,576 窗口，模型回复为空，无缓存计量。输出仅供检查请求规模和执行路径。

```sh
set -- --a .build/paired/a.mjs --b .build/paired/b.mjs --meter .build/paired/meter.mjs \
  --corpus .build/paired/corpus --rounds 2
npm run bench:paired -- "$@" --out .build/paired/dry
```

下面第一条命令会经专用测试网关（须设置 `LIVE_COMPACT_BENCH_UPSTREAM` 为不含路径和凭据的源地址，并指定 `LIVE_COMPACT_BENCH_MODEL`）发送公开源码和合成日志并产生费用。请核对目录里的完整模型 ID。默认两轮共 304 次模型请求，每组 8 条长会话，最多 104 对计分题。温度为 0，最大输出为 8192 tokens。新实验须使用新的输出目录。

```sh
npm run bench:paired -- "$@" --out .build/paired/run --model "$LIVE_COMPACT_BENCH_MODEL" --live
node scripts/paired-ab.mjs --report .build/paired/run > .build/paired/result.json
```

遇到网络或模型错误立即停止。确认故障已解除后，按原参数加 `--resume` 和 `--live` 继续。脚本逐条重建已完成请求，确认模型、价格、代码、题面、历史哈希和评分后才补缺。临时卡号会重新生成，缓存冷热和后续费用可能变化。强制终止可能留下 .running 锁文件，须核对其中的进程已结束再清理。运行目录含问题、原始回答与证据片段，建议只分享汇总。报告命令不联网。

## A/B/C 三组对照

在修改前将旧版引擎构建为 `.build/paired/b.mjs`，改完再按上述方式构建新版 `.build/paired/c.mjs`。加上 `--abc` 后 A 只使用宿主计量，不压缩、不召回。B 使用旧引擎，C 使用新引擎及所选模型的目录报价。相邻轮次反转同一项目的执行顺序。以下命令先离线检查百万窗口和小窗口路径。

```sh
set -- --abc --b .build/paired/b.mjs --c .build/paired/c.mjs --meter .build/paired/meter.mjs \
  --corpus .build/paired/corpus --rounds 2
node scripts/paired-ab.mjs "$@" --out .build/paired/abc-dry
node scripts/paired-ab.mjs "$@" --out .build/paired/abc-small --window 128000
```

实测使用模型目录窗口，禁止用 `--window` 覆盖。下面第一条命令会产生费用。两轮共 24 条会话、456 次请求，最多 104 组三方计分题。

```sh
node scripts/paired-ab.mjs "$@" --live --model "$LIVE_COMPACT_BENCH_MODEL" --out .build/paired/abc-run
node scripts/paired-ab.mjs --report .build/paired/abc-run --abc > .build/paired/abc-result.json
```

三组数据齐全才纳入对照，`comparisons` 按同一批样本分别计算 AB、BC 和 AC 的胜负。短、中、长阶段分别对应前 2、3～4、5～6 次审阅，随后才是问答。完整会话的 `triggeredByTurn` 分别报告截至第 2、4、6 次审阅时曾触发压缩的会话比例。阶段共享同一段历史，不可视为相互独立的会话。若某组没有发生压缩或自动通知，不能用该组的零误拒答推断压缩后的召回效果。

## 压缩后的专项对照

使用 `--abc --post-cut` 比较两个按真实窗口调度的版本。B 和 C 都收到同一目录报价，C 另需导出 `DshCompact.localAnswer`。在普通三组模式下 B 仍接收旧版宿主参数。以下命令接续上面的三组参数，第一条离线，第二条会产生费用。

```sh
node scripts/paired-ab.mjs "$@" --post-cut --out .build/paired/post-cut-dry
node scripts/paired-ab.mjs "$@" --post-cut --live --model "$LIVE_COMPACT_BENCH_MODEL" --out .build/paired/post-cut-run
node scripts/paired-ab.mjs --report .build/paired/post-cut-run > .build/paired/post-cut.json
```

在四个项目每条会话的后四批读取中插入共 28 份不同的合成遥测日志，合计 52 份工具输出。该规模按 DeepSeek V4.1 Flash 的约 84 万输入 tokens 校准，其他分词器或窗口可能不适用。真实请求不修改窗口或触发门槛。B、C 各自必须在第六次审阅请求前实际替换过工具历史，否则中止该次运行。离线演练没有真实用量锚点，不能用来估算线上触发时机。

报告中 `postCut.archived` 只比较 B、C 均已移除全部目标来源的同题样本，A 保留相同题目作基线。`archivedFacts` 限定为事实题，`noticeOnlyFacts` 还要求各锚点在本次通知前不可见、在本次通知中全部出现。函数题锚点为声明，仍需单独检查函数体完整性。`localLookup` 只统计 C 的独立本机查询，覆盖率分母为全部配对问题，准确率分母为实际返回结果的问题。本机结果不送给模型，不替换模型分数。记录中含本机返回值，分享时优先使用统计报告。

## 统计口径

- Gin 1.10.0、Click 8.1.8、Zod 3.25.76、Lodash 4.17.21 每轮各开两条独立会话。相邻轮次交换执行顺序。每条先审阅六批共 21 份源码和 3 份合成日志，再连续答 13 题。编号随项目和轮次变化。源码按去除首尾空白后的整行比较。JSON 按解析后的类型、值、字段集合和数组顺序比较。
- 配对键为项目、轮次和轮内请求序号。核对模型、题面、预期答案和题型。两侧都成功才进入配对，费用包括配对的摘要请求。失败和缺对数见 excluded。可用 byProject、byType 和 byRound 检查结果能否复现。onlyA 和 onlyB 是单边答对的题数，同一会话内的题目有关联。
- sessionTrigger 只统计满 19 个请求的完整配对会话。stepTrigger 以宿主决策步为分母，含工具步骤。一次实际新增多张卡只计一步。candidateSteps 包含评估后推迟的候选，cacheDeferredSteps 单列缓存保护。changedNotices 忽略动态卡号后比较独立通知。
- visibleAccuracy 和 falseRefusal 限定为 3 道源码事实题及 5 道日志事实题，且本题之前的模型可见历史包含全部答案锚点。只答 UNKNOWN 算误拒答。noticeAccuracy 进一步要求本轮独立通知包含全部锚点。同一批通知命中题中，`noticeFalseRefusal` 统计只回答 UNKNOWN 的比例，`verifiedNoticeFalseRefusal` 进一步限定为明确记录本轮通知已通过唯一性核验的题目（需 `--post-cut`）。分母为空时比率为 null。锚点可见仅说明内容已送达，无法证明答案一定来自这份通知。两道缺失题、三道结构化任务单独计分。
- overWindow 用可计量的成功请求中输入与输出之和超过目录窗口的比例。失败请求另列，不能据此推断窗口极限。usage.estimatedUSD 按实际输入扣除缓存部分后分别计价，再加输出费。缺少价格或用量显示 null，不能当作供应商账单。

## 运行时统计

`live-compact stats --json` 中的 `stats.activity` 记录上报决策的请求数、实际新增压缩的请求数、补回证据的请求数和估计补回 token 数。triggerRate 与 recallRate 为 0 到 1 之间的比值，无样本时为 null。旧文件中的累计修改可能包含重放，因此升级后另起分母。只报告成功替换的 AGY 回调不进入分母。运行时不记录标准答案，回答准确率和误拒答率仅在有评分依据的实验中计算。
