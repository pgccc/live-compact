# Live Compact configuration and internals

[Quick start](../README.en.md) · [简体中文](ADVANCED.md)

## How compaction works

**Compaction is lossy.** The proxy replaces selected older tool turns with excerpt cards. The model sees only the rewritten request for that turn. Codex can retrieve relevant text automatically, and you can inspect backups through MCP or the CLI. HTTP decompression only lets the proxy read encoded request bodies.

1. **Measure pressure after replay.** The default floor is 20,000 tokens. Adaptive scheduling uses the model window. Disabling it caps the routine budget at 160,000 tokens. At 40% of this budget only low-value results above 32,000 tokens qualify. At 60% ordinary batches must save 8,000 tokens after card costs and aim for 55% of the budget. High pressure starts at 75% of actual capacity, targets 55% of capacity, and re-arms at 75%. A spike from ordinary to 85% can shorten the ten-round cooldown to two rounds. Growth predictions can also shorten cooldown as described below. High-pressure batches require the smaller of 8,000 tokens and 5% of capacity, with a floor of 1,000. The default limit is three cards per batch. If the projected load would still reach 75%, compare net savings within that limit. Stateful Responses requests pass through.
2. **Preserve evidence.** The four active bands keep 15, 10, 8 and 5 completed tool rounds respectively. A larger `keepRounds` raises this floor. Recognized failures, edits, agent reports, recalls and active files are protected. Prefer exact duplicate reads, stale listings and successful logs. Excerpts keep the first two and last six useful lines plus up to two relevant lines, declarations or test totals. For ambiguous diagnostic matches in successful output, keep the matching lines with two lines on either side or leave the round intact. Avoid repeating calls already shown in single-result headers. Very large low-value results without diagnostic matches may become references.
3. **Verify the backup.** Before replacing text, the engine writes a local copy, reads it back, and checks its SHA-256 hash. Backups contain parsed text and may omit attachments or other parts of the original request. The default quota is 256 MiB. Rotation protects active records. Query a backup with `live_compact_recall(ref_id, pattern?, start_line?, limit?)`.
4. **Reuse the prefix.** On later requests, the engine matches fingerprints of the replaced range and its predecessor, then replays matching cards byte for byte. New cuts follow the last card. A cut can still invalidate the cached suffix, so both cache pricing and misses affect cost.

Use `--context-window N` with `run` or `start` to override capacity. The main engine uses configuration, request metadata, the adaptive pricing catalog, then a 128,000 fallback. Proxy and SDK settings include `contextWindow`, `cooldownSteps`, `batchMinSavings` and `continuity`. Set `LIVE_COMPACT_CONTINUITY=false` for the old selection policy. The single-result AGY hook only applies evidence protection. Keep host compaction enabled since protected evidence can exceed the available space. See the [offline replay](CONTINUITY_REPLAY.md). Earlier cost studies used a different policy.

## Scheduling and diagnostics

By default the median size of the last three complete tool rounds after the latest question or checkpoint projects growth up to three rounds ahead. Insufficient samples preserve the static policy. Above the routine merge threshold a projection of 85% raises the target, and 95% permits an earlier batch after two rounds. Following a high-pressure or early batch, early action requires impending overflow from below capacity after at least half a cooldown and three rounds. Actual occupancy controls evidence protection. Cost gates and card limits still apply. Use `--no-predictive` with `run` or `start`, `predictive: false` in configuration or `LIVE_COMPACT_PREDICTIVE=false`.

### Compression statistics

Open **Settings → Live Compact** in DSH with plugin 0.2.6 or newer or run `live-compact status` (`node dist/cli.js status` after a source build). DSH storage under `$DSH_HOME/dsh-live-compact-pro` (default home `~/.dsh`) and the default store (`LIVE_COMPACT_DIR`) appear separately. DSH works independently of proxy health. Use `live-compact service status` for the service alone.

Counts of 10,000 or more use K, M, B or T with up to two decimal places. Hover over a shortened value on the dashboard or use `--json` for exact counts.

The overview compares today with the last 7 and 30 local calendar days, both including today. Use `live-compact status --period today` for hourly detail or `--period 7d` and `--period 30d` for daily detail. Add `--json` for `stats.trackingSince` (local time) and `stats.periods` with `batches`, `savedTokens` and chronological `points`. DSH plugin 0.2.7 adds the interactive chart. Tracking begins on the first request after upgrading. Only today's hourly counts and the last 30 days of daily counts are retained. Older undated savings remain in lifetime totals.

`live-compact status` shows lifetime savings by model. Use `--period today`, `--period 7d` or `--period 30d` to see that interval’s breakdown. DSH plugin 0.2.9 adds the same breakdown. New batches count toward the model selected at the time of compaction. Labels omit routing prefixes and matching names are grouped. In `status --json`, `stats.models` and `stats.periods[].models` contain `model`, `batches` and `savedTokens`. A null model covers legacy records and unavailable IDs.

A step creating several cards counts as one batch. Replays do not count. Compression rate divides estimated savings by original tokens across measured replacements only. Historical savings remain visible even when the original size was never recorded. Trigger rate counts steps with new cuts among tracked steps, excluding success-only AGY hooks. The `status --json` output retains service fields and adds a `compression` array of `{ source, dir, stats }` entries. Rates are fractions or `null` if unavailable. Missing files are omitted and unreadable files return `stats: null`.

`stats.activity` tracks how often requests create new checkpoints and how often they include automatically recalled evidence. The [paired long-session benchmark](PAIRED_AB.md) measures accuracy on questions with visible evidence. It runs offline by default.

Inspect `stats.lastDecision` with `live-compact stats --json` or read `x-live-compact-decision` for the reason a new batch was allowed or deferred. The CLI shows storage pressure at 80%. Active proxy ledgers protect backups for 30 days after last use. After that, quota rotation may reclaim them. `live-compact cleanup --days 30` previews expired ledgers and old unprotected backups. Adding `--apply` rechecks and deletes them permanently. Keep this command away from DSH-managed storage. `live-compact list` and `live-compact recall REF` provide local access across sessions. See the [task evaluation protocol](TASK_AB.md).

## Archive access and cleanup

MCP reports binding status only by default. A trusted host can start a separate process per session with `LIVE_COMPACT_SESSION_KEY` set to the exact engine key, such as `responses:abc`. The SDK accepts `{sessionKey}` as the third argument to `handleMcpRequest`. Never share a fixed binding across sessions. Hosts without a session key can explicitly opt into `LIVE_COMPACT_MCP_CARD_ACCESS=true` in the MCP process. This disables listing and accepts only new 128-bit `cut_` and `agy_` references. Anyone with a reference can read that archive even across sessions. A session binding takes priority. Automatic Responses recall remains independent of MCP.

## Adaptive mode for Codex

The standalone proxy enables adaptive decisions and local automatic recall by default for cloud Responses requests. It uses the model already selected in Codex. You can try it without the optional MCP integration.

```bash
live-compact run codex --no-mcp
```

- **Check prices.** Run `live-compact doctor` to count priced models on the local Magpie gateway. Use `live-compact doctor --model "MODEL_ID"` with the exact catalog ID to check price ratios without sending an inference request.
- **Look up the selected model.** The proxy reads `pricing.prompt`, `input_cache_read`, and `completion` from the upstream's same-origin `/v1/models` catalog. It sends no client headers, credentials, or prompts, rejects redirects, and times out after 1.2 seconds. It caches a nonempty catalog for 15 minutes and retries failed or empty lookups after 60 seconds. At routine pressure it skips new cuts without a valid price and replays verified cards. With a confirmed window, high or predicted pressure can override automatic price and warm-up checks. For authenticated or unpriced catalogs, set a manual ratio.
- **Estimate reuse.** For each session and model, the proxy divides cached tokens by the smaller of the previous and current input counts, caps the result at 1, and gives each new sample 25% weight. It skips the first response, responses without cache counts, and those immediately after a cut. It tracks recent output size as well. The process keeps up to 256 entries and starts over after 30 minutes of inactivity.
- **Decide when to cut.** The first two completed requests establish a baseline. When cached input costs less than 10% of ordinary input and reuse exceeds 75%, the proxy waits through seven requests. The payback window grows to at most 24 requests. The proxy proceeds only if expected savings cover cache misses, rewriting, recall, and extra output including reasoning.
- **Inspect decisions.** The `x-live-compact-adaptive` response header reports `unpriced`, `warming`, or `active`. Active means the proxy can evaluate cuts.
- **Override defaults.** Set `--cache-read-ratio` for manual pricing. Use `--no-adaptive`, `LIVE_COMPACT_ADAPTIVE=false`, or the proxy's `adaptive` setting to disable adaptive decisions. Local inference, other protocols, direct SDK calls, and the native Magpie plugin do not fetch prices automatically.

In the [360-request Vue and D3 comparison](ADAPTIVE_AB.md#english), both groups reproduced 23 of 24 lines exactly in long sessions. Adaptive mode cost 36.16% less at gateway list prices. Repricing the control group's three largest misses as cache hits reduced the estimated savings to 16.54%. Neither group compacted the short sessions, and both scored 12/12. Results depend on the workload.

In automatic mode, the proxy treats aliases such as `namespace/model` as cloud models. Set `LIVE_COMPACT_ENGINE=local` if your local model uses this naming scheme. Price lookup and forwarding use the full ID. The model field in `doctor`, cut logs, and backup metadata shows only the last segment.

## Set cost parameters manually

This example assumes cached input costs 2% of ordinary input. The flags only control local compaction. Adjust the numbers for your selected model.

```bash
node dist/cli.js run codex --cache-read-ratio 0.02 --cache-payback-requests 6
```

The same options work with `start`.

| CLI flag | Environment variable | Proxy or Magpie option |
|---|---|---|
| `--cache-read-ratio` | `LIVE_COMPACT_CACHE_READ_RATIO` | `cacheReadRatio` |
| `--cache-payback-requests` | `LIVE_COMPACT_CACHE_PAYBACK_REQUESTS` | `cachePaybackRequests` |

The ratio ranges from 0 to 1. The default payback window is six requests, including the current one. With adaptive mode off and no ratio set, the engine still uses window pressure.

Let **S** be the estimated tokens saved by replacing the original text with a card, **W** the reusable tokens from the cut through the end of the previous request, **r** the price ratio, and **N** the payback window. The first cut must satisfy this condition.

```text
S × (1 + (N − 1) × r) > W × (1 − r)
```

Later cuts in the same request fall within the invalidated suffix, so the engine charges that cost once. It can still replay existing cards. After a restart or when it cannot verify the prefix, it assumes the whole suffix may be cached.

The formula covers input costs. Automatic recall adds the reserves described below. Cache writes are not priced separately. The `x-live-compact-cache-decision` header reports `allow` or `defer` when a decision is made.

For short sessions with inexpensive cache reads, leaving compaction off can cost less. In a [three-way Codex comparison](CODEX_AB.md#english), cost-aware compaction cost 11.3% less than length-based compaction and 14.4% more than leaving compaction off. With cost-aware compaction, the model retrieved and reproduced 11 of 12 previously unmentioned source lines.

## Automatic recall in Codex

When Codex resends the full history, the proxy searches verified tool output that compaction would replace. It inserts matching lines as a separate evidence block immediately before the relevant question, then replays that placement on subsequent requests. It searches only this session's tool text and leaves other sessions, hidden reasoning, and the working tree alone.

This manual example uses the settings from the [long-session experiment](LONG_AB.md#english). Adjust the price ratios for your model.

```bash
node dist/cli.js run codex --auto-recall --no-mcp \
  --cache-read-ratio 0.02 --cache-payback-requests 18 \
  --output-price-ratio 4 --recall-output-tokens 256
```

Automatic recall requires full-history Responses requests. Adaptive mode enables it by default. With manual pricing, opt in with `--auto-recall`. Configure MCP access and omit `--no-mcp` to enable manual recall. Model-initiated tool calls can add requests.

- **Ask about identifiers.** Matching is case-sensitive. Use a name such as `parseTokens` or `MAX_RETRIES`. Put short words in backticks, as in “How was `queue` initialized?” File paths, error codes and four-character Chinese diagnostic phrases also work. Recall ranks diagnostic lines, definitions and recent paths, returning up to two locations per term. Verbatim questions favor the requested declaration or assignment. Tool and line numbers appear separately from the quoted source. When a single identifier has one best matching declaration or assignment, the excerpt labels the identifier and the kind of match. For other questions, adaptive mode preserves nearby lines and indentation where possible. A question with no matches gets no extra text.
- **Structured function answers.** Recall separates explicit output field lists from source identifiers. For JSON or top-level field requests, function excerpts can remind the model to preserve field names, nesting and types. When a plain function name is requested, the excerpt can identify the original binding. Requests for qualified names take precedence. This hint does not validate or rewrite responses.
- **Know the limits.** Each question can add up to 512 estimated tokens. Each cut allows up to a quarter of its net savings for recall, capped at 1,024 tokens. A request can include up to 4,096 recalled tokens including replays. The search scans the first million characters of tool text and skips lines longer than 320 characters. Large files, ambiguous names, and purely semantic questions can miss relevant details.
- **Account for cost.** The engine reserves room for recalled input, later cache reads, and extra output including reasoning. Manual mode defaults to 256 extra output tokens at four times the ordinary input price. Adaptive mode uses recent output to reserve 128–1,024 tokens at catalog prices. If the MCP recall tool is available, it also budgets for one cached prefix read. These estimates do not limit generation. Use upstream usage for actual costs and count recalled input and reasoning only once.

| Environment variable | Proxy setting |
|---|---|
| `LIVE_COMPACT_AUTO_RECALL` | `autoRecall` |
| `LIVE_COMPACT_OUTPUT_PRICE_RATIO` | `outputPriceRatio` |
| `LIVE_COMPACT_RECALL_OUTPUT_TOKENS` | `recallOutputTokens` |

The `x-live-compact-auto-recall-tokens` response header estimates recalled tokens in the current request, including replays. See the [per-request data](codex-long.csv).

## Project layout

| Path | Purpose |
|---|---|
| `src/core/types.ts`, `config.ts` | Shared message, ledger, and statistics types. Explicit settings override environment variables, which override defaults. |
| `src/core/tokens.ts`, `plan.ts` | Token estimates, fingerprints, engine selection, cut planning, failure diagnostics, and deterministic excerpts |
| `src/core/cost.ts`, `auto-recall.ts` | Cost estimates, adaptive decisions, and identifier lookup |
| `src/core/shadow.ts`, `engine.ts` | Private atomic backups, SHA-256 verification, rotation, replay, and usage tracking |
| `src/protocols/` | Messages, Responses, Chat Completions, and Gemini adapters |
| `src/adapters/` | Magpie request and response hooks and the AGY `PostToolUse` hook |
| `src/proxy/` | HTTP and SSE reverse proxy, request decompression, usage tracking, and price lookup |
| `src/mcp/server.ts` | Stdio server for `live_compact_recall`, `live_compact_status`, and `live_compact_list` |
| `src/ops/`, `src/cli.ts` | Client setup, services, installation, and the CLI |
| `agy-plugin/` | Antigravity plugin manifests |
