---
title: Conversations
description: Run a job in the browser app, from the terminal or headless.
---

Review code or investigate a finding in a conversation. You can reopen it in the browser or manage it as a thread in the CLI.

## Start the app

Open the local app in your browser. You don’t need an account.

```bash
0
```

The app listens on `127.0.0.1:48123`. Pass `--port 0` to choose a free port or `--no-open` to start the app without opening a browser. See [Commands](/commands/) for `--host`, `--db-path`, and `--ready-json`.

<a id="run-a-thread"></a>

## Start a conversation

1. In **Code Security**, select **New chat**. Pick a folder if the job involves local files.
2. Choose a model under the composer. If the list is empty, see [Models](/models/).
3. Describe the job, for example "Review this repo for auth bypasses and verify anything you find".

Open **Findings** to review the results. Messages you send during a run wait in the queue. Use **Send now** to interrupt with a message or **Stop response** to stop the current response. Press `?` for shortcuts.

### Slash commands

Type `/` for a menu. Most entries mirror a CLI command (`/threads`, `/findings`, `/fix`, `/scan <folder>`, `/sentinels`, `/computers`, `/models`, `/skills`, `/config`, `/doctor`); anything that changes or deletes asks first. Conversation only: `/help`, `/status`, `/tools`, `/explain`, `/feedback`, `/shortcuts`, `/usage`.

### Approvals and instructions

The agent runs shell commands as your user in the chosen folder; an optional sandbox limits it. **Settings → Helpers → Ask before running commands** (off by default) asks you first. See [Configuration](/configuration/#ask-before-running-commands).

`web_search` sends the model-written query to Parallel's hosted search (DuckDuckGo as fallback). `ZERO_WEB_SEARCH_PROVIDER=keenable` switches provider; `ZERO_FEATURE_WEB_SEARCH=0` turns it off.

0 never loads `AGENTS.md` or `CLAUDE.md` from a target repository, because the target's author controls that text. Put your own under **Settings → Instructions**: `~/.0/AGENTS.md` plus one file per folder, up to 32,000 characters each.

<a id="saved-threads"></a>

### Saved conversations

Open **Search anything** (⌘K or Ctrl+K) to find a conversation. The saved link `/chats/saved/<id>` opens the live session when one exists. If it ended, send a message to resume it.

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
