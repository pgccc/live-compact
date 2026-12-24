# Live Compact

[简体中文](README.md) | English · [Configuration and internals](docs/ADVANCED.en.md) · [Release history](https://github.com/pgccc/live-compact/releases)

Live Compact turns older file reads, search results and build logs into excerpts while keeping recent actions in view. When a follow-up needs an exact detail, you can retrieve the original text from a local backup.

Live Compact works with Codex, Claude Code, Antigravity, Magpie and DeepSeek Harness (DSH) through a local proxy or a native integration.

[Install the DSH plugin](#install-the-dsh-plugin) · [Set up Codex](#set-up-codex) · [Try one session](#try-one-session) · [View statistics](#view-compression-statistics)

## What’s new in [Live Compact 1.2.0](https://www.npmjs.com/package/live-compact/v/1.2.0) and [DSH plugin 0.4.0](https://www.npmjs.com/package/dsh-live-compact-pro/v/0.4.0)

- **Choose a strategy for your workload.** Start with automatic mode or select conservative, balanced or economy. [Set prices per model](docs/PRICING.md) to see cost estimates separately from reported charges.
- **Give the cache time to recover.** After a sharp drop in cache hits, conservative mode delays lossy rewrites so follow-up questions can still use the original text. Waiting can increase input costs. Batches of repeated logs can skip the wait when folding is lossless and expected to pay for itself.
- **Reserve capacity for complex tasks.** Set an output ceiling for event sequences, nested snapshots and rollback simulations. When the host reserves a verification step, the plugin can remind the model to build after edits. These [budget and recovery options](docs/ADVANCED.en.md#rollback-budgets-and-empty-responses) are off by default.

## 3,200 live regression turns

**DeepSeek-V4.1-Flash passed 3,161 of 3,200 turns (98.78%) under strict scoring.** We tested four strategies on two projects, pricing and queueing. Each combination ran twice before and twice after tuning. The model chose its own tools throughout 32 independent sessions of 100 scored turns each.

| Strategy | Pricing | Queueing | Strict passes | Pass rate |
| --- | ---: | ---: | ---: | ---: |
| Automatic | 396/400 | 395/400 | 791/800 | 98.88% |
| Conservative | 389/400 | 393/400 | 782/800 | 97.75% |
| Balanced | 399/400 | 395/400 | 794/800 | 99.25% |
| Economy | 396/400 | 398/400 | 794/800 | 99.25% |

A strict pass requires the correct value, JSON fields and ticket ID, the required read or build evidence, and no rejected tool request at delivery. Of 160 engineering tasks, **159 passed independent acceptance checks and 158 also met the delivery requirements**. Strict scores were 154/160 for dynamic bindings, 126/128 for cross-module rollbacks, 64/64 for closures and interleaved snapshots, and 115/128 for event sequences.

The [full report and request-level data](https://github.com/pgccc/live-compact/blob/main/docs/SIMULATION_100.md) include failures and a separate cache-wait comparison. Two follow-up replays stopped early after scoring. All 3,200 main turns are included.

## View compression statistics

The screenshots show **DSH plugin 0.4.0** and **CLI 1.2.0** with the same **simulated data**. Over seven days, new excerpts saved about 1.47M tokens. After allowing for 43.55K tokens of extra recall, the estimated net reduction was 1.43M tokens.

The proxy also accounts for replayed excerpts. To assess the effect on cost, see the [matched task comparison](docs/TASK_AB.md) and [how costs are measured](docs/ADVANCED.en.md#net-input-and-costs).

### DSH plugin

Open **Settings → Live Compact** on Desktop or Web. Switch between estimated tokens saved and batch counts for today, the last 7 days or the last 30 days. The table below the chart breaks down both metrics by model.

<p align="center">
  <a href="docs/images/dsh-statistics.png"><img src="docs/images/dsh-statistics.png" width="540" alt="DSH plugin 0.4.0 dashboard showing seven-day trends, net input reduction and per-model totals with simulated data"></a>
</p>

### Command line

```bash
npx --yes live-compact@latest status --period 7d
```

Omit `--period` for an overview or choose `today`, `7d` or `30d` for details. Add `--json` for unrounded values. The CLI reports available DSH and default storage statistics separately, followed by proxy service health.

<p align="center">
  <a href="docs/images/cli-status.png"><img src="docs/images/cli-status.png" width="760" alt="CLI 1.2.0 showing seven-day net input reduction, recall overhead and estimated spend with simulated data"></a>
</p>

**Compression rate** is the share of replaced tokens saved after accounting for excerpts. **Trigger rate** is the share of tracked steps with new compaction. Several cards in one step count as one batch. Actual costs depend on cache hits, model pricing and recall overhead.

## Install the DSH plugin

Open **Plugins → Add plugin**, enter `dsh-live-compact-pro`, enable it and reload when prompted. The plugin runs inside DSH without a proxy. For the web profile, you can also run `dsh plugin --profile web add dsh-live-compact-pro`.

Use `/live-compact` for session statistics or `/live-compact-answer` to check the latest eligible exact question locally. See the [DSH plugin guide](packages/dsh-live-compact-pro/README.md).

## Set up Codex

You need Node.js 22.18 or later and a working Codex installation. Persistent setup supports macOS and Linux with a systemd user service. Run this once from any directory, including a checkout of this repository.

```bash
npx --yes live-compact@latest init
```

Keep `@latest` so npx resolves the npm release tag. Inside a checkout, `@1` can match the local package before its command is available. If your private registry lacks the package, use the offline installer below.

Reopen Codex and use the CLI or desktop app as usual. The installer configures Codex for the current user, preserving the selected model, upstream, and RTK settings. It leaves Claude and AGY alone. You can remove the source checkout after installation.

The installer saves a standalone runtime, backs up the Codex configuration, sets up the local proxy and MCP server, enables startup at login, and checks service health. On first install it tries `127.0.0.1:3426` and picks an available port if necessary. Run `init` again to update the runtime. Installing the npm dependency alone leaves client settings unchanged.

**Privacy.** Requests pass through the local proxy to the configured upstream. Excerpts and backups can contain sensitive tool output, logs, and reasoning summaries. Review them before sharing.

**Offline installation.** Download the [latest standalone installer](https://github.com/pgccc/live-compact/releases/latest/download/live-compact.mjs) and run `node live-compact.mjs`. You can delete the downloaded copy afterward. Keep Node.js and the installed runtime.

| Task | Command |
|---|---|
| Preview changes | `npx --yes live-compact@latest init --dry-run` |
| Check compression and service health | `npx --yes live-compact@latest status` |
| View statistics | `npx --yes live-compact@latest stats` |
| Remove the integration, login service, and runtime | `npx --yes live-compact@latest uninstall` |

Uninstall before removing Node.js or the runtime so Codex can reconnect to its original upstream. Uninstall retains local history and statistics. If the configuration is unchanged, it restores the original snapshot. If you edited it, it reverts only the managed settings. Preview the changes first if you use a custom configuration directory or upstream.

### Try one session

```bash
npx --yes live-compact@latest run codex
```

Replace `codex` with `claude` or `agy` to launch another CLI. From a checkout, use `npm run quickstart -- codex` for a single session or `npm run setup:codex` for persistent setup.

## Compaction and recall

- **When to compact.** The engine tracks context usage and growth. It favors duplicate reads, search listings and successful logs while protecting recent actions, errors and edits. Compaction is lossy. Keep the client’s native compaction enabled.
- **Recover details.** The engine writes a local backup and verifies its SHA-256 digest before replacing text. When Codex resends full history, adaptive mode can restore lines relevant to the current question. Run `live-compact list --limit 20` to find references and `live-compact recall REF` to read one.
- **Preserve cached input.** Later requests reuse verified excerpts to keep the prefix stable. Under normal pressure, cloud Responses requests can defer compaction if estimated savings do not cover rewriting and recall.

[Scheduling and diagnostics](docs/ADVANCED.en.md#scheduling-and-diagnostics) · [Backup access and cleanup](docs/ADVANCED.en.md#archive-access-and-cleanup) · [Cost settings](docs/ADVANCED.en.md#set-cost-parameters-manually) · [Automatic recall](docs/ADVANCED.en.md#automatic-recall-in-codex)

<details>
<summary>Build, test and integrate with Claude, AGY or Magpie</summary>

## Build and test

```bash
npm install
npm run typecheck
npm run build
npm test
npm run test:installer
npm run test:package
npm run bench:proxy
npm run test:dsh  # Requires the DSH CLI
```

## Other ways to integrate

### Temporary proxy from a checkout

After building, choose one of the following commands.

```bash
node dist/cli.js run codex
node dist/cli.js run claude
node dist/cli.js run agy
```

The proxy listens on a random loopback port and exits with the client. Client configuration stays unchanged. Statistics and backups remain local. Codex and Claude try to attach MCP for this run. The AGY wrapper requires a CLI that supports a custom Gemini gateway. For Google sign-in, use the AGY plugin below.

### Global CLI and persistent setup

Install with `npm install -g live-compact@latest`. In a checkout, `npm run install:global` builds and copies the package to the global npm directory. You can also run `npm pack` on a build machine, transfer the archive, and install it with `npm install -g --ignore-scripts ./live-compact-1.2.0.tgz`.

Use the following commands as an alternative to `init`.

```bash
live-compact setup codex       # Preview the changes
live-compact enable codex      # Enable login startup through launchd or systemd --user
live-compact service status
live-compact disable codex     # Undo the integration before uninstalling the CLI
```

Specify multiple targets with `codex claude`, or use `live-compact enable agy` to install the AGY plugin. With no targets, the CLI looks for existing client configurations. If none are found, `enable` asks you to specify a client. A one-off trial only needs `run`.

### Native Magpie plugin

Run this from the repository root to use an existing Magpie gateway without an extra port.

```bash
magpie plugin add "$PWD"
# Optional example limiting compaction to Codex
magpie plugin options live-compact '{"agents":["codex"],"minTokens":20000,"keepRounds":3,"engine":"auto"}'
```

Check the environment and review usage with the CLI.

```bash
live-compact doctor
live-compact stats
```

</details>

## Tests and comparisons

[Model pricing and strategies](docs/PRICING.md) · [Task evaluation](docs/TASK_AB.md) · [Paired regression](docs/PAIRED_AB.md)

Run `npm run bench -- 1` to test excerpts offline without a model or API key. Live evaluations incur charges. Check logs for private routes, paths and tool output before sharing.

Inspired by [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact).
