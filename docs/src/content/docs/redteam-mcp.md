---
title: Red teaming from a coding agent
description: Connect Claude Code, Codex or Cursor to the local red-team MCP server over stdio or authenticated HTTP.
---

Run the [console workflow](/redteam-ui/) from your editor with `0security redteam mcp`.

## Add it to an agent

Start in the project folder or set `--root <dir>`.

```sh
claude mcp add 0-redteam -- 0security redteam mcp
codex mcp add 0-redteam -- 0security redteam mcp
```

Any other client: command `0security`, arguments `["redteam", "mcp"]`.

### Over HTTP

Use Streamable HTTP for clients that cannot launch processes.

```sh
export ZERO_REDTEAM_MCP_TOKEN=$(openssl rand -hex 24)
0security redteam mcp --transport http --port 3100
claude mcp add --transport http 0-redteam http://127.0.0.1:3100/mcp --header "Authorization: Bearer $ZERO_REDTEAM_MCP_TOKEN"
```

- Use `127.0.0.1` and `/mcp`. Set `--port 0` for an available port. Check stderr for the address.
- Set `ZERO_REDTEAM_MCP_TOKEN` (16+ characters). Each JSON-RPC POST requires `Authorization: Bearer <token>` and `Content-Type: application/json`. Host and any Origin must be local.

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
| `run_evals` | `path`, `target`, `filterPattern` (a case id pattern), `onlyFailed`, `unsafeNoIsolation`, `waitSeconds` | Like `run` with `kind: evals`, for one target or the cases that match. |
| `test_target` | `path`, `target` (default: the first that is not an agent), `prompt` (default: a short greeting), `timeoutSeconds`, `unsafeNoIsolation` | Sends one prompt to the target and returns its reply (masked and clipped), the model, usage and latency, or the error. |
| `run_assertion` | `output`, `assertion` (as in a case's `assert:` list), `prompt`, `vars`, `latencyMs`, `costUsd`, `path` | `pass`, `fail` or `inconclusive` with the reason and score. Model-graded checks use the judge of the config named by `path`; without one they are inconclusive. |
| `generate_cases` | `path`, `prompt` (an evals prompt id), `count` (default 5, at most 20), `instructions` | Draft cases for the prompt's variables, written by the config's `generation:` model. Nothing is written to the config. |
| `redteam_generate` | `manifest` (`tools`, `sources`), `generators`, `framework`, `area`, `difficulty`, `strategy`, `canary` | Prompt-injection scenarios for an agent's tools from the open catalog, as `redteam generate --offline --format json`. |

## What `run` does

`run` starts `0security redteam run --config` or `redteam evals --config`. Two jobs can run concurrently, one per config. Shutdown stops both.

Check sandbox availability before starting local targets. Use `unsafeNoIsolation: true` only in a disposable VM or container you control.

Review configured endpoints and hosted generation before running.

## Testing a target, an assertion, and drafting cases

- Use `run` for agent and script targets. Command and stdio MCP tests start local processes.
- Use `run_evals` for script assertions. Model checks require configured endpoints.
- Review `generate_cases` drafts before saving. Only `redteam_generate` guarantees offline generation.

## Safety

- Paths are resolved inside the working folder, also through symbolic links; a config must be a regular `.yaml` or `.yml` file of at most 512 KiB.
- Stored runs are masked and clipped. Treat target output as untrusted.
- Unknown arguments are refused.
