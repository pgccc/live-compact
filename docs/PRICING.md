# 模型价格和上下文策略

## 配置示例

在代理配置文件中合并下面两个字段，保留原有上游和端口。独立运行可使用 `live-compact start --config ./proxy.json`，常驻服务读取存储目录下的 `proxy.json`，修改后重启服务。DSH 使用插件配置中的同名字段，原生钩子使用插件选项。以下数字是演示值。

```json
{
  "strategy": "auto",
  "modelPrices": {
    "provider-a/model-x": { "input": 1, "cached": 0.1, "output": 4 },
    "provider-b/model-x": { "input": 2, "cached": 0.5, "output": 6 },
    "model-y": { "input": 0.5, "cached": 0, "output": 2 }
  }
}
```

单位是**美元 / 百万文本 tokens**。普通输入价格须大于零，缓存读取价格允许为零且不超过普通输入价格，输出价格非负。三项都要填写。模型 ID 区分大小写，优先完整路由名，其次精确模型名。只在用户希望所有路由共用价格时设置短名称。没有模糊匹配，未知模型没有有效报价时不估算美元。

临时使用可设置 `LIVE_COMPACT_MODEL_PRICES` 为上述 modelPrices 对象的 JSON 字符串，以及 `LIVE_COMPACT_STRATEGY`。独立配置优先于环境变量。用 `live-compact doctor --config ./proxy.json --model provider-a/model-x --json` 离线核对本地价格。doctor 不会探测网关。

## 费用来源

1. 用量记录的 `usage.cost_usd` 为有效非负数时，按上游回报统计，含零费用。
2. 否则优先使用上游精确匹配的模型报价。自适应云端代理向当前 HTTPS 上游同源模型目录查询，识别 `pricing.prompt`、`pricing.input_cache_read`、`pricing.completion`（每 token）。不转发用户凭证、请求头或查询参数，不跟随重定向。不探测本机、显式私网地址或预设网关。DSH 和原生钩子只使用宿主随模型提供的 pricing 元数据，不主动联网查价。
3. 报价缺失时先用用户配置，再用内置参考价。代理响应头 `x-live-compact-price-source` 显示可用的报价来源 upstream、custom 或 builtin。报价用于估算和调度，无法改变供应商扣款。
4. 用量完整时，按未缓存输入、缓存读取和输出分别计费。缺少必要计数、存在未单独定价的缓存写入或模型不一致时不推算该笔费用。已包含在输出中的推理 tokens 不重复计费。工具、存储、图像、音频、特别服务等级、折扣和税费不在内置价内。

`status --period 7d` 分开汇总上游回报和估算金额，标明覆盖的记录数。没有关闭组就不能从节省的 tokens 直接推算账单差额。详见[统计口径](ADVANCED.md#实际少发多少费用怎么算)。

### 公开参考价

2026-12-23 核对的公开标准文本价格快照。默认值不会在线自动更新，实际扣费以提供商账单为准。不同套餐和转售路由可能有不同报价。

| 模型与官方来源 | 输入 | 缓存读取 | 输出 |
| --- | ---: | ---: | ---: |
| [gpt-5.4](https://developers.openai.com/api/docs/models/gpt-5.4) | 2.50 | 0.25 | 15 |
| [gpt-5.4-mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | 0.75 | 0.075 | 4.50 |
| [gpt-5-mini](https://developers.openai.com/api/docs/models/gpt-5-mini) | 0.25 | 0.025 | 2 |
| [claude-sonnet-4-6、claude-sonnet-4-5](https://platform.claude.com/docs/en/about-claude/pricing) | 3 | 0.30 | 15 |
| [claude-haiku-4-5](https://platform.claude.com/docs/en/about-claude/pricing) | 1 | 0.10 | 5 |
| [gemini-3.5-flash-lite](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) | 0.30 | 0.03 | 2.50 |
| [deepseek-flash](https://api-docs.deepseek.com/quick_start/pricing/) 非高峰 | 0.15 | 0.003 | 0.60 |
| [deepseek-v4-pro](https://api-docs.deepseek.com/quick_start/pricing/) 非高峰 | 0.66 | 0.022 | 1.98 |

内置 GPT-5.4 在单次输入超过 272,000 tokens 时按输入价格的 2 倍、输出的 1.5 倍估算。内置 DeepSeek Flash 也匹配 `deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-1214`。周一至周五 UTC 01:00–04:00、06:00–10:00 按两倍价估算，不查询节假日日历，因此中国法定假日可能高估。以上分档只作用于内置参考价。

## 选择上下文策略

`live-compact run codex --strategy conservative` 或 `live-compact start --strategy economy`。策略用于连续性调度。关闭 continuity 的旧版路径不使用任务排序。

| 策略 | 适用场景 | 处理方式 |
| --- | --- | --- |
| auto（默认） | 日常开发 | 发现未通过的构建、检查或测试时保护唯一源码读取。同一命令通过复测后释放这层额外保护，优先处理已解决的成功日志。 |
| conservative | 复杂重构、疑难问题 | 保留唯一源码读取。DSH 可按行号折叠高度重复的状态日志，非紧急改写须覆盖再次冷启动的成本预留。 |
| balanced | 日常编程 | 兼顾历史任务、重复读取和成功日志。高压时按累计净收益比较切点。和自动模式一样，在有折扣报价和可用计量时，结合近期缓存未命中与持续读取成本估算收益。 |
| economy | 大量日志、批量分析 | 常规压力优先处理重复读取、搜索和成功检查，不以旧任务为唯一优先依据。 |

所有策略均保留失败原文、修改操作、受保护的文件、用户消息、最近轮次和已有缓存成本检查。高压下优先从最早的可处理片段开始。策略不调整现有窗口、冷却、召回预算或保留轮数，后续调参需有[独立真实任务评测](TASK_AB.md)支持。

任务状态仅由当前可见历史推断。显式文件约束可由用户后续点名解除。助手回答和工具输出不能解除约束。识别依赖工具名称、文件名和命令文本，不读取工作目录。复测通过不代表所有问题都已解决。代理只在可验证的完整历史中标记压缩后再次出现的相同读取命令，无法判断是否由压缩导致。`stats --json` 的 `lastDecision` 仅记录策略和相关数量，不保存文件清单。

## English quick reference

Prices in `modelPrices` are USD per million text tokens. A reported charge takes precedence. For estimates the order is upstream, custom route, custom model, built-in reference. Use `doctor --config ./proxy.json --model provider-a/model-x` for an offline check. Choose `auto`, `conservative`, `balanced` or `economy` with `--strategy`. The profiles change evidence selection without adding new pressure thresholds.
