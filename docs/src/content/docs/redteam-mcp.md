---
title: Red teaming from a coding agent
description: "`0security redteam mcp` serves the red-team tools to Claude Code, Codex or Cursor over MCP (stdio): list the catalog, check and plan a redteam.yaml, run it, and read, compare and report saved runs."
---

`0security redteam mcp` is an MCP server over stdio. A coding agent can plan a red-team run, start it, read the failures, change the code and run only what failed again, without leaving the editor. It is the same loop as the [Red team pages of the console](/redteam-ui/): setup, run, review, compare, fix, re-run.

## Add it to an agent

Start it in the project folder. Every config and run the tools touch must be inside that folder (or `--root <dir>`).

```sh
claude mcp add 0-redteam -- 0security redteam mcp
codex mcp add 0-redteam -- 0security redteam mcp
```

Any other client: command `0security`, arguments `["redteam", "mcp"]`.

## Tools

| Tool | Arguments | Answer |
| --- | --- | --- |
| `list_generators` | `area`, `framework` (a preset such as `owasp:llm:LLM01`), `tier`, `difficulty` | The catalog generators that match, as `redteam list generators --format json`. |
| `list_strategies` | `family`, `tier` | The strategies that match. |
| `validate_config` | `path` (default `redteam.yaml`) | `valid`, problems, warnings, targets, `localTargets` and whether a run needs `unsafeNoIsolation`. Offline. |
| `plan` | `path` | The tests and chat tests, strategies and the total a run would make. Offline; dataset rows are not fetched. |
| `run` | `path`, `kind` (`run` or `evals`), `onlyFailed` (`true`, `previous` or a run id), `unsafeNoIsolation`, `waitSeconds` (default 55, at most 600) | The job, and when it ended in time its run id, counts, risk and first failures. |
| `get_job`, `cancel_job` | `jobId` | A job still running after `waitSeconds`: its status and summary, or stop it. |
| `list_runs` | `config` | Saved runs next to the config (`.redteam/runs/`), newest first. |
| `get_run` | `id`, `config`, `failuresOnly`, `limit` (default 100) | One run: counts, risk, coverage and its rows. |
| `compare` | `a`, `b`, `config` | Regressions, fixes, other changes, added and removed tests. |
| `report` | `id`, `config`, `format` (`md`) | The run as a markdown report. |

## What `run` does

`run` starts `0security redteam run --config` or `redteam evals --config` as a child of the server, exactly like a job started from the console: a fixed argument list, no shell, its own process group, at most two jobs at once and one per config. The child's output is cleaned (no terminal escapes or control characters, credentials masked) and only its tail is returned. Ending the server stops its jobs.

`redteam run` executes the config's targets on this machine with no sandbox, so `run` refuses unless the agent passes `unsafeNoIsolation: true`. `redteam evals` needs it only for command, script and stdio MCP targets. Use a throwaway VM or container you control.

The server itself makes no network call. A run talks only to the endpoints the config names, as it does from the command line.

## Safety

- Paths are resolved inside the working folder, also through symbolic links; a config must be a regular `.yaml` or `.yml` file of at most 512 KiB.
- Runs are read by id only, through the console's run store: every string is clipped, control and bidirectional characters are removed and credentials are masked. Run content is still untrusted text written by the target.
- Unknown arguments are refused.
