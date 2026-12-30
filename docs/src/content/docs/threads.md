---
title: Conversations
description: Start a conversation in the browser or manage it as a thread in the CLI.
---

## Start the app

Open the local console without an account.

```bash
0
```

Open `127.0.0.1:48123`. See [startup options](/commands/) for host and port settings.

<a id="run-a-thread"></a>

## Start a conversation

1. Open **Code Security → New chat**. Select a folder for local work.
2. Choose a [model](/models/) and describe your task.

Review **Findings**. Messages queue during runs. Interrupt with **Send now** or **Stop response**. Press `?` for shortcuts.

### Slash commands

Type `/` for commands like `/findings`, `/status` and `/help`. Data changes require confirmation.

### Approvals and instructions

Commands run as your user. Limit access with a sandbox or [enable approvals](/configuration/#ask-before-running-commands) under **Settings → Helpers → Ask before running commands** (default off).

Web search sends model queries to Parallel or DuckDuckGo. Disable with `ZERO_FEATURE_WEB_SEARCH=0`.

Under **Settings → Instructions**, use `~/.0/AGENTS.md` and one file per folder (32,000 characters each). Target `AGENTS.md` and `CLAUDE.md` files are ignored.

<a id="saved-threads"></a>

### Saved conversations

Search with ⌘K or Ctrl+K. `/chats/saved/<id>` opens the session. Send a message to resume.

Set idle archiving under **Settings → Conversations**.

## Control threads from the terminal

Start the app or run `0security --headless` before using these commands.

```bash
id=$(0security threads start "Map the login flow" --folder ~/code/app)
0security threads stop "$id"
0security threads send "$id" --retry
0security threads list "$id" --rename "Login flow"
0security threads list "$id" --export --format md -o login-flow.md
0security threads list "$id" --delete --yes
```

Check cost and status with `0security threads show <id>`. Add `--wait` for the reply. See [thread commands](/commands/#threads).

## Run a prompt headless

```bash
0security -p "Review the selected folder" --format json
printf '%s' 'Summarize the open findings' | 0security -p
```

Headless `--approvals ask` blocks tools requiring confirmation. Resume with `--resume <id>` or `--continue`. See [Commands](/commands/).

On a server or in CI, serve the API only:

```bash
0security --headless --ready-json
```

Call `0security api` with `--engine-token-env ZERO_AGENT_TOKEN`. Never pass raw tokens on the command line.

## Related

- [Skills](/skills/) can require checks for [Verified](/finding-evidence/#verified-and-not-verified) status.
- [Schedule reviews](/sentinels/) or [choose an environment](/environments/).
