---
title: Use 0 from Claude Code or Codex
description: Run 0security commands from a coding agent with shell access.
---

Use Claude Code or Codex with shell access. [MCP connections](/extensions/#mcp-servers) are optional.

## Scan

```bash
0security scan . --format json -o scan.json
```

`--diff origin/main` scans only the branch's changes. See [scan](/commands/#scan).

## Findings

Review evidence before changing status.

```bash
0security findings list --severity high --format json
0security findings show <id>
0security findings update <id> --status false-positive --reason "not reachable from outside"
```

`--status` accepts `open`, `suppressed`, `false-positive` or `accepted`. The last two require `--reason`. Acceptance also requires `--expires <date|90d>`.

## Ask or run a job

```bash
0security -p "Review ./app for injection bugs"
0security threads start "Map the login flow" --wait
```

Use `--format json` or `ndjson` for structured answers.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | Finding at or above `--fail-on`, failed scan, or refused model batch. |
| 2 | Usage error. |
| 3 | Partial scan. Continue with `--resume` or accept with `--allow-partial`. |

## Tell the agent

Add to `AGENTS.md` or `CLAUDE.md`:

```markdown
For security review, run `0security scan . --format json -o scan.json`.
```

Choose a trusted folder. 0 uses its own approvals and sandbox.

Hosts without a shell cannot use 0 this way: [open an issue](https://github.com/0sec-labs/0security/issues).
