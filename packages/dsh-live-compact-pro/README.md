# Live Compact Pro for DeepSeek Harness

把较早的工具调用和输出压缩为摘录卡，按需回查原文。复用 [live-compact](https://github.com/pgccc/live-compact) 的选段、摘录、成本判断和备份逻辑。插件直接写入 DSH 的会话历史，无需代理、额外密钥或摘要模型。

插件 0.2.4 修复了桌面版 `/live-compact` 统计被截断后无法展开的问题。DSH 版本要求为 `>=0.3.0-rc.1`，包含 0.3.0 的各个 RC、正式版及后续版本，不设上限。

## 默认优先保留近期工作

读取文件和搜索时，带连字符的 `touch-target` 等关键词不再被识别为 `touch` 命令。成功输出中的疑似诊断词会保留命中行与前后各两行，空间不足则保留该轮。明确失败、修改操作和近期使用的文件仍受保护。摘录已显示的单项调用省去重复的命令清单。

DSH 使用当前模型的 `request/context` 窗口。切换模型或窗口未知时，等宿主提供该模型的窗口，或使用配置中的 `contextWindow`。最低输入量默认 20,000 tokens。

常规压缩以实际窗口与 160,000 tokens 中的较小值为基准。高压和紧急保护始终按模型实际窗口判断。下表以百万窗口为例。

| 当前上下文 | 处理方式 | 至少保留最近工具轮 |
| --- | --- | ---: |
| 低于 64,000 | 不新增压缩 | 全部 |
| 64,000 至不足 96,000 | 只处理超过 32,000 tokens 的低价值输出 | 15 |
| 96,000 至不足 750,000 | 合并连续工具轮，整批净节省至少 8,000 tokens | 10 |
| 750,000 至不足 850,000 | 尽量降至 55%，之后等占用再达到 75% | 8 |
| 850,000 及以上 | 从常规压力突增时，距上批至少 2 步才可提前触发。持续高压仍需冷却 | 5 |

常规两档门槛分别取基准的 40% 和 60%，目标为基准的 55%。长工具会话的目标触发率为 5%～10%，短会话和缺少可压缩证据时允许低于 5%。

每次提交后通常等待 10 个模型回复，恢复会话时从可见检查点恢复进度。75% 起最低净收益取配置和窗口 5% 的较小值，至少 1,000 tokens。单批默认最多 3 张卡，DSH 将每张卡单独显示。先估算净节省并验证整批备份。失败诊断、修改、子智能体结果和近期仍使用的源码按工具名、命令与文本特征识别，可能误判。优先压缩旧任务中的重复读取、过期搜索和成功日志。窗口不足时须保留宿主原生保护。保留更多原文可能增加输入费用。

## 从 npm 安装

桌面版打开「插件 → 添加插件」，输入 `dsh-live-compact-pro@0.2.4`，确认安装并启用。按提示重启后，在会话里输入 `/live-compact` 查看统计。

网页版和无界面模式分别使用以下命令，选择正在使用的 profile 即可。

```sh
dsh plugin --profile web add dsh-live-compact-pro@0.2.4
dsh plugin --profile headless add dsh-live-compact-pro@0.2.4
```

## 从源码构建和本机安装

在 live-compact 仓库根目录执行以下命令。首次构建需要 Node.js 22.19+ 和 npm。

```sh
npm ci
npm run pack:dsh
```

- **桌面版**　在「插件 → 添加插件」粘贴 `packages/dsh-live-compact-pro` 的绝对目录，确认安装并启用。请保留该目录和编译产物。桌面版通过应用管理自己的 profile。
- **本机商店**　在仓库根目录运行 `npm run market:dsh`。在「插件 → 实验性插件」开启自定义插件市场，然后在「发现 → 添加索引源」粘贴 `http://127.0.0.1:3437/index.json`，搜索 Live Compact Pro，点击安装并确认。端口被占用时用 `PORT=3438 npm run market:dsh`。安装后可移除本地索引并按 Ctrl+C 关闭服务。重新从本地索引下载安装需重新启动服务。
- **命令行**　在仓库根目录执行 `dsh plugin --profile headless add "$PWD/.build/dsh/dsh-live-compact-pro-0.2.4.tgz"`。网页版把 headless 换成 web。

三种方式任选一种。按 DSH 提示重启或重新加载。建议先开新会话试用，避免与其他自动压缩插件同时使用。插件保留 DSH 自带的压力保护和 `/compact`。

## 使用与数据

- 输入 `/live-compact`，首行显示本机累计估算减少的 token、批次和卡片数。桌面版点击命令行可展开详情，查看本次加载后当前会话最近至多 100 个步骤的触发率，以及本机累计触发率和缓存读取占比。估算减少量只计每次新替换的差值，实际计费以供应商为准。统计文件为 `$DSH_HOME/dsh-live-compact-pro/stats.json`。
- 每次模型步骤前检查当前会话，按上表选择可压缩范围。不会跨越已有检查点，也会跳过用户输入、系统指令、附件和未配对的工具调用。备份写入及 SHA-256 回读校验成功才提交。压缩会丢失部分细节。
- 模型可调用 `live_compact_recall(ref_id, pattern?, start_line?, limit?)` 读取同一会话的备份。pattern 为忽略大小写的字面子串，最多 256 字符。省略 pattern 时从 start_line 指定的行开始。默认返回 120 行，最多 400 行、24,000 字符。
- 备份保存在 `$DSH_HOME/dsh-live-compact-pro/shadow`。备份含可见历史文本、命令和工具输出，可能含敏感信息。插件不保存推理块，不主动发起网络请求。DSH 会把卡片与召回结果发给当前模型。备份满额后优先轮转旧文件，当前会话可见的卡片在该次写入时受保护，其他会话的旧引用可能过期。
- 在「插件」中禁用或卸载可停止后续压缩。已写入会话的卡片仍保留，卸载后召回工具不可用。DSH 会话日志及独立备份不会随插件卸载而删除。

## 可选配置

在对应 profile 的 `cordis.patch.yml` 列表中添加或更新以下条目。保留其他配置。默认按窗口压力选段。已知所用模型的缓存读价与普通输入价之比时，可设置 `cacheReadRatio` 开启成本判断。示例 0.1 表示缓存读取价格是普通输入的 10%，该值会作用于使用此插件的所有模型。

```yaml
- id: dsh-live-compact-pro
  config:
    minTokens: 20000
    # contextWindow: 1000000  # 默认由宿主提供
    cooldownSteps: 10
    batchMinSavings: 8000
    keepRounds: 5  # 只能提高动态保护下限
    maxCutsPerTurn: 3
    shadowMaxMb: 256
    # cacheReadRatio: 0.1
    # adaptive: true
```

指定价格比后，默认按会话和模型观察缓存使用量，动态估算回收窗口。设置 `adaptive: false` 改为固定 6 次请求。插件不会联网查询价格。每个模型步骤最多新增 maxCutsPerTurn 张卡片。

## 测试与发布

在仓库根目录运行 `npm run test:dsh`。脚本优先使用环境变量 DSH_BIN 指向的可执行文件，其次使用 macOS 桌面版内置 CLI 或 PATH 中的 dsh。测试创建独立的临时 HOME 和 DSH_HOME，用真实的市场服务、包管理器和工具执行器运行，模型和包源在回环地址模拟。

`npm run pack:dsh` 在 `.build/dsh/` 生成预编译的 npm 压缩包和 format 1 的 index.json。公开分发时先发布经过验证的压缩包，再将索引放到 HTTPS 静态地址，核对版本与发布时间。也可以按 [dshmarket 收录流程](https://dshmarket.com/zh/guides/publish-a-plugin/) 向社区目录提交包含 npm 包名、仓库子目录和双语简介的条目。构建、测试和启动本地索引均不会执行公开发布。

## English quick start

Plugin 0.2.4 requires DSH `>=0.3.0-rc.1`. The first line of `/live-compact` shows estimated token savings, batches and cards. Click the command row in Desktop to expand the full statistics.

Ordinary pruning starts at 60% of the smaller of 160,000 tokens and the actual window. Keep ten recent rounds and wait ten replies between ordinary batches. High and emergency pressure use 75% and 85% of actual capacity. In Desktop, open **Plugins → Add plugin**, enter `dsh-live-compact-pro@0.2.4` and enable it. For the web profile, run `dsh plugin --profile web add dsh-live-compact-pro@0.2.4`. The following steps are only needed for a local build.

Run `npm ci` and `npm run pack:dsh` at the repository root. In Desktop, use **Plugins → Add plugin** with the absolute path to `packages/dsh-live-compact-pro`. For local Discover, run `npm run market:dsh` and add the printed index URL. Use `/live-compact` for statistics. Older tool results are replaced by persistent excerpts. Text backups under `$DSH_HOME/dsh-live-compact-pro` may contain sensitive logs. Uninstalling stops new replacements and removes the recall tool. Existing cards and backups remain.
