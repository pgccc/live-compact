# Live Compact

[简体中文](README.md) | English · [Release notes](https://github.com/pgccc/live-compact/releases/latest) · [Configuration and internals](docs/ADVANCED.en.md)

File reads, search results and build logs fill up the context window in long conversations. Live Compact replaces selected older tool results with excerpts, keeps recent steps visible and saves the original text locally for recall.

Use a local proxy or a native integration with Codex, Claude Code, Antigravity, Magpie or DeepSeek Harness (DSH). Inspired by [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact).

[Install DSH](#install-the-dsh-plugin) · [Set up Codex](#set-up-codex) · [Try one session](#try-one-session)

Automatic mode is the default. Choose a strategy and [set prices per model](docs/PRICING.md).

## View compression statistics

Use `live-compact status --period 7d` to see estimated net input changes after recall. Proxy replay savings count separately from new cards. Reported charges and catalog estimates have separate subtotals. See [net input and costs](docs/ADVANCED.en.md#net-input-and-costs).

Both screenshots use the same **simulated data** to show the DSH 0.3.0 plugin and the 1.1.4 CLI.

### DSH plugin

Open **Settings → Live Compact** on Desktop or Web. Switch between estimated tokens saved and batch counts for today, the last 7 days or the last 30 days. The table below the chart breaks down both metrics by model.

<p align="center">
  <a href="docs/images/dsh-statistics.png"><img src="docs/images/dsh-statistics.png" width="480" alt="DSH dashboard showing a seven-day savings chart and a per-model breakdown with simulated data"></a>
</p>

### Command line

```bash
npx --yes live-compact@latest status --period 7d
```

Omit `--period` for an overview or choose `today`, `7d` or `30d` for details. Add `--json` for unrounded values. The CLI reports available DSH and default storage statistics separately, followed by proxy service health.

<p align="center">
  <a href="docs/images/cli-status.png"><img src="docs/images/cli-status.png" width="760" alt="CLI compression and trigger rates, daily savings and seven-day totals by model with simulated data"></a>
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
