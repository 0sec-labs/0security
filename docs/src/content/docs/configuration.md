---
title: Configuration
description: Settings, environment variables, telemetry, updates and the security model.
---

For provider credentials and routing, see [Models](/models/).

## Quick start

```bash
0security config get                              # effective settings and their source
0security config get --export ./settings.json     # write them as JSON
0security config set --from-file ./settings.json  # merge into the global layer
0security config doctor upgrade                   # install the latest release
```

Flags override environment variables, then project settings, global settings and defaults. Unknown keys are ignored. Invalid values reset to defaults.

```bash
0security config set <key> <value> [--project] [--yes]
0security config set --reset [keys...] --yes
```

Set privacy, updates, execution, approvals, model preferences and workflow defaults globally. Projects can't override them.

Importing changes to execution, source updates or subagent messaging requires `--yes`.

- Set `findingsContext` to a [ranking file](/finding-triage/#rank-findings-by-what-matters-to-you). Override with `--context`.
- Pin `executedPocImage` by digest for offline [proofs of concept](/finding-evidence/#executed-proof-of-concept). Leave empty to disable. `scan --poc-image` and `ZERO_POC_IMAGE` take precedence.

## Execution profile

`executionProfile` defaults to `local`. Choose `smolvm` for a Kali VM on Apple Silicon macOS. The [Linux microVM profile](/linux-microvm/) refuses sessions and scans.

```bash
0security config doctor workbench setup --image /absolute/path/0-workbench-linux-arm64.tar --provider chatgpt-codex
0security config doctor workbench status --json   # read-only, downloads nothing
```

Approve an archive by digest (≤8 GiB). The VM mounts this directory at `/workspace`. It gets approved providers without host keys. Failed checks block startup.

Use [`workbench configure`](/commands/#doctor-workbench-configure) or `workbench disable`. Private gateways need `configure --allow-local-upstream` and receive the model key.

## State directory

Global state lives in `~/.0`. Projects use `<project>/.0/tui-settings.json`.

| Path | Purpose |
| --- | --- |
| `tui-settings.json` | Global settings. |
| `credentials.json` | Stored API keys, mode `0600`. |
| `console-sessions/` | One transcript JSON per thread. |
| `engines.json`, `workbench.json` | [Environments](/environments/) and workbench settings. |
| `metrics.ndjson` | [Findings metrics](/commands/#findings-metrics). |
| `diagnostics/pending/` | Crash reports awaiting review (`ask` mode), at most 10. |
| `analytics-id`, `analytics-sent.log` | Install ID and usage payloads. |

Use a separate `HOME` or `--db-path` per process. `--db-path` overrides `ZERO_DB_PATH`.

Stop 0 before copying `0.db`. After a crash, remove only `0.db.lock` while stopped. Keep `0.db-journal` intact.

Protect transcripts. They can contain raw requests, responses and credentials.

## Set a budget and model per workflow

Add `workflows` to `~/.0/tui-settings.json`:

```json
{
  "workflows": {
    "scan": { "budget": 2 },
    "fix": { "budget": 0.5, "model": "gpt-6-luna" },
    "verify": { "budget": 1 }
  }
}
```

Flags override these USD budgets and models. `findings burndown` reads `fix` for `--per-fix` and `--model`.

### Ask before running commands

Choose **Settings → Helpers** or pass `--approvals ask|auto` to `0security -p`. Use `ask` for each action, including worker actions. Use `auto` (default) for unattended runs.

### Development source updates

Use `allowDevSourceUpdates` only in trusted checkouts. `./scripts/0dev.sh web` reloads code between turns with your credentials.

## Environment variables

| Variable | Effect |
| --- | --- |
| `ZERO_LOG_FORMAT=json` | Local NDJSON logs on stderr. |
| `ZERO_DB_PATH` | Database file. |
| `ZERO_DB_JOURNAL_MODE=wal` | Use WAL only with standalone binaries through v0.49.0. npm converts it back to rollback journaling. |
| `ZERO_SHELL` | Windows shell for command, agent and stdio MCP targets. Defaults to `cmd.exe`. |
| `ZERO_SANDBOX_DIR` | Docker-shared worktree folder for `findings fix --sandbox docker`. |
| `ZERO_RUNTIME_TRACE=1` | Log runtime, provider and model to stderr. |
| `ZERO_REDTEAM_SHARING=off` | Disables [sharing](/redteam-ui/#share-a-run), `redteam history publish` and CI `pr-comment` links. |
| `ZERO_CSP` | Dashboard Content-Security-Policy: `enforce` (default), `report-only` or `off`. Leave it on. |
| `ZERO_FEATURE_MULTIMODAL`, `ZERO_FEATURE_WEB_SEARCH` | Turn multimodal input or the `web_search` tool on or off. |
| `ZERO_FEATURE_CONTEXT_COMPACTION` | `1` summarizes messages above `ZERO_COMPACTION_THRESHOLD` (77k tokens). |
| `ZERO_WEB_SEARCH_PROVIDER` | `parallel` (default), `keenable` or `searchapi`. Only Keenable receives optional `objective` (≤1,000 characters). `KEENABLE_API_KEY` raises rate limits. `searchapi` (Google results) needs `SEARCHAPI_API_KEY`. |

Web search omits Google redirect links from SearchApi results. If SearchApi returns results and none have a usable source URL, web search falls back to DuckDuckGo.

### Agent loop

A reply without tools ends the run. Empty replies retry three times. Check usage after each tool result.

```text
[harness] turn 4 | context 12840 / 200000 tokens | total in 41200 (cached 30000) out 3100 | $0.1234 | 2.3 min elapsed
```

The meter omits unknown values.

### Sandbox

| Variable | Default | Effect |
| --- | --- | --- |
| `ZERO_SANDBOX` | `auto` | [Sandboxing](/extensions/#sandboxing) for declared extensions, all (`require`) or none (`off`). |
| `ZERO_SANDBOX_CPU_SECONDS`, `ZERO_SANDBOX_MEMORY_MB` | unset | CPU-time and memory limits per sandboxed run (memory: Linux only). |
| `ZERO_EGRESS_ALLOW` | unset | Linux [host allowlist](/extensions/#network-host-allowlist-linux). Separate `host:port` entries with commas. Enforcement failures stop the run. |
| `ZERO_EGRESS_DEFAULT` | unset | `off` disables the gateway-only default for agent-run `network: true` scripts and MCP servers. Host environment only. |
| `ZERO_EGRESS_GATEWAY` | unset | Model gateway (`host:port` or URL) for that default. |
| `ZERO_EGRESS_ALLOW_PRIVATE`, `ZERO_EGRESS_ALLOW_LINK_LOCAL` | unset | `1` permits private or link-local entries respectively. Link-local includes cloud metadata. |

### Retries, timeouts and limits

| Variable | Default | Purpose |
| --- | --- | --- |
| `ZERO_LLM_STREAM_IDLE_TIMEOUT_MS` | `120000` | Abort a stream that stops sending bytes (`..._EVENT_IDLE_...`: `240000`, keep-alives only). |
| `ZERO_LLM_MAX_RETRIES` | `6` | Retries for transient 5xx errors (wait cap `ZERO_LLM_MAX_RETRY_WAIT_MS`, `60000`). |
| `ZERO_LLM_429_MAX_RETRIES` | `12` | Retries for rate limits (wait cap `ZERO_LLM_429_MAX_RETRY_WAIT_MS`, `30000`). Both fall back to the non-429 variable. |
| `ZERO_MAX_COMPLETION_TOKENS` | `8192` | Output-token cap per call, clamped to `131072` and the model maximum. |

Auth errors (401, 403) are never retried.

### Parallel agents

| Variable | Default | Corresponding setting and range |
| --- | --- | --- |
| `ZERO_SUBAGENT_MAX_FANOUT` | 1024 helpers per batch | `subagentFanOut` (1–4096) |
| `ZERO_SUBAGENT_MAX_WORKERS` | 4096 per audit tree | — |
| `ZERO_SUBAGENT_CONCURRENCY` | 32 at once | `subagentConcurrency` (1–128) |
| `ZERO_SUBAGENT_MAX_DEPTH` | 8 levels | `subagentMaxDepth` (1–16) |

Restart after changing these limits. Environment variables override settings. Projects can only lower the limits.

`ZERO_SCAN_MAX_CONCURRENCY` caps `0security scan --concurrency` (default 8, maximum 16).

## Telemetry

Release builds send usage metrics and crash reports by default.

### Opt out

```bash
export DO_NOT_TRACK=1                              # everything off; beats every saved setting
0security config set analyticsLevel off            # usage metrics and lifecycle events
0security config set diagnosticReporting off       # crash reports (use ask to review each first)
```

Or use **Settings → Privacy**.

### Usage metrics

`analyticsLevel=usage` sends anonymous events to PostHog EU (`https://eu.i.posthog.com`). IP lookup and profiles are disabled.

Events cover installation and runtime details, command names, scan outcomes, finding counts, duration and spend. Inspect `~/.0/analytics-sent.log` for exact payloads.

### What is never collected

Usage events exclude targets, network addresses, paths, finding content, prompts, replies, tool inputs and outputs, code, credentials, environment variables, usernames and error text.

### Crash reports

Set `diagnosticReporting` to `automatic` (send once), `off` or `ask`. With `ask`, review reports under **Settings → Feedback** before sending.

Reports include error class, system details, command name and scrubbed code locations. Delete pending reports with `0security config doctor --discard-reports`.

### Send telemetry to your own projects

Source, PR and secret-free Docker builds send nothing by default. Configure `ZERO_ANALYTICS_POSTHOG_KEY` (`phc_...`), `ZERO_ANALYTICS_POSTHOG_HOST` (HTTPS or loopback HTTP) and `ZERO_SENTRY_DSN` (HTTPS). Invalid or empty values disable delivery.

`/feedback <message>` stays local until confirmed. Set `ZERO_FEEDBACK_URL` to an HTTPS relay.

## Update checks

Interactive startup checks GitHub daily unless `CI` or `DO_NOT_TRACK` is set. Connection failures don't block startup.

Set `updatePolicy` to `automatic` (install and prompt for restart, default), `notify` (print upgrade instructions) or `off` (skip checks).

```bash
0security config doctor upgrade                    # install the latest release now
0security config doctor upgrade --version v0.10.0  # pin a release
```

`install.sh` replaces writable installs or uses `~/.0/bin`. Override with `--install-dir` or `ZERO_INSTALL_DIR`.

- **Older standalone binaries** migrate to the Node.js installation. Install Node.js 24 first.
- **Windows** has no install script. Use npm or Docker.
- **Mirrors** must serve `/latest`, `/install.sh` and `/releases/download/<tag>/<asset>`. Set `ZERO_UPDATE_ORIGIN` to your mirror.

### Update a running console

Writable script and standalone installs check every six hours.

Use **Update and restart** to preserve port and paths. Automatic updates wait for idle conversations.

Restart [server mode](/server-mode/) manually. Supervised processes exit 0 after installing. Override detection with `ZERO_SUPERVISED=1` or `0`.

| Installation | How to update |
| --- | --- |
| Docker | Run `docker pull ghcr.io/0sec-labs/0security:latest` and recreate the container. |
| Source checkout | Run `git pull` and rebuild. |
| npm | Run `npm install -g 0security@latest`. |
| Read-only folder | Run `0security config doctor upgrade`. |

## Execution boundary

Shell commands run on your host. Use disposable environments for untrusted inputs.

## Cost estimates

Rates come from local catalogs and optional OpenRouter lookup. Missing prices stay unknown. Long prompts, gateway rates and failed calls can raise actual costs. Check your invoice.

## Security model

0 runs bash as your user. Review [Extensions](/extensions/) before granting access.

### Extensions and MCP

Review pinned commits and [MCP tools](/extensions/#servers-bundled-in-an-extension) after changes. Require [sandboxing](/extensions/#sandboxing) with `ZERO_SANDBOX=require`. Review [GitHub skills](/skills/#adding-skills-from-github) before importing.

#### Residual risk

- Unsandboxed tools inherit your access. Use an Environment or SmolVM for isolation.
- “Verified” means curated and pinned. Extensions are unsigned and may be unsafe.

- An MCP server's tool names, descriptions and results can contain prompt injection.

### Who can approve

Approve in the browser only. Team workspaces require the owner. Agents can't approve their tools.

Report vulnerabilities via the [security policy](https://github.com/0sec-labs/0security/blob/main/.github/SECURITY.md).
