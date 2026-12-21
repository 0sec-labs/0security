---
title: Configuration
description: Settings, environment variables, telemetry, updates and the security model.
---

Use the configuration commands to inspect or change the settings for your installation. For provider keys and routing, see [Models](/models/).

## Quick start

Inspect the effective settings, or export them to reuse on another installation.

```bash
0security config get                              # effective settings and their source
0security config get --export ./settings.json     # write them as JSON
0security config set --from-file ./settings.json  # merge into the global layer
0security config doctor upgrade                   # install the latest release
```

When a setting appears in several places, 0 uses the first value it finds in this order.

1. Command-line flag
2. Environment variable
3. Project settings
4. Global settings
5. Built-in default

On load, 0 drops unknown keys and resets invalid values to the default.

Set one value or reset settings with the following commands.

```bash
0security config set <key> <value> [--project] [--yes]
0security config set --reset [keys...] --yes
```

A project cannot change: `analyticsLevel`, `diagnosticReporting`, `updatePolicy`, onboarding state, `allowDevSourceUpdates`, `executionProfile`, `approvals`, `archiveIdleDays`, `findingsContext`, `executedPocImage`, `triageModel`, `modelPreference` and `workflows`.

`config set --from-file` refuses to change `executionProfile`, `allowDevSourceUpdates`, `allowSubagentPeerMessaging` and `allowSubagentOperatorMessaging` unless you pass `--yes`.

- `findingsContext`: path of your business context file, used by commands that order findings unless you pass `--context`. See [Rank findings by what matters to you](/findings/#rank-findings-by-what-matters-to-you).
- `executedPocImage`: container image pinned by digest (`name@sha256:...`) in which `0security scan` runs the proof of concept of each high or critical finding, network off. Empty is off. `scan --poc-image` and `ZERO_POC_IMAGE` win. A tag is refused. See [Executed proof of concept](/findings/#executed-proof-of-concept).

## Execution profile

`executionProfile` sets where the agent and its tools run.

| Value | Meaning |
| --- | --- |
| `local` | Default. Helpers, browser and shell run on your computer. |
| `smolvm` | Everything runs inside a local Kali VM (the workbench). The guest holds only a placeholder, never the real model key. |

On Linux, `smolvm` is the [Linux microVM profile](/linux-microvm/), which refuses sessions and scans instead of running them on the host.

```bash
0security config doctor workbench setup --image /absolute/path/0-workbench-linux-arm64.tar --provider chatgpt-codex
0security config doctor workbench status --json   # read-only, downloads nothing
```

Setup approves a local image archive by its digest (limit 8 GiB), never a mutable tag. The native runtime is qualified on Apple Silicon macOS. State is in `~/.0/workbench`; the current directory mounts at `/workspace`. Change options with `workbench configure` ([reference](/commands/#doctor-workbench-configure)), return to local with `workbench disable`.

- The guest sees only granted providers. Your home folder, SSH keys, Docker sockets and other environment variables are not forwarded.
- A model gateway on a loopback or private address (for example a local LiteLLM via `OPENAI_BASE_URL`) is refused unless you run `configure --allow-local-upstream`. Model traffic, including the injected key, then leaves the sandbox for that address.
- If the runtime, image or admission check fails, 0 refuses to launch. It never falls back to the host.

## State directory

State lives in `~/.0`; project settings in `<project>/.0/tui-settings.json`.

| Path | Purpose |
| --- | --- |
| `tui-settings.json` | Global settings. |
| `credentials.json` | Stored API keys, mode `0600`. |
| `console-sessions/` | One transcript JSON per thread. |
| `engines.json`, `workbench.json` | Registered remote computers ([Computers](/computers/)) and workbench choices. |
| `metrics.ndjson` | One line per scan, fix and verify run. See [findings metrics](/commands/#findings-metrics). |
| `diagnostics/pending/` | Crash reports awaiting review (`ask` mode), at most 10. |
| `analytics-id`, `analytics-sent.log` | Random install ID (delete for a new one) and a copy of every usage payload sent. |

Set the database file with `--db-path` or `ZERO_DB_PATH`; `--db-path` wins.

A console owns its database; a second `0security --headless` on it stops with `A local engine already owns this database`. For parallel runs or benchmarks, give each process its own `HOME` or `--db-path`. A busy database fails after 5 seconds with `database is locked`.

The npm package and the standalone binaries of v0.49.0 and earlier both keep `0.db` in SQLite's rollback journal, so you can switch between them on one database.

Do not copy `0.db` or a `HOME` while a console or scan runs, delete `0.db-journal` after a crash (remove only the `0.db.lock` directory, with no 0 process running), or open the file from two builds at once or from another SQLite program. If it is damaged, 0 stops and changes nothing; to start empty, move `0.db`, `0.db-journal` and `0.db.lock` aside together (scan history is lost).

Conversation transcripts hold hostnames, findings and raw request and response bodies, including any cookies or tokens a tool echoed. They are not scrubbed or encrypted; file permissions (`0600` files, `0700` directory) are the only protection.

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

The budget (USD) and model become the defaults for `--budget` and `--model` of `0security scan`, `findings fix` and `findings verify`; a flag wins. Project settings cannot set them. `findings burndown` reads the `fix` entry for `--per-fix` and `--model`.

### Ask before running commands

`approvals` is `auto` (default) or `ask`. With `ask`, 0 asks before each command or change.

Subagents and workers also ask, so approving the spawn does not approve what they run. An unattended automation under `ask` waits on every call; use `auto` for runs nobody watches. Set it under **Settings, Helpers**, or pass `--approvals ask|auto` to `0security -p`.

### Development source updates

Enable `allowDevSourceUpdates` only for a source checkout you trust: it reloads changed computer code between turns, and that code runs with your credentials. Start it with `./scripts/0dev.sh web`.

## Environment variables

| Variable | Effect |
| --- | --- |
| `ZERO_LOG_FORMAT=json` | NDJSON operational records on stderr (lifecycle and cost metadata; not uploaded). |
| `ZERO_DB_PATH` | Database file. |
| `ZERO_DB_JOURNAL_MODE=wal` | Standalone binaries (v0.49.0 and earlier) only: keep the database in SQLite WAL mode instead of the default rollback journal. Faster with several busy writers, but the npm package cannot open WAL and converts the file back when it next opens it. Use it only when every process uses the standalone binary. |
| `ZERO_SHELL` | Windows only: the shell red-team `command`, `agent` and stdio `mcp` targets run through (`bash`, `pwsh`, `cmd`). Default `cmd.exe`. |
| `ZERO_SANDBOX_DIR` | Folder where `findings fix --sandbox docker` copies the work tree. Must be shared with the Docker VM. |
| `ZERO_RUNTIME_TRACE=1` | Print runtime, provider and model to stderr. (The `Provider:` startup line is gone.) |
| `ZERO_REDTEAM_SHARING=off` | Turns red-team run sharing off: the console refuses `redteam history publish` and hides **Share**, and in CI `publish` and the `pr-comment` link do nothing. See [Share a run](/redteam-ui/#share-a-run). |
| `ZERO_CSP` | Dashboard Content-Security-Policy: `enforce` (default), `report-only` or `off`. Leave it on. |
| `ZERO_FEATURE_MULTIMODAL`, `ZERO_FEATURE_WEB_SEARCH` | Turn multimodal input or the `web_search` tool on or off. |
| `ZERO_FEATURE_CONTEXT_COMPACTION` | `1` turns on proactive summarising of old messages once the prompt passes `ZERO_COMPACTION_THRESHOLD` (default 77k tokens). Off by default. The request-size check and the recovery from a provider context-overflow error always run. |
| `ZERO_WEB_SEARCH_PROVIDER` | `parallel` (default) or `keenable` (optional `KEENABLE_API_KEY` raises the rate limit). With `keenable`, `web_search` also offers the model an optional `objective` argument (what the search is for, at most 1,000 characters) and sends it to Keenable only. |

### Agent loop

The API provider runtime uses Pi for all provider routes. Finding-impact analysis and console reviews restricted to supported tools also use Pi to schedule turns. Finding-impact analysis resumes without tools, including on host and workbench workers. The host still owns permissions, approvals, saved history, and spend limits.

The general-purpose agent loop adds nothing around the model except a one-line meter at the end of each tool-results message. There are no budget or cost warnings, repeated-call nudges, foothold re-listing or "keep going" prompts. A reply without tool calls ends the run, and a reply with no text and no tool calls is retried up to three times before the run ends with an error.

```text
[harness] turn 4 | context 12840 / 200000 tokens | total in 41200 (cached 30000) out 3100 | $0.1234 | 2.3 min elapsed
```

The context window, cached-token count and cost are left out when unknown. The meter only ever extends the newest tool-results message, never the system prompt or earlier messages, so prompt caching is unaffected. The hard stop at the cost ceiling and the request-size check stay on.

### Sandbox

| Variable | Default | Effect |
| --- | --- | --- |
| `ZERO_SANDBOX` | `auto` | OS sandbox for extension scripts and MCP servers: `auto` (extensions that declare a `sandbox` block), `require` (every extension; refuse when none is available) or `off`. See [Sandboxing](/extensions/#sandboxing). |
| `ZERO_SANDBOX_CPU_SECONDS`, `ZERO_SANDBOX_MEMORY_MB` | unset | CPU-time and memory limits per sandboxed run (memory: Linux only). |
| `ZERO_EGRESS_ALLOW` | unset | Comma-separated `host:port` list (TCP) narrowing a sandboxed `network: true` extension. Linux only; needs root or passwordless sudo plus `setpriv`, and 0 must not run as root. If it cannot be enforced, the run is refused. See [Network host allowlist](/extensions/#network-host-allowlist-linux). |
| `ZERO_EGRESS_DEFAULT` | unset | `off` disables the gateway-only default for agent-run `network: true` scripts and MCP servers. Host environment only. |
| `ZERO_EGRESS_GATEWAY` | unset | Model gateway (`host:port` or URL) for that default. |
| `ZERO_EGRESS_ALLOW_PRIVATE`, `ZERO_EGRESS_ALLOW_LINK_LOCAL` | unset | `1` lets an allowlist name private or link-local addresses (the latter includes the metadata service `169.254.169.254`). |

### Retries, timeouts and limits

| Variable | Default | Purpose |
| --- | --- | --- |
| `ZERO_LLM_STREAM_IDLE_TIMEOUT_MS` | `120000` | Abort a stream that stops sending bytes (`..._EVENT_IDLE_...`: `240000`, keep-alives only). |
| `ZERO_LLM_MAX_RETRIES` | `6` | Retries for transient 5xx errors (wait cap `ZERO_LLM_MAX_RETRY_WAIT_MS`, `60000`). |
| `ZERO_LLM_429_MAX_RETRIES` | `12` | Retries for rate limits (wait cap `ZERO_LLM_429_MAX_RETRY_WAIT_MS`, `30000`). Both fall back to the non-429 variable. |
| `ZERO_MAX_COMPLETION_TOKENS` | `8192` | Output-token cap per call, clamped to `131072` and the model maximum. |

Auth errors (401, 403) are never retried.

### Parallel agents

`ZERO_SUBAGENT_MAX_FANOUT` (`1024` helpers per batch), `ZERO_SUBAGENT_MAX_WORKERS` (`4096` per audit tree), `ZERO_SUBAGENT_CONCURRENCY` (`32` at once) and `ZERO_SUBAGENT_MAX_DEPTH` (`8`).

Restart after changing them. Concurrency, depth and fan-out are also settings (`subagentConcurrency` 1-128, `subagentMaxDepth` 1-16, `subagentFanOut` 1-4096); variables win and a project can only lower them.

`ZERO_SCAN_MAX_CONCURRENCY` (default `8`) is the highest `0security scan --concurrency` accepts; raise it to at most 16.

Deprecated names still work and print one stderr notice (`ZERO_NO_DEPRECATION_WARNINGS=1` silences it): `ZERO_CHATGPT_AUTH_FILE` is now `ZERO_CODEX_AUTH_JSON_PATH`.

## Telemetry

Release builds send anonymous usage counts and crash reports by default.

| Setting | Default | Values |
| --- | --- | --- |
| `analyticsLevel` | `usage` | `off`, `usage` |
| `diagnosticReporting` | `automatic` | `off`, `ask`, `automatic` |
| `updatePolicy` | `automatic` | `off`, `notify`, `automatic` |

### Opt out

```bash
export DO_NOT_TRACK=1                              # everything off; beats every saved setting
0security config set analyticsLevel off            # usage metrics and lifecycle events
0security config set diagnosticReporting off       # crash reports (use ask to review each first)
```

Any `DO_NOT_TRACK` value except empty, `0`, `false` or `no` counts. Same switches: Settings, Privacy.

### Usage metrics

With `analyticsLevel` `usage`, release builds send anonymous events to 0security's PostHog project in the EU (`https://eu.i.posthog.com`). IP lookup and person profiles are disabled.

Every event carries version, channel, surface, `ci`, install method, OS, architecture, runtime, a timestamp and a random install UUID (not derived from name, email, hostname or machine ID). `usage` events add counts only: tool runs and failure categories, findings by severity and coarse class, turns, duration and model spend.

Lifecycle events (`first_run`, `command_invoked` with a fixed command name and never arguments, `update`, `error_exit` with a category and never the message, `scan_finished` with outcome, failure category, finding count, duration, target kind and provider) say that something happened, not what it was about. They are not sent for `--help`, `--version`, completion, or the `config`, `reports` and `workbench` commands, nor in CI or with machine output.

Sends time out after 3 seconds, never retry and fail silently.

### What is never collected

Targets, URLs, hostnames, IP addresses, file paths, finding titles, descriptions or evidence, prompts, model output, chat messages, tool arguments or results, source code, credentials, environment variables, usernames and error message text. Each event is an explicit field allowlist, and every string passes one redaction step.

### Crash reports

`diagnosticReporting`: `off` drops reports; `ask` stores them in `~/.0/diagnostics/pending/` and sends nothing until you preview the exact body in the browser app (Settings, Feedback) and confirm; `automatic` (default) sends once and ignores failures. A report holds the error class, version, channel, Node version, OS, architecture, surface, command name (never arguments) and scrubbed locations in 0security's own code. `0security config doctor --discard-reports` deletes waiting reports unsent.

### Send telemetry to your own projects

Source builds, pull-request builds and a `docker build` without the build secrets embed no PostHog key or Sentry DSN and send nothing. Set `ZERO_ANALYTICS_POSTHOG_KEY` (`phc_...`), `ZERO_ANALYTICS_POSTHOG_HOST` (`https`, or `http` on loopback) and `ZERO_SENTRY_DSN` (HTTPS) to use your own; an empty or invalid value turns that path off.

`/feedback <message>` saves a note in `~/.0/feedback.md`; nothing is sent until you confirm. `ZERO_FEEDBACK_URL` sends to your own HTTPS relay (not a Slack webhook).

## Update checks

At startup, 0 checks GitHub for a newer release, at most every 24 hours, then acts on `updatePolicy`.

`updatePolicy`: `automatic` (default) installs before starting and tells you to restart; `notify` prints `Update available: <old> → <new>. Run 0security config doctor upgrade.`; `off` makes no request.

The check runs only in an interactive terminal, and not when `CI` or `DO_NOT_TRACK` is set. If GitHub is unreachable, 0 starts normally.

```bash
0security config doctor upgrade                    # install the latest release now
0security config doctor upgrade --version v0.10.0  # pin a release
```

Upgrade runs `install.sh` for the new release, replacing the install folder when writable (an older standalone binary's folder moves to the Node.js install; Node.js 24 is needed), else installing to `~/.0/bin` (override: `--install-dir` or `ZERO_INSTALL_DIR`). Windows has no install script: use npm or Docker. For a mirror, set `ZERO_UPDATE_ORIGIN`; it must serve `/latest`, `/install.sh` and `/releases/download/<tag>/<asset>`.

### Update a running console

For an install from the install script (or an older standalone binary) in a writable folder, the console checks every six hours. With **Automatic** it installs in the background only while no thread runs, then shows **Restart to finish updating**. **Update and restart** on the update card runs the installer and restarts with the same port, `--db-path` and `--asset-dir`, asking first if threads run. In [server mode](/server-mode/) it never restarts itself. Under launchd, systemd or pm2 it exits 0 after installing; set `ZERO_SUPERVISED=1` or `0` to override detection.

Docker: `docker pull ghcr.io/0sec-labs/0security:latest` and recreate. Source checkout: `git pull` and rebuild. npm install: `npm install -g 0security@latest`. Read-only folder: `0security config doctor upgrade`.

## Execution boundary

The default shell executor runs on your host, not in a firewall, container or VM. Use a disposable environment for untrusted targets and artifacts.

## Cost estimates

0 estimates model cost per thread from bundled rate tables; an unknown price is unknown, not zero. The first table that knows a model wins: the model catalogue shipped with the runtime, then a generated copy of the public LiteLLM price list, then rates added at run time (the opt-in OpenRouter lookup and the cached Models.dev sync), then a short hand-kept list of models no public catalogue prices (older Claude tiers, Qwen pay-as-you-go rates, free-tier gateway models). All of it is offline except the opt-in lookup. Rates are flat: a higher long-context tier is not modelled, so treat spend on very long prompts as a floor.

Gateway prices can differ from direct-provider prices, subscription routes have their own allowances, and failed or cancelled requests can use capacity without usage reaching the CLI. Check your invoice.

## Security model

0 runs as you, with bash. Your defences are approvals, the sandbox, and the controls below for third-party extensions, MCP servers and skills. Setup is in [Extensions](/extensions/).

### Extensions and MCP

- Commit pins: git extensions are pinned to a full 40-character commit (branches, tags and short SHAs are refused) and blocked until re-reviewed if the folder hash changes.
- Install prompt: shows `repo @ commit`, licence, files, hidden-Unicode flags and capabilities. Only you can approve; installs requested by a thread or without a terminal are refused. Updates prompt again with a diff.
- Per-tool MCP pins: you approve a server's tools on first connect. If any tool changes, is added or removed, the whole server is blocked until you approve again. MCP output is labelled untrusted and capped. See [MCP servers in extensions](/extensions/#servers-bundled-in-an-extension).
- Environment allowlist: a process gets a scrubbed environment plus only variables you approved. `LD_PRELOAD`, `DYLD_*` and `NODE_OPTIONS` are always rejected.
- Sandbox: an extension with a `sandbox` block runs with no network, no access to your home folder and writes only to a scratch folder, unless you approved more. `ZERO_SANDBOX=require` applies this to every extension. See [Sandboxing](/extensions/#sandboxing).
- Repo config is a suggestion: a repository's `.0/` or `.claude/` files cannot install or enable anything.
- Network: remote MCP servers need https (plain http only to loopback); private, link-local and metadata addresses are refused and redirects are not followed.

Skills from GitHub get a pinned snapshot, a preview and an explicit click. See [Skills](/skills/#adding-skills-from-github).

#### Residual risk

- An approved extension or MCP server without a sandbox can read your files, use your network and run programs as you. Approval is consent, not isolation; use a Computer or SmolVM for isolation.
- A commit pin proves you got the code you reviewed, not that it is safe. Extensions have no signatures; "verified" means 0 curated it and pinned its commit.
- An MCP server's tool names, descriptions and results can contain prompt injection.

### Who can approve

Approval routes work only from the browser. Agent callers get `403 browser_only`, so an agent cannot approve its own tools. In team mode only the workspace owner can use them (`403 owner_required`).

Report vulnerabilities via the [security policy](https://github.com/0sec-labs/0security/blob/main/.github/SECURITY.md).
