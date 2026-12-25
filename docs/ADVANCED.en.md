# Live Compact configuration and internals

[Quick start](../README.en.md) · [简体中文](ADVANCED.md)

## How compaction works

**Compaction is lossy.** The proxy replaces selected older tool turns with excerpt cards. The model sees only the rewritten request for that turn. Codex can retrieve relevant text automatically, and you can inspect backups through MCP or the CLI. HTTP decompression only lets the proxy read encoded request bodies.

1. **Measure pressure after replay.** The default floor is 20,000 tokens. Adaptive scheduling uses the model window. Disabling it caps the routine budget at 160,000 tokens. At 40% of this budget only low-value results above 32,000 tokens qualify. At 60% ordinary batches must save 8,000 tokens after card costs and aim for 55% of the budget. High pressure starts at 75% of actual capacity, targets 55% of capacity, and re-arms at 75%. A spike from ordinary to 85% can shorten the ten-round cooldown to two rounds. Growth predictions can also shorten cooldown as described below. High-pressure batches require the smaller of 8,000 tokens and 5% of capacity, with a floor of 1,000. The default limit is three cards per batch. If the projected load would still reach 75%, compare net savings within that limit. Stateful Responses requests pass through.
2. **Preserve evidence.** The four active bands keep 15, 10, 8 and 5 completed tool rounds respectively. A larger `keepRounds` raises this floor. Recognized failures, edits, agent reports, recalls and active files are protected. Prefer exact duplicate reads, stale listings and successful logs. Excerpts keep the first two and last six useful lines plus up to two relevant lines, declarations or test totals. For ambiguous diagnostic matches in successful output, keep the matching lines with two lines on either side or leave the round intact. Avoid repeating calls already shown in single-result headers. Very large low-value results without diagnostic matches may become references.
3. **Verify the backup.** Before replacing text, the engine writes a local copy, reads it back, and checks its SHA-256 hash. Backups contain parsed text and may omit attachments or other parts of the original request. The default quota is 256 MiB. Rotation protects active records. Query a backup with `live_compact_recall(ref_id, pattern?, start_line?, limit?)`.
4. **Reuse the prefix.** On later requests, the engine matches fingerprints of the replaced range and its predecessor, then replays matching cards byte for byte. New cuts follow the last card. A cut can still invalidate the cached suffix, so both cache pricing and misses affect cost.

Use `--context-window N` with `run` or `start` to override capacity. The main engine uses configuration, request metadata, the adaptive pricing catalog, then a 128,000 fallback. Proxy and SDK settings include `contextWindow`, `cooldownSteps`, `batchMinSavings` and `continuity`. Set `LIVE_COMPACT_CONTINUITY=false` for the old selection policy. The single-result AGY hook only applies evidence protection. Keep host compaction enabled since protected evidence can exceed the available space. See the offline replay. Earlier cost studies used a different policy.

## Thinking-preserving slimming and turn-boundary scheduling

`preserveThinking` (`LIVE_COMPACT_PRESERVE_THINKING`) and `compactAtTurnBoundary` (`LIVE_COMPACT_TURN_BOUNDARY`) are enabled by default across DSH and all four proxy protocols (Responses, Messages, Chat, Gemini):

1. **Tier 1 in-place tool slimming first.** Routine and high-pressure scheduling prefers slimming individual `tool_result` items in place (marked `[live-compact:slim]`) while keeping every assistant message and `tool_call` intact, without inserting synthetic turns. Multi-turn span cards (Tier 2) are used only when in-place slimming cannot meet the minimum savings. Slimmed items act as monotonic checkpoint boundaries for prefix-cache stability.
2. **Multi-language skeletonizer with verbatim core declarations.** `src/core/skeleton.ts` unwraps DSH `<path>/<content>` envelopes and sequential line prefixes, generating structural skeletons for source code, search listings, JSON/YAML/TOML, Markdown, and logs. Compact core declarations are inlined verbatim with original line numbers to minimize redundant re-reads and recalls.
3. **Anchor and symbol-definition protection.** Outside emergency pressure, compact contract files (`types.*`, `*.d.ts`, `schema.*`, `package.json`, `tsconfig.json`, `AGENTS.md`, `README.md`), repeatedly cited files, and files defining symbols named in the active user prompt are protected automatically.
4. **Turn-boundary deferral and incremental savings floor.** Outside emergency or predicted overflow, when a turn is mid-tool-chain (`turnBoundary === false`), scheduling returns `mid-turn-wait` to avoid breaking model reasoning rhythm. Repeat incremental slimming after an existing checkpoint requires net savings of at least `batchMinSavings`.
5. **Denoised defaults.** Numeric template encoding (`structuredEncoding` / `LIVE_COMPACT_STRUCTURED_ENCODING`) and DSH standalone reminders (`workReminders`, `taskGuidance`) default to `false`. DSH headroom accounting deducts transient `reasoningTokens` so long thinking chains do not inflate growth estimates.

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

### Net input and costs

`live-compact status --period 7d` shows estimates for a selected local period. The original trends count new replacements. Net input avoided adds proxy replay savings and subtracts separately inserted recall. DSH cannot observe later replay savings, and evidence embedded in cards is already charged. Negative savings mean more input. Attempts may include retries or rejected requests.

In `status --json`, see `compression[].stats.impact`. New counters retain 30 days starting at upgrade. Usage covers received records. The proxy shows reported `usage.cost_usd` separately from estimates for other Responses requests with compatible model, catalog prices and complete usage. Each subtotal shows coverage. Unknown amounts are null. Only a comparable off run can establish a cost difference. See [task comparisons](TASK_AB.md).

For short follow-ups like “What does this function return?”, Responses and DSH can carry forward a unique symbol and file from the immediately preceding user question. Specify the file and symbol again if several sources match.

### Cache payback and exact evidence

A short follow-up with a reusable prefix can defer a rewrite even under high pressure. Predicted overflow and immediate capacity needs still take precedence. In `stats.lastDecision`, `paybackSteps` counts requests through the first positive cumulative saving. A null value means no finite payback. `remainingSteps` is a planning horizon limited by headroom, recent growth and explicit final delivery language. Both include the current request.

For an explicit file and binding, the plugin can surface the literal declaration with type information. It can repeat a narrow two-field JSON agreement from prior user messages. Delivery does not guarantee a correct answer. No extra model call is required.

On a resumed DSH turn, only a matching completed reply and an unchanged surface tail qualify for blending the host estimate with previous usage. The hard capacity limit still wins. At high pressure the balanced strategy evaluates up to six additional eligible starts, and the other profiles up to three. Estimates scale the prefix and removed tokens together against the previous measured input and reserve space for recall. Balanced mode ranks eligible plans by cumulative benefit. Ties favor shorter inputs, then longer retained prefixes. Automatic, balanced and conservative scheduling estimate lost prefix reuse from adjacent requests on the same route. They exclude cold starts, the first request after a rewrite and missing meters. Each sample compares hits with the smaller of the two input totals to avoid counting new input as a miss. A resumed session reconstructs this estimate from up to 96 recent events without booking usage again.

The estimate uses up to 12 effective observations, with three extra warm observations to dampen isolated misses. With three consecutive valid growth observations, the first rewrite uses the catalog ratio r and later savings use r + (1 − r) × p / 4, where p estimates missed reuse. A voluntary cut must also pay back at the original rate. When there are fewer samples, the existing fallback for mandatory cuts uses r + (1 − r) × p. The forecast never changes reported charges.

The growth estimate takes the largest of the recent 75th percentile, latest input increase and current step estimate. Keep up to eight increments. The default horizon starts at six requests and can grow to twice the effective sample count, capped at 24. Available space and final delivery can shorten it. Missing meters, changes of route and rewrites restart the growth sample.

For automatic, balanced and conservative DSH scheduling, a hot prefix requires at least 90% cache hits on the previous request, at most 5% estimated reuse loss and a cache read price no higher than 10% of the ordinary input price. If projected headroom exceeds 512 tokens, 2% of the window and three steps of estimated growth, a hot prefix can survive the usual 5% trigger. An active tool sequence may also defer a first-request loss. A full window or forecast overflow still takes priority. The decision includes `hotPrefix`, `hotDeferred`, `forecastReserve`, `forecastGrowth` and `futureRatio`.

Balanced scheduling also checks `fullMissPayback` on a hot prefix. This estimate assumes an unchanged request would reuse the entire previous input, a rewrite would lose that discount once, and later reads would hit. A voluntary cut must also pay back under that scenario. This is an input-only estimate, not a bound on output or future cold starts.

Under mandatory pressure the comparison includes the common minimum relief when estimating how many requests can follow. If no cut pays back, balanced mode favors a smaller immediate miss when the risk estimate is unavailable or only one request remains with zero estimated risk.

A preventive JSON reminder can be followed by bounded recovery after invalid direct answers. At 75% occupancy a strict two-field contract with a fixed identifier can be renewed after 12 user turns. Standalone reminders are limited to four per visible history and at most 128 estimated tokens each. Periodic reminders reserve the last slot for error recovery. Changed user instructions take priority.

### Recovery and sustained payback

After a single complete miss, two reliable observations before and two after the miss can re-establish hot reuse. Other recent samples must retain at least 95% of comparable input. A new gap, invalid measurement or route change stops the recovery. The discount and latest hit-rate checks still apply. The missed request remains in usage and risk accounting.

The sustained estimate prices a complete first rewrite and a reserve for one further cold request. For N requests and a smoothed complete-miss rate q, the reserve uses `1 - (1 - q)^(N - 1)` times the projected discount loss, limited to one context window. The latest decision records `recoveredPrefix`, `coldRate`, `coldReserve`, `sustainedSteps` and `cautiousDeferred`. This estimate excludes additional tool steps and output variation.

Conservative DSH scheduling checks that reserve before a voluntary rewrite. It can consider up to 48 requests only for complete, repetitive status logs with 12 reuse observations and no recent cold sample. When resuming, it examines at most 25 replies in 384 events and stops after 96 events without a reply. Full or projected overflow takes priority. Before any checkpoint, conservative mode suppresses standalone format and work reminders. The log representation retains the exact text of each run, its line range and all transitions. DSH preserves unique visible explanations next to tool calls. Older duplicates are eligible only if an exact copy remains in the protected tail. Hidden reasoning is never exported.

### Later cuts and new results

After a DSH checkpoint, each proposed rewrite of existing history must cover its own estimated sustained cost when that estimate is available and there is room to wait. A full window or projected overflow still takes priority. The latest decision records `repeatDeferred` when a rewrite waits.

When scheduling is active, a newly returned repetitive log can be folded before its first transmission. DSH changes only the body of that last tool result, retaining its identity, call ID, prior messages and original order. This leaves the existing prefix intact and does not restart the history rewrite cooldown. The original is backed up for manual recall. `freshLog` marks these decisions. A one-request estimate describes local input savings, not a guarantee of a cache hit or lower overall cost.

Eligible reads are complete, successful, single-file reads with validated numbering and at least 64 rows. Exact run folding allows at most 20 runs and one run per ten lines. Otherwise the plugin may encode recurring numeric fields in irregular structured logs, JS or TS data declarations and TypeScript compiler diagnostic files. Up to 16 patterns may be used, each occurring at least eight times, with a minimum of 32 encoded lines. Numeric strings keep their original padding. The encoder reconstructs every line for comparison before returning a candidate. Unmatched lines and rare query terms with their neighbors remain literal. The replacement must at least halve the size and meet the minimum savings requirement. Ambiguous pairs, raw-output requests, protected or edited files, attachments, active failed builds and manual cache pricing are excluded. The latest decision records the encoding and the number of template rows when available.

### Handwritten source and mixed diagnostics

For a complete newly read file of 96–4,000 lines, the layout path must save at least 512 estimated tokens and 8% of the original size. Code mode removes wrapper numbering but preserves source lines, whitespace and comments. Mixed diagnostic mode substitutes repeated file paths only, preserving error text and positions. Both compare restored lines against the original. Live failed commands are excluded.

Focus mode is a lossy exception for explicitly read-only questions that name a Python file and one top-level function. It can include up to eight functions over four local call levels. Dynamic dispatch, imports and global state may not be represented. Conservative mode never uses this excerpt. Request verbatim content or use the session reference to recover the original.

Recognized global reads, imported dependencies, rebinding and indirect dispatch disable the function excerpt. This limited static check cannot resolve arbitrary Python runtime behavior.

Above the scheduling window, conservative mode first considers regular history compaction. When no history cut qualifies, it may still remove reversible framing from an unsent source or diagnostic read. This reduces new input without guaranteeing that the entire context fits or that every session costs less.

### Rollback budgets and empty responses

These four DSH options are off by default.

- `rollbackOutputLimit` accepts integers from 256 to 16,384. For explicitly read-only rollback, snapshot and repeated-call simulations it supplies a per-step allowance only when the request has no explicit maximum. Later steps restore the original behavior. Charges depend on actual usage.
- `resumeEmptyWork` allows one continuation per turn when a requested edit and build has paired, successful writes and the model returns a genuinely empty, explicitly zero-metered reply. Cancellation, uncertain operations, missing results or new input prevent recovery. The reminder describes confirmed writes and verification status. The model decides how to proceed. No tool is replayed by the plugin. A continuation can incur additional fees.

- `simulationOutputLimit` takes an integer from 256 to 16,384. Event sequences, rollbacks and repeated calls can use the full allowance. Simpler nested binding questions use up to 1,800 tokens. This allowance can follow a paired, successful read in the same turn. Explicit request settings take priority, followed by `rollbackOutputLimit` where applicable.
- `verificationAfterTools` accepts a regular tool count from 1 to 60. Enable it only when the host has separately reserved one verification action. After paired writes for an explicit edit-and-build task, the plugin can signal a pending check at the boundary. The host enforces permissions and verifies the result. The plugin cannot raise a hard quota or execute a build. Disabling `workReminders` also disables this hint.

All strategies can give short language rules for Python bindings and snapshot restoration when recent paired reads show imports and captured references. There are up to three binding and five snapshot notices, with at least five user messages between snapshot notices. They contain no computed values or historical code.

### Host-managed completion reserve

A host that owns the tools can import `completionReserve` from `live-compact`. Use it only with explicit edit and verification authorization, a separately funded reserve and no pending actions. Supply the original manifest (`approved`, up to 64 flat filenames), a verified `written` set, 0–2 preallocated write `slots`, the count `used` and `attemptedBuild`. With zero write slots, only a complete manifest can qualify for a build. An undefined plan grants no action.

Check the model's selection with `plan.admits("write", file)` or `plan.admits("build")`. The host must serialize actions, debit its own credits, verify permissions and results, rebuild the plan after each action and close the reserve after one build attempt. The check remains available when a notice does not fit. Without a reserve, the hard limit still applies.

### Event sequences and delivery

Automatic, balanced and economy modes can remind the model to separate nested calls from state changes between events. When no snapshot notice applies, automatic and balanced modes can restate the agreed JSON fields and fixed identifier for rollback questions. Both require a checkpoint and a strict two-field JSON contract. Each type allows four reminders in visible history, up to eight combined and 128 tokens each. The cue supplies no computed values.

After compaction, format recovery can run below the normal compression threshold on the same route with at least 40% window usage. At task transitions the plugin may renew a strict two-field contract up to five times. Only user messages supply field names and fixed identifiers. Explicit user overrides take precedence. The plugin leaves tool choice, output limits and delivered answers unchanged.

### Conservative cache recovery

With adaptive metering and prices, a hit covering at most 10% of the smaller adjacent input starts a short observation period for voluntary history rewrites. Conservative mode waits for two stable hits after an isolated loss or three after repeated losses in the latest twelve comparisons. Stable reuse covers at least 95% of the smaller input. The extra hold expires after four or five subsequent observations, respectively. Exact repeated logs that pass the payback checks can bypass this extra hold. Actual or projected overflow takes precedence. A cache eviction can still increase the cost of an individual session.

### Follow-ups after a successful build

Balanced DSH sessions with a visible checkpoint and automatic recall can include short declarations in the first three follow-ups to an edit. They require matched writes followed by a successful build. An explicit version must match the user’s edit request. A current-version query must name a function. Ambiguous or stale evidence is skipped. This feature covers up to three simple JS or TS functions with a single return expression. Later notices favor the target function and do not rely on the model’s previous answer. It never executes code or computes an answer. Each notice is limited to 512 estimated tokens, the 85% occupancy limit and a maximum of nine visible notices.

### Unchanged callers after a dependency change

Automatic mode follows bounded local JS and TS imports across two verified builds. It checks the version, literal arguments and source path and declines ambiguous or cyclic call paths. Only the earlier and later verified declarations can provide evidence. Single-version follow-ups are limited to the next three user messages. One explicit comparison of both versions can receive a separate nested-call notice within 18 messages. At most three notices are visible, with 192 estimated tokens for a direct call or 448 for nested calls and comparisons. No code is executed and no results are precomputed. Disable `autoRecall` to opt out.

### File and revision scope

DSH verifies numbered read envelopes and matches the explicit source file before selecting a same-name function. Earliest and latest refer to the sequence of verified tool observations. Conflicting sources and ungrounded revision numbers do not establish a unique implementation. When both the declaration and a single integer argument are explicit, the evidence can identify the intended call. The model evaluates it.

### Diagnosing skipped cuts and missing counts

`live-compact status --period 7d` separates steps without new cuts (including replays) from inspection failures. Choose `today`, `7d` or `30d`. Reasons default to seven local calendar days. In `status --json`, see `compression[].stats.diagnostics.skipped` and `failures`. In `stats --json`, `stats.diagnostics` retains daily reason codes and counts for 30 days from upgrade.

Low pressure, cooldown, evidence protection, turn-boundary waits (`mid-turn-wait`) and cache cost can defer a cut. For backup or ledger failures, check permissions, disk space and the cleanup preview. The proxy attempts to forward the original bytes and encoding after inspection fails. The `x-live-compact-status` header then reads `inspection-failed:<stage>` with decode, parse, prices, engine or serialize. Ordinary passthrough retains its original status.

Upgrade all writers sharing a directory. A separate `.stats-lock` protects updates. Each instance queues up to 4,096 events in memory and retries contention asynchronously up to 60 times. Forced exit can lose pending counts. Failed writes warn without interrupting forwarding. The proxy health endpoint and `status --json` expose `statsWriter.pending` and `statsWriter.dropped` since startup. Request and usage updates are separate events.

The proxy decompresses asynchronously with a 64 MiB limit on both encoded and decoded requests. Responses stream through immediately. Usage capture skips JSON responses above 4 MiB and SSE lines above 4,194,304 UTF-16 code units, which may leave totals incomplete. Backup reservations reuse a local capacity snapshot for up to five seconds. Managed writes invalidate it. Eviction and cleanup always rescan.

## Archive access and cleanup

MCP reports binding status only by default. A trusted host can start a separate process per session with `LIVE_COMPACT_SESSION_KEY` set to the exact engine key, such as `responses:abc`. The SDK accepts `{sessionKey}` as the third argument to `handleMcpRequest`. Never share a fixed binding across sessions. Hosts without a session key can explicitly opt into `LIVE_COMPACT_MCP_CARD_ACCESS=true` in the MCP process. This disables listing and accepts only new 128-bit `cut_` and `agy_` references. Anyone with a reference can read that archive even across sessions. A session binding takes priority. Automatic Responses recall remains independent of MCP.

## Adaptive mode for Codex

The standalone proxy enables adaptive decisions and local automatic recall by default for cloud Responses requests. It uses the model already selected in Codex. You can try it without the optional MCP integration.

```bash
live-compact run codex --no-mcp
```

- [Model pricing and strategies](PRICING.md). `doctor --model MODEL_ID` checks offline prices without contacting a gateway.
- Prefer the current HTTPS upstream catalog, then custom per-model rates and public references. Local and private hosts are excluded from automatic catalog lookup.
- **Estimate reuse.** For each session and model, the proxy divides cached tokens by the smaller of the previous and current input counts, caps the result at 1, and gives each new sample 25% weight. It skips the first response, responses without cache counts, and those immediately after a cut. It tracks recent output size as well. The process keeps up to 256 entries and starts over after 30 minutes of inactivity.
- **Decide when to cut.** The first two completed requests establish a baseline. When cached input costs less than 10% of ordinary input and reuse exceeds 75%, the proxy waits through seven requests. The payback window grows to at most 24 requests. The proxy proceeds only if expected savings cover cache misses, rewriting, recall, and extra output including reasoning.
- **Inspect decisions.** The `x-live-compact-adaptive` response header reports `unpriced`, `warming`, or `active`. Active means the proxy can evaluate cuts.
- **Override defaults.** Set `--cache-read-ratio` for manual pricing. Use `--no-adaptive`, `LIVE_COMPACT_ADAPTIVE=false`, or the proxy's `adaptive` setting to disable adaptive decisions. Local inference, direct SDK calls, and the native Magpie plugin do not fetch prices automatically.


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


## Automatic recall in Codex

When Codex resends the full history, the proxy searches verified tool output that compaction would replace. It inserts matching lines as a separate evidence block immediately before the relevant question, then replays that placement on subsequent requests. It searches only this session's tool text and leaves other sessions, hidden reasoning, and the working tree alone.

This example sets manual pricing ratios.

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


## Project layout

| Path | Purpose |
|---|---|
| `src/core/types.ts`, `config.ts` | Shared message, ledger, and statistics types. Explicit settings override environment variables, which override defaults. |
| `src/core/tokens.ts`, `plan.ts`, `skeleton.ts`, `cards.ts` | Token estimates, fingerprints, engine selection, cut planning, multi-language skeletonization, failure diagnostics, and deterministic excerpts |
| `src/core/cost.ts`, `auto-recall.ts` | Cost estimates, adaptive decisions, and identifier lookup |
| `src/core/shadow.ts`, `archive-quota.ts`, `ledger.ts`, `engine.ts` | Private atomic backups, SHA-256 verification, rotation, replay, and usage tracking |
| `src/core/stats-store.ts`, `diagnostics.ts`, `private-files.ts` | Serialized statistics updates, daily reason counts, private files and locking |
| `src/protocols/` | Messages, Responses, Chat Completions, and Gemini adapters |
| `src/adapters/` | Magpie request and response hooks and the AGY `PostToolUse` hook |
| `src/proxy/` | HTTP and SSE reverse proxy, request decompression, usage tracking, and price lookup |
| `src/mcp/server.ts` | Stdio server for `live_compact_recall`, `live_compact_status`, and `live_compact_list` |
| `src/ops/`, `src/cli.ts` | Client setup, services, installation, and the CLI |
| `agy-plugin/` | Antigravity plugin manifests |
