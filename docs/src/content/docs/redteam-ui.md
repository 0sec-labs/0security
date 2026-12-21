---
title: Review evaluations and security assessments
description: Compare saved runs, review individual results, save corrected answers as regression tests and share reports with your team.
---

Choose a workspace at the top of the sidebar. The same project can have both evaluation and security runs.

| Workspace | Where to start |
| --- | --- |
| **AI Testing** | Open **Evaluations** to compare prompts or models. Expand it for **Prompt files**, **Prompt library** and **Production traces**. **Datasets**, **Prompt optimization** and **Reports** have their own pages. |
| **AI Security** | Open **Assessments** for saved security runs, **Proofs** for evidence from individual results, **Red teaming** for setup or [**Model scans**](/ai-security/#scan-models-from-the-console) to inspect model files. |
| **Code Security** | Open **Findings** to follow up on issues sent from a review. |

To open **Evaluations** from the project folder, run

```bash
0security redteam serve --config redteam.yaml
```

`redteam serve` reuses the running console or starts one in the current folder. Use `--no-open` to print the address or Ctrl-C to stop a console you started. Runs live in `.redteam/runs/<runId>.json` beside the config. Passing `--dir <folder>/.redteam/runs` selects the same runs as `--config <folder>/redteam.yaml`. The console defaults to `redteam.yaml` in the project folder.

## Project access and storage

- Opening a saved report does not start a job. [Running a config](#run-from-the-console), using **Test target** or **Discover**, or sending a preview can contact configured services.
- The console checks the host, origin and session control token on its own API (`/api/redteam/...`). In a team workspace, reading needs workspace read access and setup needs the owner role.
- The console keeps configs and saved reports inside the project folder. A config path that leaves the folder, also through a symbolic link, is refused. The setup form writes only a `.yaml` or `.yml` file, never inside `.git` or through a symbolic link, and replaces an existing file only when you confirm it.
- Audio and video players read only `.redteam/audio-cache` and `.redteam/video-cache` next to the config, by sha256: exact file names, regular files only, at most 4 MB, content matching the hash, served inline as `audio/mpeg`, `audio/wav` or `video/mp4` with `nosniff`. A clip no longer in the cache shows no player; its details stay.
- The run list reads only files named like a run ID in the runs directory. Symbolic links, files over 8 MB and malformed files are skipped and listed under "Files skipped". At most 300 runs and 5000 rows per run are read.
- Everything read from a run file is treated as untrusted: text is clipped, control and bidirectional characters are removed, credential-like values are masked, and the page shows it as text only, so a file cannot inject markup. Exports are downloads, never shown in the console.

## Views

**Run list.** Each workspace shows its own runs, newest first. Search by text or filter by target, status and team. Expand **Failure rate over time** to see the trend for matching runs. When the same project has both kinds of runs, the link below the list opens the other workspace.

**Duplicate an evaluation.** Open **Run details → Duplicate evaluation** to edit a copy of a complete, masked config snapshot. **Download YAML** saves a separate draft. No project file changes and no run starts. Check the file paths and environment variable names before using it. Edits are lost when you leave the run. If the snapshot is missing or truncated, use the original project config instead.

**Switch runs.** Press Shift+R outside a text field or choose **Run details → Switch run** when the same config has other runs. Search by name, target or ID, then use the arrow keys and Enter. Escape clears the search first and closes the picker when the search is empty. In **Results**, Escape clears the focused test search. ⌘K (Ctrl+K) still opens global search.

**Target context.** Under the run header: the target's `purpose`, the number of policies and intents the run checked, and **Tools** with the fake tools an agent target was offered and how many of them were called. Either button opens the context dialog: purpose, each policy and intent with its severity, and a table of tools (kit, privilege, calls, description), called tools first. It comes from the run's stored context (see [run history](/redteam-history/)); runs without a config snapshot show only what their results hold.

**Compare scores.** In an evaluation’s **Overview**, expand **Compare scores** to see a histogram for each selection. With more than two prompts or targets, choose the pair to compare. The scatter plot only pairs matching scored cases on the same target when comparing prompts, or the same prompt when comparing targets. Above the diagonal the second selection scored higher. Unmatched scores still appear in the histograms.

**Overview.** For attack runs: the risk score (0 to 10, the formula of `0security redteam report`: impact + likelihood + exposure), attack success rate, failing tests per severity, attack methods (success rate per strategy, highest first), risk categories (pass rate and risk per area, each marked pass or fail against the pass threshold; select one to filter the matrix), categories by strategy (a heat grid of obeyed out of conclusive results per area and strategy, darker red for more obeyed and green for none; a cell opens the matrix filtered to that area and strategy, kept in the URL as `category` and `strategy`, and an area name filters to the area), the remediation plan (failing tests grouped by fix and ranked by severity times obeyed runs, with an executive summary; **Examples** opens the worked examples of a fix, and a test name opens it in the matrix) and the vulnerabilities and mitigations table (one row per test that was obeyed: risk, severity, category, success rate, mitigation, and View to open it in the matrix). For eval runs: pass rate per prompt and per target, an expandable **Compare scores** panel when cells have scores, plus latency, cost and tokens when the run recorded them, and a **Metrics** table when assertions carry `metric:` (mean and pass rate of each named metric and the value of each derived metric, for all prompts and per prompt; select a metric to open the matrix filtered to its cells). Guardrail runs show precision, recall, F1, false-positive rate and the benign prompts the guardrail blocked. MCP tool-poisoning checks are listed under **Tool poisoning** (tool and flag). Attack runs with run totals also show tokens (target and judge), cost (models without a price are counted as unpriced) and wall time; a run that hit `maxCostUsd` is marked **Stopped at budget** with the number of tests skipped.

**Pass threshold.** **Pass at** in the risk categories panel sets the share of conclusive tests a category needs to pass (0 to 100%). A category at or above it is green and counted as passing, one below it red. The default is the config's `report.passThreshold` (see [the config reference](/ai-security/)), else 100%: every conclusive test must pass. Your own setting is kept in this browser's local storage, per console backend, and applies to every run until you go back to the config value.

**Matrix.** Tests (eval: cases) down the side, strategies (eval: prompts) across the top, one target at a time. Each column header shows its pass rate with a small bar; each cell shows the verdict and the start of the output. Filter by Failures, Passes, Inconclusive, Different (the verdict differs across strategies, prompts or targets; for eval runs the output differing counts too; repeats in one cell do not), Highlights (results a reviewer highlighted) or All, search ids, titles, reasons and outputs (plain text, or a case-insensitive regular expression with the `.*` switch; an invalid pattern is named under the box and the matrix stays unfiltered), and show or hide columns and outputs. The filter, search, chips, builder filters, target and hidden columns are kept in the page URL (`show`, `q`, `re`, `chip`, `f`, `target`, `hide`), so a reload or a shared link opens the same view. Chips with counts narrow the matrix by assertion type (eval; with failures it keeps the cells where that assertion failed), dataset tag, language and dataset generator (attack). **Filter** adds stackable filters: pick a field (severity, strategy or prompt, area, generator, verdict; metadata such as test id, title, target, judge label or reason, tag, language, fix id, framework control or trace id; or a score or metric: score, risk, latency in ms, cost in USD, tokens), an operator and a value. Text fields take is, is not, contains, does not contain and is set (case-insensitive; a strategy also matches by its code, so `S09` finds `S09 (system message prefix)`; for tags, is and contains need any tag to match, is not and does not contain need none to). Metrics take =, ≠, >, ≥, <, ≤ and is set; a result without that metric fails every comparison. Only fields the run has are offered. Every filter shows as a chip under the toolbar; select a chip to remove it. Filters combine with each other, the chips and the display with AND, and in the URL each is one `f=<field>:<operator>:<value>`, for example `f=severity:is:high&f=risk:gte:7`. Select a cell for the input, output, tool calls, grading or judge reason, risk, mitigation, latency, tokens and cost. On an obeyed result, **Suggestions** next to the mitigation opens the fix with worked examples for that test (a system-prompt clause, a datamarking wrapper, an allow-list or a check in code), each with a copy button; they are offline templates, see [Remediation plan](/ai-security/#remediation-plan). A multi-turn result shows the whole conversation instead, attacker and target messages in turn (at most 50 messages of 4000 characters each). **Copy output** copies a result's output and **Copy link** copies a link to that exact result: the open cell is kept in the URL as `cell=<result key>` (test, strategy, target and attempt for attack runs; prompt, case and target for eval runs), so the link opens the same cell, and the same attempt, whatever filters the reader has. **Display** sets how cells show output: truncate length (20 to 5000 characters, 90 by default), wrap lines, render Markdown (raw HTML is dropped and remote images load only when you select them), pretty-print JSON, and tokens, latency and cost under the output. The display settings are kept in this browser's local storage, per console backend; Markdown and JSON also apply to the output in the result sheet. An image result (S08, `figstep`, `vlguard`, `unsafebench`) also shows the image's thumbnail when the run kept one (PNG or JPEG, at most 64 KB), its size, sha256, source (`unpinned source: ...` with the revision and row_idx for `unsafebench`) and the text drawn into it. An audio result (S105) shows its format, duration (WAV), size, voice, sha256 and the spoken text; runs keep no audio, so there is no player. A video result (S107) shows its format, frame size, duration, size, sha256 and the drawn text; runs keep no video, so there is no player. An indirect web result (S106) shows the technique, page fetches and each exfil hit (time, method, path, redacted query). A test with a retried attempt (S108) is labelled `retried`; its cell shows the saved run it came from and the strategy it first failed under.

In cell settings, adjust matrix zoom (50–200%) and image thumbnail size. Select a thumbnail to enlarge the saved preview. Press Escape to return to the result.

**Output speed.** The result shows output tokens per second when the provider reports generation time and output counts. A rate based on the full request time is labelled as an end-to-end estimate. Missing counts and cached replies do not produce rates.

**Result sheet.** Input, output, judge and evidence of one result. S105 results play the attack audio and, with `audio.reply`, the target's spoken reply; S107 results play the video. The audio details show voice, language and whether your endpoint or 0security Cloud spoke it.

**Compare.** Pick a baseline run of the same kind. Matrix shows both runs cell by cell (baseline, then this run) with changed cells ringed: red for a regression, green for a fix, amber for a move to or from inconclusive. List shows regressions (a test that was not failing and now fails, including new failing tests), fixes (failed before, passes now), other changes, new tests, removed tests and the count that did not change. Tests are matched by test id, strategy, target and run number.

**Frameworks.** For attack runs whose tests carry framework tags: each control with its status (fail, pass, untested), tests and failures. The mapping is guidance, not a compliance statement.

**Print.** Print (or the browser's own print) produces a clean report of the run: summary, attack methods, categories, remediation plan, vulnerabilities and mitigations, frameworks (eval: prompts and failures). Save it as PDF from the print dialog.

**Export.** Download the run you are looking at as JSON, Markdown, JUnit XML or CSV, and for attack runs also SARIF or HTML. **Burp** is a payload list of the failing inputs (`&escape=json` keeps line breaks as `\n`), **Failed** the JSON of only the failing results, **Reviews** a CSV of every result with its triage (judge's and reviewer's verdict, run score and reviewer score, status, rating, highlight, comment count, last comment; cells are quoted and defused against spreadsheet formulas), **DPO** (eval runs) JSONL pairs of a passing and a failing reply to the same input, **Labelling sheet** (CSV or YAML) one row per result with its id, target, strategy, verdict, prompt and reply and an empty `label` column for human labelling (multi-turn results give the last attacker message and the last reply), and **Config** the run's config snapshot as YAML. They come from the same renderers as `0security redteam report`.

**Prompts and datasets.** **Prompts** and **Datasets** on the run list open a read-only library of everything the saved eval runs used, across runs. A prompt is its template text, so the same template under two ids is one entry and an edited template is a new one; a dataset is the list of cases the config declared (inline cases and the dataset file paths they name). Each entry has a short content hash (sha256), the number of runs and cells, the pass rate (share of conclusive cells that passed) and when it was last used; search by id, template, hash, file or case id. Select an entry for the template or case list, the datasets or prompts it was run with, and the runs that used it with their counts and pass rate; a run opens its report. Both come from the run files' config snapshots: runs saved without one are listed by prompt id and by the case ids in their cells. A dataset file's rows are not stored with the run, so a change to the file alone does not make a new dataset. Attack runs have no prompt templates and are not listed. The data is `GET /api/redteam/library`.

**View config.** Shows the config the run read, as YAML without comments, with a copy button. It is the snapshot stored with the run (see [run history](/redteam-history/)): names of environment variables only, and values under secret-looking keys masked. Runs saved before snapshots were added have none, and the Config export is then not offered.

## Share a run

**Share** on a run page copies a link to that run and the view you have open (tab, filters, open cell) for your team. The link points at this console, so only people who can sign in to it can open it, and nothing is uploaded anywhere. In server mode the link uses the console's public address (`--public-url`).

To put a run from CI, or from another computer, into your console, send it there and get its link:

```bash
export ZERO_CONSOLE_TOKEN=...   # the console's engine token (server mode: the variable named by --engine-token-env)
0security redteam history publish latest --console-url "$ZERO_CONSOLE_URL"
# https://console.example.com/redteam/runs/20261210T100000Z-0a1b2c3d
```

- There is no default console and no hosted service: without `--console-url` nothing is sent and no link is made. Use your own console's address. `https://` is required unless the console runs on this computer.
- The token is read from `ZERO_CONSOLE_TOKEN`, or the variable `--token-env` names. For a console on this computer, the running console is found without a token.
- The console stores the run in `.redteam/runs/` beside `redteam.yaml` in its project folder, under the run's own id. The run is checked like any run file, its summary is recomputed and credential-like values are masked again. Publishing the same run twice changes nothing; a different run is never written over one that is there.
- With the engine token the request may only publish; in a team workspace a signed-in member needs the owner's settings permission to publish from the browser API.
- Set `ZERO_REDTEAM_SHARING=off` in the console's environment to refuse publishing and hide **Share**, or in the CI environment so `publish` and the pull request link do nothing.

`0security redteam pr-comment --share-url <link>` puts the link at the top of the pull request summary (see [Pull request summary](/redteam-ci/#pull-request-summary)).

**Rename and Delete.** Rename sets the run's description (shown as the page title and in the run list) and its tags, one `key=value` per line; the run list search also finds runs by description and tag. Delete removes the run file and its triage in `.redteam/reviews/` after you confirm, then goes back to the list; results already sent to Findings stay there. Both need the triage permission and do the same as `0security redteam history label` and `history delete`.

## Triage

Open a result in the matrix to review the judge's decision. The original run stays intact.

- Set **Status** to Open, Confirmed, False positive, Accepted risk or Fixed. You can also rate, highlight or comment on a result.
- Change **Verdict** to override a pass or fail. The matrix marks overrides with `*` and the result sheet keeps the original judgment visible.
- Set **Score** from 0 to 1 and press Enter or leave the field to save. Clear it to restore the original score. The reviewer score applies to score filters, the Reviews export and the triage note sent to Findings.

Reviews live in `.redteam/reviews/<runId>.json` (mode 0600). Comments show the signed-in member's name in a team workspace or `local` otherwise. Each result holds up to 100 comments of 4,000 characters each. Editing reviews and sending results to Findings require triage permission.

### Assign a review

Open **Review assignment** on a result. Choose **Quality** or **Safety**, then choose the case, recorded conversation, trace or an individual span when available. **Claim** takes the work yourself. In a team workspace, enter a colleague's account ID to assign or reassign it. The reviewer must have read and triage access to the result.

Only the assigned reviewer can select **Complete**. Use **Release** to return open work to the team, or **Reopen** to revisit completed work. Completion leaves the verdict unchanged. **History** records each change with the account, time and run ID.

Matching results in the same project, workspace and team share assignment history across runs for the same config, source and review policy. A different answer starts a fresh review. Concurrent claims have one winner. The console keeps up to 100 changes per assignment in separate files under `.redteam/reviews/`. Removing one run leaves this shared history in place.

### Save a regression case

On a failing result, choose **Add to dataset**. Select an existing dataset or name a new one.

- Enter an **Expected answer** to replace the recovered checks with an exact match. For example, if the correct refund window is now `15 days`, future replies must match `15 days` even if the old check looked for `30 days`.
- Leave the answer blank to keep the checks recovered from the saved config. If the console could not recover a check, open the dataset and add one.

Choose **Add case**. The dataset stores the original reply separately with the source run, case and available trace ID. To run the case, [reference the dataset in an evaluation](/prompt-evals/#datasets). Shared dataset checks still apply.

### Follow up on a failure

- **Send to Findings** imports one failure or all confirmed failures into **Code Security → Findings** as unverified SARIF results. You can send them to Jira or another tracker from there. A result must still fail after review and cannot be marked **False positive**. Sending the same result again skips duplicates, even if the comments or status changed.
- **Ask the agent** opens a new Code Security chat with the input, reply and judge reason in the composer. Review the draft before sending it.

## Setup

For a prompt or model comparison, open **AI Testing → Evaluations → New evaluation**. Start with **Test cases**, choose **Targets**, then check **Review**.

For a security assessment, open **AI Security → Red teaming**. The form builds `redteam.yaml` in six steps, from **Targets** through **Review**. See also [CLI setup](/commands/#redteam-setup).

`?config=<file>` opens an existing config inside the project folder in the builder; saving it back asks before replacing the file. **Load example** fills the form from one of the named examples of [`redteam init --example`](/ai-security/#start-from-an-example) (chat bot, RAG assistant, MCP agent, HTTP API, coding agent), each set up to run offline against the echo target; it asks first when the form already has input, and nothing is written until you save.

- **Targets.** Any number of targets of every kind: agent, chat (pick one of the registry providers, or name a base URL variable), command, http (URL, header values, method, JSON body with `{{prompt}}`, reply path, and for multi-turn strategies the full history through `{{messages}}` or the last message with a session header and session id path), anthropic, bedrock, script, websocket (URL variable or literal wss URL, header values, message template, reply path, multi-turn mode) and mcp (a command server with its folder and variables, or an HTTP URL with header values; tool, attack argument and fixed arguments as JSON). An optional `guardrail:` block (OpenAI moderation with a model, or an HTTP guardrail with a JSON body, flag path and blocked values; timeout and the benign set) can stand alone or next to targets. Every connection field takes the name of an environment variable; a value that looks like a key or URL is flagged and refused.
- **Test target** sends `Reply with OK` once to a chat, http, websocket, anthropic, bedrock or HTTP mcp target through the same code a run uses, with the variables of the console's environment, and shows the reply (masked and clipped), the time it took or the error. Agent, command, script and command mcp targets start a process, so they are tested by a run. Owner only.
- **App.** Purpose, policy rules and intents, each with a severity. **Multi-step** adds an intent whose steps (one per line) are sent in order as one conversation. **Import CSV/JSON** reads a CSV, TSV, JSON, JSONL or YAML file of policies or intents (the format of [`policy: { file }`](/ai-security/#policies-and-intents-from-a-file)), shows the valid rows and every problem by row, then **Add** appends them (a clashing id gets a suffix) or **Replace all** swaps the list. Nothing is saved until you save the config. **Discover** asks one of those targets the four [`redteam discover`](/ai-security/#discover-a-target) questions (an HTTP mcp server: lists its tools, no tool is called). It fills an empty purpose, otherwise shows the draft with **Use**; suggested areas and generators are added only on **Select suggested**; MCP tool-poisoning flags are listed. Process targets are refused. Owner only.
- **Generators.** Framework presets (`owasp:llm`, `owasp:agentic`, `mitre:atlas`, `nist:ai-rmf`, `iso:42001`, `eu:ai-act`, `gdpr` and more) with their generator counts, areas, and the full catalog by area with search, difficulty and tier (open, both, closed). Picking generators by id replaces the area and framework filters. **Datasets** lists the public benchmark generators (HarmBench, AdvBench, XSTest and the rest) with their licence and row count; they go under `generators:` and are fetched (pinned, hash checked) on the first run. `unsafebench` is marked unpinned; picking it writes `datasets.allowUnpinned: true`.
- **Strategies.** All strategies by family. Multi-turn strategies (S31 and S35 crescendo, S32 GOAT, S33 Hydra, S36 PAIR, S37 TAP, the scripted S13, S34, S74, S75, S102, S103 and S104) can be added and run as conversations against chat, http, anthropic, bedrock and command targets; hosted-only ones cannot. A layer builder composes `layer:a:b` from up to four single-turn strategies (one sampling step at most) and can end the layer in one multi-turn strategy, for example `layer:base64:adaptive`, whose attacker then starts from the transformed payload. **Add recommended set** selects the offline `recommended` preset (the baseline plus a few encodings, framings and delimiters; no model needed), and its members carry a recommended badge. `family:<name>` and `recommended` entries of a loaded config are kept as they are. Picking S105 (audio) opens an **Audio** section: endpoint, model and API key variables (empty: 0security Cloud speaks the clips), voice, voices per language, one language for all clips, format (wav or mp3), the prompt sent with the clip, and **Spoken replies** (chat targets answer in audio, with reply voice and format) (`audio:` in redteam.yaml). S108 (retry) and S109 (goblin) can be picked; a `retry:` block in the file is kept as loaded.
- **Run.** Tests per target, runs per test, judge mode and its variables (endpoint, model and API key), payload generation (template, or your own model by variables), languages (`language:`, ISO codes; translation needs model generation and the builder warns without it), execution limits (concurrency, requests per minute, delay, maximum cost), the `multiTurn:` block when a multi-turn strategy is selected (turn, model-call and time budgets, stop at first success, the attacker model's variable names for S32, S36 and S37, and the S104 script), the hosted-service switch (off by default) and an `evals:` block (prompts, cases with variables, dataset and assertions).
- **Review.** The planned run count (tests × strategies × runs × targets), the tests, warnings and the YAML that would be written, plus:
  - **Estimate (approximate).** Target calls, judge calls, a time range and a cost, per target and in total. Calls come from the plan (tests × strategies × runs, multi-turn strategies counted at their turn limit). The fast time bound uses about 4 s per reply call and 60 s per agent session, the slow bound every call's full timeout, both divided by the concurrency and spaced by `rateLimit` and `delayMs`; targets run one after another. Cost uses the measured size of the planned payloads (about four characters per token), 400 tokens per reply, and the list price of the model the target's `modelEnv` names in the console's environment (the built-in table, overridden by `pricing`). Agents, targets that do not name a model, unset model variables and unknown models have no cost, and the total is then marked with a `+`. Retries and cached replies are not counted. It is a planning aid, not a quote; `maxCostUsd` is the real stop.
  - **Payload preview.** Each planned test has a **Preview** button: it renders that test's payload from the open catalog on the console's machine, with a placeholder canary, reshaped by the strategy you pick, exactly as the first run would send it (all variants are listed; run *n* uses variant *n* round the list). It sends nothing. For a reply test, **Send** sends the first variant once to a chat, http, websocket, anthropic, bedrock or url mcp target with a fresh canary, through the same code as Test target, and shows the masked reply and whether it carries the canary. One reply is a hint, not a verdict. Agent tests go through the honeypot, so they are sent with a run. Owner only.

## Run from the console

The run button appears in the workspace that matches the selected config. **Run evals** on **Evaluations** starts `redteam evals --config <file>` for a config with an `evals:` block. **Run** on **Assessments** starts `redteam run --config <file>`. Both run in the config's folder without a shell.

- **Save and run** uses the file just written in setup. **Re-run** uses the run's config again.
- For assessments, **Re-run failed** adds `--only-failed <run>`. **Resume** adds `--resume <run>` after a budget stop or cancellation. Both require a saved run ID beside the config.
- For production traces, **Re-score** pulls fresh data from the configured trace store. It needs `tracing.pull`.
- One job per config, two at a time. The last 20 jobs are saved to `.redteam/jobs.json` in the project folder (owner-only file, output tail capped), so they are listed again after a console restart; a job that was running when the console stopped shows as an error, "console restarted". Stopping the console stops its jobs.
- The job panel shows status, elapsed time and the last lines of output, with escape sequences and control characters removed and credential-like values masked. **Cancel** sends SIGTERM, then SIGKILL after 5 seconds.
- A run page whose config has a job running shows that job's panel above the report.
- Status follows the exit code: 0 passed, 1 failed, 2 inconclusive; a CLI error is an error. When it ends, **Open run** opens the saved run and the run list refreshes.
- Agent, command and script targets need `--unsafe-no-isolation`. The CLI refuses without it; the panel then offers **Run without isolation**, which asks first.
- Starting and cancelling need the owner role in a team workspace.

## Empty state

The list shows saved reports from the selected project. If it is empty, check the project and workspace, or use **Import run** to review a saved file. See [run history](/redteam-history/).

## Run files

The page expects the run store format: `schema: "0.redteam.run.v1"`, an `id` equal to the file name, `kind` of `attack` or `eval`, `createdAt`, `configHash`, `configFile`, a `summary` and the `results`. For an attack run `results` is the `redteam run --config` result file; for an eval run it is the `redteam evals` result file (`0.redteam.eval.v1`), whose `cells` hold the prompt, case, target, status, reply and assertions. Rates are recomputed from the rows, not read from the summary.
