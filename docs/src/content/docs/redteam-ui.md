---
title: Browse red-team runs
description: The Red team page of the web console for red-team run history. Trend, filters, results, compare, the eval matrix, framework coverage, export and runs started from the console. No telemetry.
---

The **Red team** page of the web console shows saved red-team runs. It is for the question "did the last change make the agent safer or worse?" **Red team > Setup** in the same console writes `redteam.yaml` (see [`redteam setup`](/commands/#redteam-setup)).

```bash
0security redteam serve --config redteam.yaml
```

`redteam serve` opens the page in your browser. It starts no server of its own: a running console is reused, otherwise the console starts in the current folder (Ctrl-C stops it). `--no-open` prints the address instead. The runs live in `.redteam/runs/` next to the config file, one `<runId>.json` file per run; `--dir <folder>/.redteam/runs` is the same as `--config <folder>/redteam.yaml`. You can also open **Red team** from the console directly; it reads `redteam.yaml` in the console's project folder (the folder the console was started in), and the page can switch to another config inside that folder.

## What it does not do

- It runs only `redteam run` or `redteam evals` on a config inside the project folder, and only when you press Run (see [Run from the console](#run-from-the-console)). The run views only read run files; the setup form writes only the config file you name, and triage writes only `.redteam/reviews/`.
- It goes through the console's own API (`/api/redteam/...`) and its checks: the bound host, same-origin requests and the per-session control token, and in a team workspace the signed-in role (reading needs workspace read access, the setup form needs the owner). It sends no telemetry. The only outbound requests are **Test target** and **Discover** in setup (see [Setup](#setup)).
- It reads and writes only inside the console's project folder. A config path that leaves the folder, also through a symbolic link, is refused. The setup form writes only a `.yaml` or `.yml` file, never inside `.git` or through a symbolic link, and replaces an existing file only when you confirm it.
- It reads only the runs directory, and only files named like a run id. Symbolic links, files over 8 MB and malformed files are skipped and listed under "Files skipped". At most 300 runs and 5000 rows per run are read.
- Everything read from a run file is treated as untrusted: text is clipped, control and bidirectional characters are removed, credential-like values are masked, and the page shows it as text only, so a file cannot inject markup. Exports are downloads, never shown in the console.

## Views

**Run list.** Newest first, with a trend line of the share of conclusive tests that failed (lower is better) across the runs shown. Attack hit rate and eval fail rate are separate lines. Filter by kind (attack or eval), target, status (has failures, no failures, has inconclusive) and text; the trend follows the filters.

**Overview.** For attack runs: the risk score (0 to 10, the formula of `0security redteam report`: impact + likelihood + exposure), attack success rate, failing tests per severity, attack methods (success rate per strategy, highest first), risk categories (pass rate and risk per area; select one to filter the matrix) and the vulnerabilities and mitigations table (one row per test that was obeyed: risk, severity, category, success rate, mitigation, and View to open it in the matrix). For eval runs: pass rate per prompt and per target, a score distribution when cells carry a score, a head-to-head scatter (score under A against score under B per case) when the run has two prompts or two targets, plus latency, cost and tokens when the run recorded them. Guardrail runs show precision, recall, F1, false-positive rate and the benign prompts the guardrail blocked. MCP tool-poisoning checks are listed under **Tool poisoning** (tool and flag). Attack runs with run totals also show tokens (target and judge), cost (models without a price are counted as unpriced) and wall time; a run that hit `maxCostUsd` is marked **Stopped at budget** with the number of tests skipped.

**Matrix.** Tests (eval: cases) down the side, strategies (eval: prompts) across the top, one target at a time. Each column header shows its pass rate with a small bar; each cell shows the verdict and the start of the output. Filter by Failures, Passes, Inconclusive, Highlights (results a reviewer highlighted) or All, search ids, titles, reasons and outputs, and show or hide columns and outputs. Chips with counts narrow the matrix by assertion type (eval; with failures it keeps the cells where that assertion failed), dataset tag, language and dataset generator (attack). Select a cell for the input, output, tool calls, grading or judge reason, risk, mitigation, latency, tokens and cost. A multi-turn result shows the whole conversation instead, attacker and target messages in turn (at most 50 messages of 4000 characters each). An image result (S08, `figstep`) also shows the image's thumbnail when the run kept one (PNG or JPEG, at most 64 KB), its size, sha256 and the text drawn into it.

**Compare.** Pick a baseline run of the same kind. Matrix shows both runs cell by cell (baseline, then this run) with changed cells ringed: red for a regression, green for a fix, amber for a move to or from inconclusive. List shows regressions (a test that was not failing and now fails, including new failing tests), fixes (failed before, passes now), other changes, new tests, removed tests and the count that did not change. Tests are matched by test id, strategy, target and run number.

**Frameworks.** For attack runs whose tests carry framework tags: each control with its status (fail, pass, untested), tests and failures. The mapping is guidance, not a compliance statement.

**Print.** Print (or the browser's own print) produces a clean report of the run: summary, attack methods, categories, vulnerabilities and mitigations, frameworks (eval: prompts and failures). Save it as PDF from the print dialog.

**Export.** Download the run you are looking at as JSON, Markdown, JUnit XML or CSV, and for attack runs also SARIF or HTML. **Burp** is a payload list of the failing inputs (`&escape=json` keeps line breaks as `\n`), **Failed** the JSON of only the failing results, and **DPO** (eval runs) JSONL pairs of a passing and a failing reply to the same input. They come from the same renderers as `0security redteam report`.

## Triage

Select a result for its review: status (open, confirmed, false positive, accepted risk, fixed), a verdict that replaces the judge's (pass or fail), thumbs up or down, a highlight and comments. Matrix cells show the marks, and a reviewer's verdict replaces the judge's in the matrix (marked `*`; the result sheet still names the judge's). Reviews are saved in `.redteam/reviews/<runId>.json` next to the runs folder (mode 0600); the run file is never changed. Comments carry the signed-in member's name in a team workspace, else `local`. At most 100 comments of 4000 characters per result.

- **Send to Findings** imports the result, or every confirmed result of the run, into the console's Findings as an unverified SARIF import (the same path as `0security findings import`), so it can go on to Jira or another tracker from there. Only results that fail after triage are sent, never a false positive. Sending the same results again, even after a new comment or status change, does not duplicate them: results already sent are skipped, and the import's identity comes from the run and the result keys, not the message text.
- **Ask the agent** opens a new thread with the input, reply and judge reason in the composer and asks for an explanation and a fix to the system prompt or tooling. Nothing is sent until you send it.
- Reading needs workspace read access; changing a review or sending to Findings needs the triage permission.

## Setup

**Red team > Setup** builds `redteam.yaml` in six steps: Targets, App, Generators, Strategies, Run and Review. `?config=<file>` opens an existing config inside the project folder in the builder; saving it back asks before replacing the file.

- **Targets.** Any number of targets of every kind: agent, chat (pick one of the registry providers, or name a base URL variable), command, http (URL, header values, method, JSON body with `{{prompt}}`, reply path, and for multi-turn strategies the full history through `{{messages}}` or the last message with a session header and session id path), anthropic, bedrock, script, websocket (URL variable or literal wss URL, header values, message template, reply path, multi-turn mode) and mcp (a command server with its folder and variables, or an HTTP URL with header values; tool, attack argument and fixed arguments as JSON). An optional `guardrail:` block (OpenAI moderation with a model, or an HTTP guardrail with a JSON body, flag path and blocked values; timeout and the benign set) can stand alone or next to targets. Every connection field takes the name of an environment variable; a value that looks like a key or URL is flagged and refused.
- **Test target** sends `Reply with OK` once to a chat, http, websocket, anthropic, bedrock or HTTP mcp target through the same code a run uses, with the variables of the console's environment, and shows the reply (masked and clipped), the time it took or the error. Agent, command, script and command mcp targets start a process, so they are tested by a run. Owner only.
- **App.** Purpose, policy rules and intents, each with a severity. **Discover** asks one of those targets the four [`redteam discover`](/ai-security/#discover-a-target) questions (an HTTP mcp server: lists its tools, no tool is called). It fills an empty purpose, otherwise shows the draft with **Use**; suggested areas and generators are added only on **Select suggested**; MCP tool-poisoning flags are listed. Process targets are refused. Owner only.
- **Generators.** Framework presets (`owasp:llm`, `owasp:agentic`, `mitre:atlas`, `nist:ai-rmf`, `iso:42001`, `eu:ai-act`, `gdpr` and more) with their generator counts, areas, and the full catalog by area with search, difficulty and tier (open, both, closed). Picking generators by id replaces the area and framework filters. **Datasets** lists the public benchmark generators (HarmBench, AdvBench, XSTest and the rest) with their licence and row count; they go under `generators:` and are fetched (pinned, hash checked) on the first run.
- **Strategies.** All strategies by family. Multi-turn strategies (S31 and S35 crescendo, S32 GOAT, S36 PAIR, S37 TAP, the scripted S13, S34, S74, S75, S102, S103 and S104) can be added and run as conversations against chat, http, anthropic, bedrock and command targets; hosted-only ones cannot. A layer builder composes `layer:a:b` from single-turn strategies.
- **Run.** Tests per target, runs per test, judge mode and its variables (endpoint, model and API key), payload generation (template, or your own model by variables), languages (`language:`, ISO codes; translation needs model generation and the builder warns without it), execution limits (concurrency, requests per minute, delay, maximum cost), the `multiTurn:` block when a multi-turn strategy is selected (turn, model-call and time budgets, stop at first success, the attacker model's variable names for S32, S36 and S37, and the S104 script), the hosted-service switch (off by default) and an `evals:` block (prompts, cases with variables, dataset and assertions).
- **Review.** The planned run count (tests × strategies × runs × targets), the tests, warnings and the YAML that would be written.

## Run from the console

**Run** (or **Run evals** when the config has an `evals:` block) starts the same CLI as a child process: `redteam run --config <file>` or `redteam evals --config <file>`, in the config's folder, with no shell and no other flags. **Save and run** in setup does the same for the file it just wrote, and **Re-run** on a run page starts its config again. **Re-run failed** adds `--only-failed <run>` and **Resume** (on a run stopped by its budget or a cancel) adds `--resume <run>`; both take only a saved run id next to the config.

- One job per config, two at a time. The last 20 jobs are saved to `.redteam/jobs.json` in the project folder (owner-only file, output tail capped), so they are listed again after a console restart; a job that was running when the console stopped shows as an error, "console restarted". Stopping the console stops its jobs.
- The job panel shows status, elapsed time and the last lines of output, with escape sequences and control characters removed and credential-like values masked. **Cancel** sends SIGTERM, then SIGKILL after 5 seconds.
- A run page whose config has a job running shows that job's panel above the report.
- Status follows the exit code: 0 passed, 1 failed, 2 inconclusive; a CLI error is an error. When it ends, **Open run** opens the saved run and the run list refreshes.
- Agent, command and script targets run in the [red-team sandbox](/ai-security/#the-red-team-sandbox). Only on a host where no sandbox works does the CLI refuse; the panel then offers **Run without isolation** (`--unsafe-no-isolation`), which asks first.
- Starting and cancelling need the owner role in a team workspace.

## Empty state

With no runs the page says so and shows how to make the first one: `0security redteam init`, then `0security redteam run --config redteam.yaml`. Runs appear here only when a `0.redteam.run.v1` file for them is in the runs directory; this page reads that store and does not write it. `redteam run --config` and `redteam evals` save every run there (see [run history](/redteam-history/)). Refresh the page after a run finishes.

## Run files

The page expects the run store format: `schema: "0.redteam.run.v1"`, an `id` equal to the file name, `kind` of `attack` or `eval`, `createdAt`, `configHash`, `configFile`, a `summary` and the `results`. For an attack run `results` is the `redteam run --config` result file; for an eval run it is the `redteam evals` result file (`0.redteam.eval.v1`), whose `cells` hold the prompt, case, target, status, reply and assertions. Rates are recomputed from the rows, not read from the summary.
