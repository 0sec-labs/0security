---
title: Threads
description: Run a job in the browser app, from the terminal or headless.
---

A thread is a conversation with the agent: describe a job and it plans, runs tools and records findings. Threads are saved.

## Start the app

```bash
0
```

Starts the browser app locally and opens it. No account needed.

| Flag | Default | Effect |
| --- | --- | --- |
| `--port <port>` | `48123` | Port to bind. `0` picks a free loopback port. |
| `--host <host>` | `127.0.0.1` | Loopback address to bind. |
| `--no-open` | | Do not open a browser. |
| `--db-path <path>` | local store | SQLite database for findings and runs. |
| `--ready-json` | | Print the bound URL as JSON, for scripts. |

## Run a thread

1. Press **New thread** and pick a folder if the job involves code.
2. Choose a model under the composer. If the list is empty, connect a provider first. See [Models](/models/).
3. Describe the job, for example "Review this repo for auth bypasses and verify anything you find".
4. Watch tool activity in the transcript. Findings land in **Findings**.

Press `?` outside a text field for keyboard shortcuts. The composer takes image or text attachments, a thinking effort for models that support it, and slash commands.

A message sent while the agent works is queued until the response ends. **Send now** interrupts; **Stop response** stops the agent. A dropped model connection resumes from the last completed tool result.

### Slash commands

Type `/` for a menu. Each entry mirrors a CLI command, and anything that changes or deletes asks first.

| Slash command | CLI |
| --- | --- |
| `/threads start`, `/threads list`, `/threads export` | `0security threads start`, `0security threads list`, `0security threads list <id> --export` |
| `/findings list`, `/fix [finding-id]` | `0security findings list`, `0security threads start` |
| `/scan <folder>` | `0security scan <folder>`; in chat it scans in this thread instead of a new one |
| `/sentinels list`, `/sentinels create` | `0security sentinels list`, `0security sentinels set --create` |
| `/computers list`, `/models list`, `/skills list` | the same words after `0security` |
| `/config get`, `/doctor` | `0security config get`, `0security config doctor` |

Chat-only: `/help`, `/status`, `/tools`, `/explain [topic]`, `/feedback <message>`, `/shortcuts`, `/usage`.

### Approvals and instructions

A thread has shell access and runs commands as your user in the chosen folder; an optional sandbox limits it. **Settings → Helpers → Ask before running commands** puts each command or change to you first. It is off by default. See [Configuration](/configuration/#ask-before-running-commands).

`web_search` sends the model-written query to Parallel's hosted search (DuckDuckGo as fallback) and needs no key; `ZERO_WEB_SEARCH_PROVIDER=keenable` opts into Keenable instead. Results are links and snippets, not proof a page was read. Set `ZERO_FEATURE_WEB_SEARCH=0` to turn it off.

0 never loads `AGENTS.md` or `CLAUDE.md` from inside a target repository, because the target's author controls that text. Put your own instructions under **Settings → Instructions**: a global `~/.0/AGENTS.md` and one file per folder, each up to 32,000 characters.

### Saved threads

A saved thread opens read-only at `/chats/saved/<id>` and resumes when you send a message. Search with ⌘K; it matches message text and titles, not tool payloads or private reasoning.

**Settings → Threads** sets title instructions, idle archiving (off, 7, 14, 30 or 90 days) and helper limits:

| Limit | Range | Default | Environment override |
| --- | --- | --- | --- |
| Concurrent helpers | 1-128 | 32 | `ZERO_SUBAGENT_CONCURRENCY` |
| Nesting depth | 1-16 | 8 | `ZERO_SUBAGENT_MAX_DEPTH` |
| Helpers per call | 1-4096 | 1024 | `ZERO_SUBAGENT_MAX_FANOUT` |

A project may only lower these.

## Control threads from the terminal

```bash
id=$(0security threads start "Map the login flow" --folder ~/code/app)
0security threads list "$id" --set --effort high
0security threads stop "$id"
0security threads send "$id" --retry
0security threads list "$id" --rename "Login flow"
0security threads list "$id" --export --format md -o login-flow.md
0security threads list "$id" --delete --yes
```

`threads start` creates the thread, runs one turn and prints its ID. Add `--force` to `stop` if owned execution does not drain.

`--wait` (also on `threads send <id>` and `threads show <id>`) blocks until the turn ends, prints only the reply on stdout and the ID, tokens and cost on stderr, and exits 1 if the turn errored.

These commands need a running app. Without one they print `No console running. Start one with: 0security --headless (or pass --engine-url or --computer).` and exit non-zero.

## Run a prompt headless

```bash
0security -p "Review the selected folder"
0security -p "Summarize the open findings" --format json
printf '%s' 'Summarize the selected findings' | 0security -p
```

| Option | Effect |
| --- | --- |
| `--format <text\|json\|ndjson>` | Output format. Default `text`. |
| `-m, --model <id>` | Model to use. |
| `--approvals <ask\|auto>` | With `ask`, a headless run cannot answer, so effectful tools are refused. Default `auto`, or your `approvals` setting. |
| `--finding <id>`, `--finding-intent <intent>` | Focus on one saved finding: `investigate`, `verify`, `draft_fix` or `impact`. |
| `--resume <id>`, `--continue` | Continue a saved thread by ID or prefix, or the most recent one (`-r <id>`, `-c`). |

A task that needs a human decision cannot finish headless; open it in the browser. `--chat <id>` continues a live thread: it keeps its own model (`--model` is rejected) and reports pending decisions without approving them.

On a server or in CI, serve the API only:

```bash
0security --headless --ready-json
```

Drive a running app from scripts with `0security api`, which calls the backend HTTP API with the normal authentication and approval checks. Keep the token in an environment variable (`--engine-token-env ZERO_AGENT_TOKEN`), never on the command line.

## Skills and Sentinels

- CLI commands are built in, not skills. A skill is a `SKILL.md` folder a thread loads when needed. See [Skills](/skills/).
- A Sentinel is a standing thread that wakes on a schedule or a pull request. See [Sentinels](/sentinels/).
- A skill can declare a check the engine runs itself, so a thread cannot claim Verified without it. See [Findings](/findings/#verified-and-not-verified).

## Limits

- Tools run on the host of the computer you use. Your model endpoint can still be remote.
- A provider connection does not authorize a target.
- A source build serves the app from built assets. Rebuild after you change source.

## Next

- [Models](/models/): connect a provider and pick models per role.
- [Findings](/findings/): triage what a thread found.
- [Computers](/computers/): run threads on another machine.
