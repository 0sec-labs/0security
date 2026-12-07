---
title: Use 0 from Claude Code or Codex
description: Drive 0 from another coding agent through its shell. There is no MCP server to install.
---

The other agent runs `0security` in a shell and reads the output. There is no MCP server; to connect 0 to others, see [Extensions](/extensions/#mcp-servers).

## Scan

```bash
0security scan . --format json -o scan.json
```

`--diff origin/main` scans only the branch's changes. See [scan](/commands/#scan).

## Findings

```bash
0security findings list --severity high --format json
0security findings show <id>
0security findings update <id> --status false-positive --reason "not reachable from outside"
```

`--status` takes `accepted`, `suppressed`, `open` or `false-positive`. `false-positive` and `accepted` need `--reason`; `accepted` also needs `--expires <date|90d>`.

## Ask or run a job

```bash
0security -p "Review ./app for injection bugs"
0security threads start "Map the login flow" --wait
```

`-p` prints only the answer; `--format json` or `ndjson` structures it.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | Finding at or above `--fail-on`, failed scan, or refused model batch. |
| 2 | Usage error. |
| 3 | Partial: stopped early (budget, batch ceiling, time limit). `--resume` continues; `--allow-partial` avoids it. |

## Tell the agent

Add to `AGENTS.md` or `CLAUDE.md`:

```markdown
For security review, run `0security scan . --format json -o scan.json`.
```

Use a folder you trust: 0 applies its own approvals and sandbox, not the other agent's.

Hosts without a shell cannot use 0 this way: [open an issue](https://github.com/0sec-labs/0security/issues).
