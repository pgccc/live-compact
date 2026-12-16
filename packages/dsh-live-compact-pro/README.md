# Live Compact Pro for DeepSeek Harness

把较早的工具调用和输出压缩为摘录卡，按需回查原文。复用 [live-compact](https://github.com/pgccc/live-compact) 的选段、摘录、成本判断和备份逻辑。插件直接写入 DSH 的会话历史，无需代理、额外密钥或摘要模型。已在 DSH 0.3.0-rc.3 测试。

## 从 npm 安装

桌面版打开「插件 → 添加插件」，输入 `dsh-live-compact-pro@0.1.0`，确认安装并启用。按提示重启后，在会话里输入 `/live-compact` 查看统计。

网页版和无界面模式分别使用以下命令，选择正在使用的 profile 即可。

```sh
dsh plugin --profile web add dsh-live-compact-pro@0.1.0
dsh plugin --profile headless add dsh-live-compact-pro@0.1.0
```

## 从源码构建和本机安装

在 live-compact 仓库根目录执行以下命令。首次构建需要 Node.js 22.19+ 和 npm。

```sh
npm ci
npm run pack:dsh
```

- **桌面版**　在「插件 → 添加插件」粘贴 `packages/dsh-live-compact-pro` 的绝对目录，确认安装并启用。请保留该目录和编译产物。桌面版通过应用管理自己的 profile。
- **本机商店**　在仓库根目录运行 `npm run market:dsh`。在「插件 → 实验性插件」开启自定义插件市场，然后在「发现 → 添加索引源」粘贴 `http://127.0.0.1:3437/index.json`，搜索 Live Compact Pro，点击安装并确认。端口被占用时用 `PORT=3438 npm run market:dsh`。安装后可移除本地索引并按 Ctrl+C 关闭服务。重新从本地索引下载安装需重新启动服务。
- **命令行**　在仓库根目录执行 `dsh plugin --profile headless add "$PWD/.build/dsh/dsh-live-compact-pro-0.1.0.tgz"`。网页版把 headless 换成 web。

三种方式任选一种。按 DSH 提示重启或重新加载。建议先开新会话试用，避免与其他自动压缩插件同时使用。插件保留 DSH 自带的压力保护和 `/compact`。

## 使用与数据

- 在支持斜杠命令的界面输入 `/live-compact` 查看本机累计压缩次数、估算减少的上下文 token 和缓存读取占比。估算减少量只计每次新替换的差值，实际计费以供应商为准。统计文件为 `$DSH_HOME/dsh-live-compact-pro/stats.json`。
- 每次模型步骤前检查当前会话，默认达到 20,000 tokens 后才考虑压缩，保留最近 3 个完整工具轮。不会跨越已有检查点，也会跳过用户输入、系统指令、附件和未配对的工具调用。备份写入及 SHA-256 回读校验成功才提交。压缩会丢失部分细节。
- 模型可调用 `live_compact_recall(ref_id, pattern?, start_line?, limit?)` 读取同一会话的备份。pattern 为忽略大小写的字面子串，最多 256 字符。省略 pattern 时从 start_line 指定的行开始。默认返回 120 行，最多 400 行、24,000 字符。
- 备份保存在 `$DSH_HOME/dsh-live-compact-pro/shadow`。备份含可见历史文本、命令和工具输出，可能含敏感信息。插件不保存推理块，不主动发起网络请求。DSH 会把卡片与召回结果发给当前模型。备份满额后优先轮转旧文件，当前会话可见的卡片在该次写入时受保护，其他会话的旧引用可能过期。
- 在「插件」中禁用或卸载可停止后续压缩。已写入会话的卡片仍保留，卸载后召回工具不可用。DSH 会话日志及独立备份不会随插件卸载而删除。

## 可选配置

在对应 profile 的 `cordis.patch.yml` 列表中添加或更新以下条目。保留其他配置。默认只按长度选段。已知所用模型的缓存读价与普通输入价之比时，可设置 `cacheReadRatio` 开启成本判断。示例 0.1 表示缓存读取价格是普通输入的 10%，该值会作用于使用此插件的所有模型。

```yaml
- id: dsh-live-compact-pro
  config:
    minTokens: 20000
    keepRounds: 3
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

In Desktop, open **Plugins → Add plugin**, enter `dsh-live-compact-pro@0.1.0` and enable it. For the web profile, run `dsh plugin --profile web add dsh-live-compact-pro@0.1.0`. The following steps are only needed for a local build.

Run `npm ci` and `npm run pack:dsh` at the repository root. In Desktop, use **Plugins → Add plugin** with the absolute path to `packages/dsh-live-compact-pro`. For local Discover, run `npm run market:dsh` and add the printed index URL. Use `/live-compact` for statistics. Older tool results are replaced by persistent excerpts. Text backups under `$DSH_HOME/dsh-live-compact-pro` may contain sensitive logs. Uninstalling stops new replacements and removes the recall tool. Existing cards and backups remain.
