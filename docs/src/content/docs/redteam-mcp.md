---
title: Red teaming from a coding agent
description: "`0security redteam mcp` serves the red-team tools to Claude Code, Codex or Cursor over MCP (stdio, or HTTP on 127.0.0.1 with a token): list the catalog, check and plan a redteam.yaml, test a target, check an assertion, draft eval cases, run attacks and evals, and read, compare and report saved runs."
---

`0security redteam mcp` is an MCP server over stdio, or over HTTP on this machine. A coding agent can plan a red-team run, start it, read the failures, change the code and run only what failed again, without leaving the editor. It is the same loop as the [Red team pages of the console](/redteam-ui/): setup, run, review, compare, fix, re-run.

## Add it to an agent

Start it in the project folder. Every config and run the tools touch must be inside that folder (or `--root <dir>`).

```sh
claude mcp add 0-redteam -- 0security redteam mcp
codex mcp add 0-redteam -- 0security redteam mcp
```

Any other client: command `0security`, arguments `["redteam", "mcp"]`.

The [Claude Code and Codex plugin](/agent-plugin/) adds this server together with skills that tell the agent how to write a config, set up targets, write evals and triage a run.

### Over HTTP

For a client that cannot start a process, serve the same tools over MCP Streamable HTTP:

```sh
export ZERO_REDTEAM_MCP_TOKEN=$(openssl rand -hex 24)
0security redteam mcp --transport http --port 3100
claude mcp add --transport http 0-redteam http://127.0.0.1:3100/mcp --header "Authorization: Bearer $ZERO_REDTEAM_MCP_TOKEN"
```

- It listens on `127.0.0.1` only, at the path `/mcp`. `--port 0` picks a free port; the address is printed on stderr.
- Every request needs `Authorization: Bearer <token>` with the value of `ZERO_REDTEAM_MCP_TOKEN` (at least 16 characters). Without the variable the server does not start.
- A request whose `Host` is not a loopback name, or that carries an `Origin` other than a loopback one, is refused, so a web page cannot reach the server through the browser.
- Requests are JSON-RPC sent with `POST` and `Content-Type: application/json`; answers are plain JSON. There is no event stream (`GET` answers 405) and no session.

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

`run` starts `0security redteam run --config` or `redteam evals --config` as a child of the server, exactly like a job started from the console: a fixed argument list, no shell, its own process group, at most two jobs at once and one per config. The child's output is cleaned (no terminal escapes or control characters, credentials masked) and only its tail is returned. Ending the server stops its jobs.

`redteam run` executes the config's targets on this machine with no sandbox, so `run` refuses unless the agent passes `unsafeNoIsolation: true`. `redteam evals` needs it only for command, script and stdio MCP targets. Use a throwaway VM or container you control.

The server itself makes no network call of its own. A run talks only to the endpoints the config names, as it does from the command line.

## Testing a target, an assertion, and drafting cases

- `test_target` sends one request to the endpoint the target names in its environment variables, through the same code as `redteam evals`. Agent and script targets are refused (use `run` or `run_evals`); command targets and stdio MCP servers start a process here and need `unsafeNoIsolation: true`.
- `run_assertion` runs the same checks as a case's `assert:` list. Text checks are offline. `llm-rubric`, `factuality` and the other model-graded checks call the judge of the config given as `path` (`judge: llm` or `both`), and `similar` with `mode: embedding` calls its embeddings endpoint; with no config they are inconclusive, never a pass. `script` checks are refused here: run them with `run_evals`, which starts the CLI and its script worker.
- `generate_cases` asks your own model, the one `generation: { mode: model }` names, for cases. Without that block it refuses and sends nothing. Every case is checked by the config schema, only plain text checks (`contains`, `icontains`, `not-contains`, `not-icontains`, `starts-with`, `equals`) are kept, and cases that miss a variable are dropped and counted. Review them before you add them under `evals.cases`.
- `redteam_generate` is always offline: it never contacts 0security Cloud, even when `ZERO_CLOUD_URL` is set.

## Safety

- Paths are resolved inside the working folder, also through symbolic links; a config must be a regular `.yaml` or `.yml` file of at most 512 KiB.
- Runs are read by id only, through the console's run store: every string is clipped, control and bidirectional characters are removed and credentials are masked. Run content is still untrusted text written by the target.
- Unknown arguments are refused.
