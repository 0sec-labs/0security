---
title: Chats
description: Run a job in the browser app, from the terminal or headless.
---

Use a chat to work through a code review or finding. In the CLI, a saved chat is a thread.

## Start the app

Run this command to open the local app in your browser. You don’t need an account.

```bash
0
```

The app listens on `127.0.0.1:48123` by default. Pass `--port 0` to use a free port or `--no-open` to skip opening the browser. For `--host`, `--db-path`, and `--ready-json`, see [Commands](/commands/).

## Run a thread

1. In **Code Security**, select **New chat**. Pick a folder if the job involves local files.
2. Choose a model under the composer. If the list is empty, see [Models](/models/).
3. Describe the job, for example "Review this repo for auth bypasses and verify anything you find".

Findings land in **Findings**. Press `?` for shortcuts. A message sent while the agent works is queued; **Send now** interrupts and **Stop response** stops it.

### Slash commands

Type `/` for a menu. Most entries mirror a CLI command (`/threads`, `/findings`, `/fix`, `/scan <folder>`, `/sentinels`, `/computers`, `/models`, `/skills`, `/config`, `/doctor`); anything that changes or deletes asks first. Chat-only: `/help`, `/status`, `/tools`, `/explain`, `/feedback`, `/shortcuts`, `/usage`.

### Approvals and instructions

A thread runs shell commands as your user in the chosen folder; an optional sandbox limits it. **Settings → Helpers → Ask before running commands** (off by default) asks you first. See [Configuration](/configuration/#ask-before-running-commands).

`web_search` sends the model-written query to Parallel's hosted search (DuckDuckGo as fallback). `ZERO_WEB_SEARCH_PROVIDER=keenable` switches provider; `ZERO_FEATURE_WEB_SEARCH=0` turns it off.

0 never loads `AGENTS.md` or `CLAUDE.md` from a target repository, because the target's author controls that text. Put your own under **Settings → Instructions**: `~/.0/AGENTS.md` plus one file per folder, up to 32,000 characters each.

### Saved threads

Find a chat with **Search anything** (⌘K or Ctrl+K). Its saved link at `/chats/saved/<id>` opens any live session. If the session has ended, send a message to resume the chat.

Set idle archiving under **Settings → Conversations**. Choose off, 7, 14, 30 or 90 days. Projects can lower the following helper limits.

| Limit | Default | Environment override |
| --- | --- | --- |
| Concurrent helpers | 32 | `ZERO_SUBAGENT_CONCURRENCY` |
| Nesting depth | 8 | `ZERO_SUBAGENT_MAX_DEPTH` |
| Helpers per call | 1024 | `ZERO_SUBAGENT_MAX_FANOUT` |

## Control threads from the terminal

```bash
id=$(0security threads start "Map the login flow" --folder ~/code/app)
0security threads stop "$id"
0security threads send "$id" --retry
0security threads list "$id" --rename "Login flow"
0security threads list "$id" --export --format md -o login-flow.md
0security threads list "$id" --delete --yes
```

`start` also takes `--model`, `--effort minimal|low|medium|high|xhigh`, `--skill <id>`, `--title`, `--cost-ceiling <usd>` (stops the thread at that estimated spend) and `--computer <id>`. `list --saved` lists retained snapshots, and `0security threads show <id>` prints a thread's status, last reply, usage and cost.

`--wait` (on `start`, `send` and `show`) blocks until the turn ends, prints only the reply, and exits 1 on error. These commands need a running app, or `0security --headless`.

## Run a prompt headless

```bash
0security -p "Review the selected folder" --format json
printf '%s' 'Summarize the open findings' | 0security -p
```

`--approvals ask` refuses effectful tools, since a headless run cannot answer. Resume with `--resume <id>` or `--continue`. Tasks needing a human decision cannot finish headless. See [Commands](/commands/) for all options.

On a server or in CI, serve the API only:

```bash
0security --headless --ready-json
```

Call it with `0security api`. Pass the token through an environment variable (`--engine-token-env ZERO_AGENT_TOKEN`), never on the command line.

## Related

- [Skills](/skills/): a skill can declare a check that a thread cannot claim Verified without. See [Findings](/findings/#verified-and-not-verified).
- [Automations](/sentinels/) run reviews on a schedule or when a pull request changes.
- [Computers](/computers/): tools run on the host of the computer you use; your model endpoint can still be remote.
