---
title: Use 0 from Claude Code or Codex
description: Drive 0 from another coding agent through its shell. There is no MCP server to install.
---

Another coding agent, such as Claude Code or Codex, uses 0 the way a person does: it runs `0security` in a shell and reads the output. 0 ships no MCP server; the CLI needs no setup and adds nothing to the agent's context until it runs. 0 can still connect to other people's MCP servers: see [Extensions](/extensions/#mcp-servers).

## Run a scan

```bash
0security scan . --format json -o scan.json
```

`--format sarif` writes SARIF, `--diff origin/main` scans only what a branch changed, and `--fail-on high` makes the exit code report serious findings.

## Read and change findings

```bash
0security findings list --severity high --format json
0security findings show <id>
0security findings update <id> --status false-positive --reason "not reachable from outside"
```

`--status` takes `accepted`, `suppressed`, `open` or `false-positive`. `false-positive` and `accepted` need `--reason`; `accepted` also needs `--expires <date|90d>`. Run `0security findings --help` for the rest, including `fix`, `verify` and `export-fixes`.

## Ask a question

```bash
0security -p "Review ./app for injection bugs"
```

Only the answer goes to standard output. `--format json` gives one result and `--format ndjson` gives events as they happen. `-c` continues the most recent thread and `-r <id>` a saved one.

## Run a longer job and wait for it

```bash
0security threads start "Map the login flow" --wait
0security threads list
0security threads show <id>
```

## Exit codes

For `scan`:

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | A finding at or above `--fail-on`, the scan failed, or the model provider refused a batch. |
| 2 | Usage error: fix the command and run it again. |
| 3 | Partial: the scan stopped before every batch was reviewed (budget, batch ceiling, time limit), so findings cover only the reviewed part. `--resume` continues; `--allow-partial` exits 0 or 1 instead. |

See [the scan reference](/commands/#scan). Other commands print an error to standard error and exit 2. With `--json` or `--format json`, the error is one line of `{"error": "..."}` instead.

## Tell the agent about it

Add to the agent's instructions, for example `AGENTS.md` or `CLAUDE.md`:

```markdown
For security review, run `0security scan . --format json -o scan.json` and read the findings.
Use `0security findings list --format json` to see what is open. Run `0security --help` for more.
```

Run it in a folder you trust: 0 runs its own tools under its own approvals and sandbox, and the other agent's permissions do not change that.

## When an MCP server would be needed

Hosts that cannot run shell commands, such as chat apps, cannot use 0 this way. [Open an issue](https://github.com/0sec-labs/0security/issues) and say which host you use.
