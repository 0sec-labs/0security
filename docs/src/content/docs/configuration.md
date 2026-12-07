---
title: Configuration
description: Settings, environment variables, telemetry, updates and the security model.
---

Provider keys and model routing are on [Models](/models/).

## Quick start

```bash
0security config get                              # effective settings, each labelled default, global or project
0security config get --export ./settings.json     # write the effective settings as JSON
0security config set --from-file ./settings.json  # merge into the global layer
0security config doctor upgrade                   # install the latest release
```

Resolution order, highest first: command-line flag, environment variable, project settings, global settings, built-in default.

## Execution profile

`executionProfile` chooses where the agent and its tools run, not the model.

| Value | Meaning |
| --- | --- |
| `local` | Default. Helpers, browser and shell run on your computer. Model credentials resolve in-process on the host. |
| `smolvm` | Everything runs inside a local Kali VM (the workbench). Model requests go through the host provider broker; the guest holds only a placeholder, never the real key. |

On Linux, `smolvm` means the [Linux microVM profile](/linux-microvm/): offline verification in a KVM guest. It does not move the agent into the guest, so it refuses sessions and scans instead of running them on the host.

```bash
0security config doctor workbench setup --image /absolute/path/0-workbench-linux-arm64.tar --provider chatgpt-codex
0security config doctor workbench status --json   # read-only, downloads nothing
0
```

Setup downloads the pinned VM runtime and approves a local image archive by its digest, never a mutable registry tag. The native runtime is qualified on Apple Silicon macOS.

| `setup` option | Default | Effect |
| --- | --- | --- |
| `--image <archive>` | saved approved image | Local OCI or Docker archive to approve (limit 8 GiB). |
| `--state <directory>` | `~/.0/workbench` | VM state, image approval and guest data. |
| `--workspace <directory>` | current directory per launch | Host folder mounted at `/workspace` in the guest. |
| `--provider <id>` | none | Grant a host provider account to the guest. Repeat for several. `0security config doctor workbench providers` lists the IDs. |
| `--no-github` | | Revoke the GitHub token grant. 0 refuses to forward a GitHub token. |
| `--cpus`, `--memory <MiB>`, `--storage <GiB>` | `2`, `4096`, `20` | Guest resources. |
| `--sandbox-image <reference=archive>` | none | Approve a `repository@sha256:<64 hex>` image for isolated container actions. Repeat for more. |

Change the setup later:

```bash
0security config doctor workbench configure --provider openai,anthropic --no-github   # replace grants
0security config doctor workbench configure --provider none                           # revoke provider grants
0security config doctor workbench configure --current-workspace                       # drop a fixed workspace
0security config doctor workbench configure --clear-sandbox-images
0security config doctor workbench configure --allow-local-upstream                    # allow a gateway on a private or loopback address
0security config doctor workbench configure --no-allow-local-upstream                 # public upstreams only
0security config doctor workbench disable                                             # return to local; keeps image and state
```

- Choices live in `~/.0/workbench.json`, readable only by you, with no credential values.
- The guest sees only the providers you grant. Your home folder, SSH keys, Docker sockets and other environment variables are not forwarded.
- A model gateway on a loopback or private address (for example a local LiteLLM set through `OPENAI_BASE_URL`) is refused unless you run `configure --allow-local-upstream`. Model traffic, including the key the host injects, then leaves the sandbox for that address. Redirects stay refused and the broker connects only to the address it checked. See [doctor workbench configure](/commands/#doctor-workbench-configure).
- If the runtime, image or admission check fails, 0 refuses to launch. It never falls back to the host.
- Project settings cannot change the profile. A change applies at the next launch.

## State directory

Per-user state lives in `~/.0`. Project settings live in `<project>/.0/tui-settings.json`.

| Path | Purpose |
| --- | --- |
| `tui-settings.json` | Global settings. |
| `credentials.json` | Stored API keys, mode `0600`. |
| `console-sessions/` | One transcript JSON per thread. |
| `engines.json` | Registered remote computers. See [Computers](/computers/). |
| `workbench.json` | Workbench choices. |
| `metrics.ndjson` | One line per scan, fix and verify run: cost, duration and counts. See [findings metrics](/commands/#findings-metrics). |
| `last-update-check` | Cache for update checks. |
| `feedback.md` | Locally staged feedback. |
| `diagnostics/pending/` | Crash reports waiting for review, mode `0600`. Used only when `diagnosticReporting` is `ask`. Holds at most 10, oldest removed first. |
| `analytics-id` | Random install ID for anonymous usage counts. Delete it to start a new one. |
| `analytics-sent.log` | A copy of every usage payload this machine sent. |
| `analytics-last-version` | Last version that ran, as a version string only (mode 0600). Used to send an `update` event. |
| `telemetry-notice` | Marks that the one-time telemetry notice was shown. Delete it to see the notice again. |

Set the database file with `--db-path` or `ZERO_DB_PATH`; `--db-path` wins. Moving one path does not move the others.

A running console is tied to one folder and owns its database. `0security skills list` or `0security threads list` from another folder stops with `This console is for <folder>. Run the command there, or add --db-path <path>.`

### Sharing one `HOME`

- One console owns a database. A second `0security --headless` on the same database stops with `A local engine already owns this database`.
- A scan with no console running starts one for itself, or attaches to the one already running. Attached scans end when that console's owner stops it.
- The database is a SQLite file in rollback-journal mode. The npm package serializes processes with a `0.db.lock` directory. A process that finds the file busy waits up to 5 seconds, then fails with `database is locked`. Simultaneous opens do not corrupt it, but several processes writing in a loop can exceed the wait.
- The lock is taken on the real file, so symlinks to `0.db` (such as a `ZERO_DB_PATH` pointing at a link) share it.
- `config db repair` and `config db reset` refuse while any process has the database open. Small state files in `~/.0` are replaced whole, so no process reads half a file. Two simultaneous saves of the same settings end with one version, not a mix.
- For many parallel runs or benchmarks, give each process its own `HOME` or `--db-path`.

These break the file. Do none of them:

- Copy `0.db` or a whole `HOME` while a console or scan is running. Copy it after the process exits.
- Delete `0.db-journal` after a crash. A killed process leaves `0.db.lock` and `0.db-journal`. Remove only the `0.db.lock` directory, and only when no 0 process runs. The next open uses the journal to undo the interrupted write.
- Open the same file from two builds at once (npm package and standalone binary) or from another SQLite program. They use different locks.

If the file is damaged, 0 stops with a message that names it and changes nothing. To start empty, move `0.db`, `0.db-journal` and `0.db.lock` aside together. The scan history in that file is lost.

Thread transcripts hold target hostnames, findings and raw request and response bodies, including any cookies or tokens a tool echoed. 0 does not scrub or encrypt them. File permissions (`0600` files, `0700` directory) are the only protection.

## Set a budget and model per workflow

Add a `workflows` key to `~/.0/tui-settings.json`:

```json
{
  "workflows": {
    "scan": { "budget": 2 },
    "fix": { "budget": 0.5, "model": "gpt-6-luna" },
    "verify": { "budget": 1 }
  }
}
```

The budget (USD) becomes the default `--budget` and the model the default `--model` of `0security scan`, `0security findings fix` and `0security findings verify`. A flag always wins. For verify, the budget is the total for the run.

Only this file sets them; a project settings file cannot, so a repository you open cannot pick your model or spend. An invalid entry is ignored. `0security findings burndown` reads the `fix` entry: its budget is the default for `--per-fix`, its model the default for `--model`. The total `--budget` of a burndown run has no default here.

## The `0security config` command

Reads and writes computer settings. Set appearance in the browser app under Settings.

```bash
0security config get
0security config get <key>
0security config set <key> <value> [--project] [--yes]
0security config set --reset [keys...] --yes
0security config get --export [file] [--global]
0security config set --from-file <file> [--global | --project] [--yes]
```

Layers, highest first: project, global, default. On load, 0 drops unknown keys and resets invalid values to the default.

A project cannot change: `analyticsLevel`, `diagnosticReporting`, `updatePolicy`, onboarding state, `allowDevSourceUpdates`, `executionProfile`, `approvals`, `archiveIdleDays`, `findingsContext`, `executedPocImage`, `triageModel`, `modelPreference` and `workflows`.

`config set --from-file` refuses to change these security-sensitive settings unless you pass `--yes`, and prints each rejected change: `executionProfile`, `allowDevSourceUpdates`, `allowSubagentPeerMessaging`, `allowSubagentOperatorMessaging`.

Other settings:

- `titleInstructions`: guides automatic thread titles, for example a language or style. Up to 500 characters.
- `archiveIdleDays`: archives saved threads idle for that many days when the app starts. `0` is off, maximum `365`. Global only.
- `findingsContext`: path of your business context file. Commands that order findings use it unless you pass `--context`. Global only. See [Rank findings by what matters to you](/findings/#rank-findings-by-what-matters-to-you).
- `executedPocImage`: container image pinned by digest (`name@sha256:...`) in which `0security scan` runs the proof of concept of each high or critical finding, network off. Empty is off. `scan --poc-image` and `ZERO_POC_IMAGE` win. A tag is refused. Global only. See [Executed proof of concept](/findings/#executed-proof-of-concept).

### Ask before running commands

`approvals` is `auto` (default) or `ask`. With `ask`, 0 puts each command or change to you first. With `auto`, threads and Sentinels run commands without asking.

- Subagents and persistent workers a thread starts also ask before each command or file change, so approving the spawn does not approve what the helper runs.
- An unattended Sentinel under `ask` waits on each call, and several workers queue several prompts. Use `auto` for runs nobody watches.
- Set it under **Settings → Helpers → Ask before running commands**. For one run, pass `--approvals ask|auto` to `0security -p`. Reset all leaves it alone.

### Development source updates

Enable **Development source updates** (`allowDevSourceUpdates`) only for a source checkout you trust. It reloads changed computer code between turns, and that code runs with the full access of the console process, including your credentials.

Start a development console from the checkout with `./scripts/0dev.sh web`. A build failure stops the launch. For frontend work, run `pnpm dev`.

## Environment variables

Set them inline, for example `env ZERO_LOG_FORMAT=json 0`.

### Output

| Variable | Effect |
| --- | --- |
| `ZERO_LOG_FORMAT=json` | Operational records as NDJSON on stderr. Lifecycle and cost metadata only; not uploaded. Logs go to stderr, so collect them with your runner or container logging. |
| `ZERO_DB_PATH` | Database file. |
| `ZERO_SANDBOX_DIR` | Folder where `0security findings fix --sandbox docker` copies the work tree. Must be shared with the Docker VM. |
| `ZERO_SUPPRESS_PROVIDER_STARTUP_LOG=1` | Hide the `Provider:` startup line. |
| `ZERO_RUNTIME_TRACE=1` | Print the runtime, provider and model to stderr. |

### Sandbox

| Variable | Default | Effect |
| --- | --- | --- |
| `ZERO_SANDBOX` | `auto` | OS sandbox for extension scripts and MCP servers: `auto` (extensions that declare a `sandbox` block), `require` (every extension; refuse when none is available) or `off`. See [Sandboxing](/extensions/#sandboxing). |
| `ZERO_SANDBOX_NODE_PERMISSION` | on | `off` starts sandboxed `node` programs without `--permission`. See [Node scripts and servers](/extensions/#node-scripts-and-servers). |
| `ZERO_SANDBOX_CPU_SECONDS` | unset | CPU time limit for a sandboxed run. |
| `ZERO_SANDBOX_MEMORY_MB` | unset | Memory limit for a sandboxed run. Linux only. |
| `ZERO_EGRESS_ALLOW` | unset | Comma-separated `host:port` list (port required; TCP only). Narrows a sandboxed `network: true` extension to those destinations and replaces the agent-run gateway-only default. Linux only; needs root or passwordless sudo plus `setpriv`, and 0 must not run as root. A run that cannot enforce it is refused, never run unrestricted. See [Network host allowlist](/extensions/#network-host-allowlist-linux). |
| `ZERO_EGRESS_DEFAULT` | unset | `off` turns off the agent-run gateway-only default and keeps full network for a `network: true` script or MCP server. The default applies only with a configured gateway base URL and a `network: true` script or MCP server, and is enforced on Linux only; elsewhere the run is refused unless this is `off` or `ZERO_EGRESS_ALLOW` can be enforced. Host environment only, never read from repository config or the guest. |
| `ZERO_EGRESS_GATEWAY` | unset | Model gateway for the agent-run default (`host:port` or http(s) URL). When unset, a provider `*_BASE_URL` from the operator environment is used. Never read from repository content. |
| `ZERO_EGRESS_ALLOW_PRIVATE` | unset | `1` lets an egress allowlist name loopback, private (RFC1918) and CGNAT addresses. |
| `ZERO_EGRESS_ALLOW_LINK_LOCAL` | unset | `1` lets an egress allowlist name link-local addresses, including the cloud metadata service at `169.254.169.254`. Multicast and reserved addresses can never be allowed. |

### Retries, timeouts and limits

| Variable | Default | Purpose |
| --- | --- | --- |
| `ZERO_LLM_STREAM_IDLE_TIMEOUT_MS` | `120000` | Abort a stream that stops sending bytes. |
| `ZERO_LLM_STREAM_EVENT_IDLE_TIMEOUT_MS` | `240000` | Abort a stream that sends only keep-alives. |
| `ZERO_LLM_MAX_RETRIES` | `6` | Retries for 429 and transient 5xx, with backoff. |
| `ZERO_LLM_MAX_RETRY_WAIT_MS` | `60000` | Total backoff cap. |
| `ZERO_LLM_429_MAX_RETRIES` | `12` | Retries for rate limits. Falls back to `ZERO_LLM_MAX_RETRIES` when only that is set. |
| `ZERO_LLM_429_MAX_RETRY_WAIT_MS` | `300000` | Total backoff cap for rate limits. Falls back to `ZERO_LLM_MAX_RETRY_WAIT_MS` when only that is set. |
| `ZERO_MAX_COMPLETION_TOKENS` | `8192` | Output-token cap per model call. A positive integer, clamped to `131072` and to the model's own maximum when known. An invalid value is ignored with a warning. |

0 never retries auth errors (401, 403); the run fails with the provider error instead of reporting a clean "0 findings". Cancelling a run stops it for good.

### Parallel agents

| Variable | Default | Meaning |
| --- | --- | --- |
| `ZERO_SUBAGENT_MAX_FANOUT` | `1024` | Helpers requested in one batch. |
| `ZERO_SUBAGENT_MAX_WORKERS` | `4096` | Queued and active workers in one audit tree. |
| `ZERO_SUBAGENT_CONCURRENCY` | `32` | Helpers running at once per batch. |
| `ZERO_SUBAGENT_MAX_DEPTH` | `8` | Nested subagent depth. |

Values are positive integers. Restart the computer after changing them. Provider rate limits still apply.

Three are also settings: `subagentConcurrency` (1-128, default 32), `subagentMaxDepth` (1-16, default 8) and `subagentFanOut` (1-4096, default 1024). The variables win. A project can only lower them.

`ZERO_SCAN_MAX_CONCURRENCY` (default `8`) is the most batches `0security scan --concurrency` accepts, from 1 to 16. A value outside that range is ignored.

### Feature gates

| Variable | Effect |
| --- | --- |
| `ZERO_FEATURE_MULTIMODAL` | Turn multimodal input on or off. |
| `ZERO_FEATURE_WEB_SEARCH` | Turn the `web_search` tool on or off. |
| `ZERO_WEB_SEARCH_PROVIDER` | Search backend: `parallel` (default) or `keenable`. Any other value makes `web_search` refuse. |
| `KEENABLE_API_KEY` | Optional Keenable key. Raises the rate limit; read only from the environment. |

A gate does not supply the credentials or tools its feature needs.

### Dashboard

Set on the process that runs `0security`.

| Variable | Default | Effect |
| --- | --- | --- |
| `ZERO_CSP` | `enforce` | Content-Security-Policy mode: `enforce`, `report-only` or `off`. Leave it on, because the page embeds the control token. |

### Deprecated names

A deprecated name still works: 0 copies it to the new name and prints one notice on stderr. `ZERO_NO_DEPRECATION_WARNINGS=1` silences it.

| Deprecated | Use |
| --- | --- |
| `ZERO_CHATGPT_AUTH_FILE` | `ZERO_CODEX_AUTH_JSON_PATH` |
| `ZERO_SKIP_PROVIDER_BANNER` | `ZERO_SUPPRESS_PROVIDER_STARTUP_LOG` |

## Telemetry

Release builds send anonymous usage counts and crash reports by default. Settings are global; projects cannot change them.

| Setting | Default | Values |
| --- | --- | --- |
| **Usage metrics** (`analyticsLevel`) | `usage` | `off`, `usage` |
| **Problem reports** (`diagnosticReporting`) | `automatic` | `off`, `ask`, `automatic` |
| **Updates** (`updatePolicy`) | `automatic` | `off`, `notify`, `automatic` |

A saved `off`, `ask` or `automatic` is kept; an install with no recorded choice uses `automatic`. Choose `ask` with `0security config set diagnosticReporting ask` or in the browser app under Settings, Privacy.

### Opt out

```bash
export DO_NOT_TRACK=1                              # everything off; beats every saved setting
0security config set analyticsLevel off            # usage metrics and lifecycle events
0security config set diagnosticReporting off       # crash reports (use ask to review each first)
```

Any `DO_NOT_TRACK` value except empty, `0`, `false` or `no` counts, so an organization can set it for every operator. The browser app has the same two switches under Settings, Privacy.

### First-run notice

The first CLI or console run prints a one-line notice to stderr (usage counts, command names and crash reports are on, never code or findings, `DO_NOT_TRACK=1` turns them off). It prints once per install and only when stderr is a terminal. It never prints in CI, with `--format json`, `--json` or other machine formats, with `ZERO_LOG_FORMAT=json`, or when telemetry is already off.

### Usage metrics

With `analyticsLevel` `usage`, a release build sends anonymous events directly to 0security's PostHog project in the EU (`https://eu.i.posthog.com`); no account needed. Each event carries only the fields listed here.

Every event: `version`, `channel` (`beta` or `dev`), `surface` (`web` for the console, else `cli`), `ci` (`true` when `CI` is set; does not change whether anything is sent), `install_method` (`script`, `npm`, `docker`, `source`, else `other`), `os`, `arch`, `runtime` (`node` or `bun`), a timestamp, and a `distinct_id`: the random install UUID, not derived from your name, email, hostname, MAC address or machine ID. Fixed values `$lib=0security`, `$geoip_disable=true`, `$process_person_profile=false`, `$ip=null` turn off IP lookup and person profiles.

**`usage`** is sent while a command or the console does work:

| Field | Meaning |
| --- | --- |
| `tool_counts` | Runs per built-in tool. MCP tools count as `mcp`, other names as `other`. |
| `error_counts` | Tool failures: `timeout`, `network`, `permission`, `not-found`, `rate-limit`, `parse`, `resource`, `nonzero-exit`, `stream-incomplete`, `tool-error`, `other`. |
| `finding_severity_counts` | `critical`, `high`, `medium`, `low`, `info`, `unknown`, `other`. |
| `finding_class_counts` | `sql-injection`, `xss`, `ssrf`, `rce`, `path-traversal`, `auth`, `crypto`, `secrets`, `deserialization`, `misconfiguration`, `dependency`, `other`. Filed by category id (for example `command-injection` is `rce`) or a CWE number naming one class. Counts only; category text is never sent. |
| `turn_count`, `duration_ms`, `cost_usd` | Agent turns, time, and model spend in USD when known. |

**Lifecycle events** say that something happened, not what it was about:

| Event | When | Fields |
| --- | --- | --- |
| `first_run` | First run of an install. | Common fields only. |
| `command_invoked` | Each command or console start. | `command`: a name from a fixed list, else `other`. Arguments are never sent. |
| `update` | First run after the version changed. | `from_version`, `to_version`. |
| `error_exit` | A command ends with an error. | `error_category` from the list above. Never the message. |
| `scan_finished` | A `0security scan` ends. | `outcome`, `failure_cause`, `finding_count` (at most 10000), `duration_ms`, `target_kind`, `provider`. |

- `outcome`: `completed`, `partial`, `failed`, `cancelled` or `not_configured` (no model set up, or credentials the provider rejected; count it apart from `failed`).
- `failure_cause`: `provider_connection`, `provider_timeout`, `provider_rate_limit`, `provider_server`, `provider_auth`, `provider_quota`, `provider_invalid_request`, `provider_refusal`, `no_model`, `budget`, `batch_ceiling`, `host_session`, `timeout`, `batch_timeout`, `cancelled`, `console_lost`, `console_crashed`, `target_changed` or `other`. Omitted for `completed`; never the error text.
- `target_kind`: `folder`, `git`, `url` or `other`, never the target.
- `provider`: `anthropic`, `openai`, `bedrock`, `azure`, `openrouter`, `deepseek`, `xai`, `together`, `gmi`, `opencode`, `kimi`, `qwen`, `z-ai`, `chatgpt-codex`, `chatgpt-plan` or `other`; never the model name, key or URL.
- A plan, tier skip, empty diff or usage error sends nothing. Scans started from the web console report through `usage` only.

Counts are sent as increments shortly after they happen and at exit. A send has a 3 second limit, no retries, and fails silently. PostHog discards IP addresses and GeoIP lookup is disabled. `~/.0/analytics-sent.log` records every payload sent, without the project key. Delete `~/.0/analytics-id` for a new install ID.

Lifecycle events (including `scan_finished`) are not sent for `--help`, `--version`, `help`, shell completion, or the `config`, `reports` and `workbench` commands, nor in CI (`CI` set) or with machine output (`--json`, `--format json`, `ZERO_LOG_FORMAT=json`). To send them anyway, run `0security config set analyticsLevel usage`.

### What is never collected

Targets, URLs, hostnames, IP addresses, file paths, finding titles, descriptions or evidence, prompts, model output, chat messages, tool arguments or results, source code, credentials, environment variables, usernames, and error message text. Every string passes one redaction step, and fields are an explicit allowlist per event, so nothing new is sent without a deliberate change.

### Crash reports

The terminal and browser app share one reporter and destination. A report carries a `surface` tag (`cli` or `web`).

- Computer process: a last-resort handler catches uncaught exceptions and unhandled rejections. The error is still printed and the exit code is still `1`. Exit waits at most two seconds for reporting.
- Browser app: an error boundary and window listeners send only a closed error category and locations inside the built bundle, which the computer validates again. At most one report per minute for repeats, five per page session.

| `diagnosticReporting` | What happens |
| --- | --- |
| `off` | Dropped. Nothing stored or sent. |
| `ask` | Stored in `~/.0/diagnostics/pending/`. Nothing is sent until you preview the exact body in the browser app (Settings, Feedback) and confirm. |
| `automatic` | Default. Sent once with a short timeout; failures ignored. |

A report holds the error class (for example `TypeError`), version, release channel, Node version, OS, CPU architecture, surface, the running command name (never its arguments) and scrubbed locations in 0security's own code. Never error messages, command output, file paths, targets, hostnames, findings, source code or credentials.

`0security config doctor` prints one line when reports are waiting; `0security config doctor --discard-reports` deletes them unsent.

### Send telemetry to your own projects

Release builds and the published Docker image embed the PostHog key and Sentry DSN. Source builds, pull-request builds and a `docker build` without the build secrets embed neither and send nothing. To use your own:

- `ZERO_ANALYTICS_POSTHOG_KEY`: PostHog project key (`phc_` plus letters and digits). Empty turns off the direct PostHog path.
- `ZERO_ANALYTICS_POSTHOG_HOST`: must be `https`, or `http` on `localhost`, `127.0.0.1` or `::1`. Any other value turns off the path.
- `ZERO_SENTRY_DSN`: your own HTTPS Sentry project. Empty turns crash reports off.

`/feedback <message>` in a thread saves a note in `~/.0/feedback.md`; nothing is sent until you confirm a staged payload. To send feedback to your own HTTPS relay, set `ZERO_FEEDBACK_URL`. Do not put a Slack webhook URL there.

## Update checks

At startup, 0 checks GitHub for a newer release, at most every 24 hours, then acts on `updatePolicy`.

| Policy | Behavior |
| --- | --- |
| `automatic` | Default. Runs the installer before starting, then tells you to restart (can delay startup a few seconds). A running console also updates in the background ([see below](#update-a-running-console)). |
| `notify` | Prints `Update available: <old> → <new>. Run 0security config doctor upgrade.` In the console, the update card waits for your click. |
| `off` | Makes no request. |

Only an explicit global choice moves it off `automatic`. The check runs only in an interactive terminal and is skipped when `CI` or `DO_NOT_TRACK` is set to a non-empty value other than `0` or `false`. If GitHub is unreachable, 0 starts with the old version and retries the next day.

```bash
0security config doctor upgrade                    # install the latest release now
0security config doctor upgrade --version v0.10.0  # pin a release
env DO_NOT_TRACK=1 0                               # skip the check for one run
```

Upgrade runs the same `install.sh` as a fresh install and rate limits repeated attempts for one release tag. It replaces the running binary's folder when writable, otherwise installs to `~/.0/bin`. Override with `--install-dir` or `ZERO_INSTALL_DIR`. Windows has no automatic installation: download a release. A Windows install has a single `0.exe`, with no `0security` alias.

To use a mirror, set `ZERO_UPDATE_ORIGIN`. It must serve `/latest`, `/install.sh` and `/releases/download/<tag>/<asset>`.

### Update a running console

For a standalone binary in a writable folder (a managed install):

- Every six hours (up to ten percent random spread) the console checks for a release and caches the answer in `last-update-check`. With **Automatic**, it installs the verified release in the background only while no thread runs, then shows **Restart to finish updating**.
- **Update and restart** on the **Update available** card runs the same installer as `config doctor upgrade` (checksum check, atomic swap) and restarts the same command with the same port, `--db-path` and `--asset-dir`. If threads are running, it asks first because the restart stops them.
- With **Automatic**, server mode off and no service manager, the console restarts itself after 10 minutes idle. In [server mode](/server-mode/) it never restarts itself and shows the card.
- Under launchd, systemd or pm2, the console exits with code 0 after installing and expects the manager to restart it (`KeepAlive`, `Restart=always`, or pm2's default). 0 detects these from the environment; set `ZERO_SUPERVISED=1` or `0` to override.

Only the browser console can start an update; attached engines and tools are refused. One update runs at a time. The card offers a button only when it can work:

- Docker: run `docker pull ghcr.io/0sec-labs/0security:latest`, then recreate the container.
- Source checkout: `git pull` and rebuild.
- npm install: move to the standalone binary.
- Read-only folder or Windows: the card shows `0security config doctor upgrade`.

## Execution boundary

The default shell executor runs on your host. It is not a firewall, container or VM. Use a disposable environment for untrusted code and targets.

## Cost estimates

0 shows estimated model cost on each thread, priced from a bundled rate table (input, output, cached-input and cache-write tokens). An unknown model price is unknown, not zero. Provider and infrastructure costs are yours; set a spending limit with your provider.

- Gateway prices can differ from direct-provider prices, even for the same model name.
- Subscription routes (ChatGPT Codex, coding plans) have their own allowances; token-dollar estimates do not show remaining quota.
- Failed or cancelled requests can use provider capacity without usage reaching the CLI. Check your provider invoice.

## Security model

0 runs as you, with bash: the agent can do what you can do in a terminal. Your defences are approvals, the sandbox when you use one, and the controls below for third-party code and text (extensions, MCP servers, skills). Setup is in [Extensions](/extensions/).

### Extensions and MCP

- Commit pins: a git extension is fetched without running anything and pinned to a full 40-character commit; branches, tags and short SHAs are refused. The installed folder is hashed, and the extension is blocked until re-reviewed if it changes. Local folders are pinned by content hash.
- Install prompt: shows `repo @ commit`, licence, file list, hidden-Unicode flags and capabilities (scripts, MCP servers with command or URL and variable names, services called with hosts and read or write). Your click echoes the commit and the server checks it installs the revision you saw. Only you can approve; installs requested by a thread or without a terminal are refused. The audit log records `extension.install` with commit and capabilities.
- Updates prompt again: any change, even one new script, shows the folder diff and a capability delta. Third-party extensions never update silently; built-ins update with the binary.
- Per-tool MCP pins: on first connect you approve a server's tools. 0 stores a sha256 of each tool's name, description, input schema and annotations and blocks the whole server if any tool changes, is added or removed, until you approve again. MCP servers start only when the model first loads them, run through `beforeCommand` (your approvals), and their output is labelled untrusted and capped. See [MCP servers in extensions](/extensions/#servers-bundled-in-an-extension).
- Environment allowlist: a process gets a scrubbed environment plus only the variable names the extension declared and you approved. Provider keys are never passed unless declared and shown in the prompt. Loader variables (`LD_PRELOAD`, `DYLD_*`, `NODE_OPTIONS`) are always rejected. A connection token reaches only a declared variable.
- Sandbox: an extension with a `sandbox` block runs scripts and MCP servers with no network, no access to your home folder and writes only to a scratch folder, unless it declared more and you approved it. `ZERO_SANDBOX=require` applies this to every extension. See [Sandboxing](/extensions/#sandboxing).
- Repo config is a suggestion: a repository's `.0/` or `.claude/` files cannot install or enable anything.
- Network: remote MCP servers need https (plain http only to loopback). Hosts resolving to private, loopback, link-local or metadata addresses are refused; redirects are not followed.

Skills from GitHub get a pinned snapshot, a preview and an explicit click. See [Skills](/skills/#adding-skills-from-github).

#### Residual risk

- An approved extension or MCP server without a sandbox can read your files, use your network and run programs as your user. Approval is informed consent, not isolation, and the OS sandbox is not a container. Use a Computer or SmolVM when you need isolation.
- A commit pin shows you got the code you reviewed, not that it is safe. Review the repository, not only the manifest.
- Extensions have no signatures or publisher identity. A catalog entry marked verified means 0 curated it and pinned its commit.
- An MCP server sees what the agent sends it. Its tool names, descriptions and results can contain prompt injection.

### Who can approve

Approval routes work only from the browser. Agent callers get `403 browser_only`, so an agent cannot add or approve its own tools. In team mode, only the workspace owner can use them (`403 owner_required`).

Report problems through the [security policy](https://github.com/0sec-labs/0security/blob/main/.github/SECURITY.md).
