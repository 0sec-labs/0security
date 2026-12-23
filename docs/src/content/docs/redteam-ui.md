---
title: Review evaluations and security assessments
description: Compare runs, turn corrected replies into regression tests and share reports.
---

Open **Evaluations** from your project folder.

```bash
0security redteam serve --config redteam.yaml
```

Switch workspaces in the sidebar. Use **AI Testing** for evaluations, **AI Security** for assessments and [model scans](/ai-security/#scan-models-from-the-console), and **Code Security** for findings.

Use `--no-open` for the console address or `--dir <folder>/.redteam/runs` to select a run folder.

## Project access and storage

Reports require read access. Setup requires the owner role. Opening a report is passive. [Runs](#run-from-the-console), **Test target**, **Discover** and **Send** can contact configured services.

Keep YAML and reports in the project folder. Check **Files skipped** for symlinks, invalid runs or files over 8 MB. The console reads 300 runs and 5,000 rows per run at most. Treat masked output as sensitive.

## Views

Filter runs by target, status or team. Press Shift+R to switch runs of the same config. Open **Tools** or the policy count for [saved context](/redteam-history/).

**Overview**

| Run | What to check |
| --- | --- |
| Evaluation | Compare pass rates and scores by prompt or target. Select a metric to inspect its cases. |
| Assessment | Check risk, success rate and failures by severity. Select a heat map cell to filter by category and strategy. |
| Guardrail | Check precision, recall, F1, false-positive rate and blocked benign prompts. |
| MCP | Check **Tool poisoning** for flagged tools and reasons. |

**Pass at** sets the percentage of conclusive tests each category must pass. The browser remembers overrides. The default is [`report.passThreshold`](/ai-security/) or 100%.

**Find a failure**

1. Select a target in **Matrix**. Use **Different** to find changed verdicts or evaluation outputs.
2. Search outputs or add filters. All filters must match.
3. Open a cell to inspect its reply, tool calls and verdict. Select **Suggestions** for [remediation examples](/ai-security/#remediation-plan).
4. Use **Copy link** to share that attempt. **Copy output** copies only the reply.

**Media.** Select a thumbnail to enlarge it. Audio and video playback require matching cached clips of at most 4 MB. Run files store clip metadata only.

**Compare.** Select a baseline of the same kind. Red marks regressions, green marks fixes and amber marks changes involving inconclusive results. **Frameworks** shows coverage, without certifying compliance.

**Export.** Download JSON, Markdown, JUnit XML or CSV. Assessments also support SARIF and HTML. Use **Print** for PDF.

**Duplicate an evaluation.** Open **Run details → Duplicate evaluation**. Check paths and variable names in the masked [snapshot](/redteam-history/). Choose **Download YAML** before leaving. Use the original config for missing or truncated snapshots.

## Share a run

**Share** copies the current view for other console users without uploading it. Server links use `--public-url`.

To publish a CI run to your console, use the engine token.

```bash
export ZERO_CONSOLE_TOKEN=...   # the console's engine token (server mode: the variable named by --engine-token-env)
0security redteam history publish latest --console-url "$ZERO_CONSOLE_URL"
# https://console.example.com/redteam/runs/20261210T100000Z-0a1b2c3d
```

- Specify `--console-url`. Remote consoles require HTTPS and `ZERO_CONSOLE_TOKEN` or `--token-env`. Local consoles can work without a token.
- Publishing preserves existing runs. The browser API requires owner settings permission in team workspaces.
- Set `ZERO_REDTEAM_SHARING=off` in the console or CI to disable sharing there.

Add the link to a [pull request summary](/redteam-ci/#pull-request-summary) with `0security redteam pr-comment --share-url <link>`.

**Rename and Delete.** Triage permission is required. **Rename** edits the description and searchable `key=value` tags (`0security redteam history label`). **Delete** removes the run and triage after confirmation (`history delete`). Findings remain.

## Triage

Open a matrix result with triage permission. Set **Status**, override **Verdict** or enter a **Score** from 0 to 1. An asterisk marks overrides. Clear the score to restore the original. The saved run stays intact.

### Assign a review

In **Review assignment**, choose **Quality** or **Safety** and the item to review. Select **Claim** or enter a teammate’s ID. Reviewers need read and triage access.

**Complete** leaves the verdict unchanged. **Release** returns open work. **Reopen** resumes completed work. A changed answer starts a new review.

### Save a regression case

1. On a failure, choose **Add to dataset** and select or create a dataset.
2. Enter an **Expected answer** for exact matching. Leave it blank to keep recovered checks. Add missing checks manually.
3. Choose **Add case** and [reference the dataset](/prompt-evals/#datasets). Shared checks still apply.

### Follow up on a failure

**Send to Findings** imports eligible failures as unverified SARIF. It skips duplicates, false positives and reviewed passes. **Ask the agent** drafts a message with the input, reply and judge’s reason. Review it before sending.

## Setup

Choose **AI Testing → Evaluations → New evaluation** or **AI Security → Red teaming**. For assessments, edit `?config=<file>` or [load an example](/ai-security/#start-from-an-example). You can also use [CLI setup](/commands/#redteam-setup).

1. **Targets.** Enter variable names, never keys. **Test target** sends one request to supported remote targets. Local processes require a run.
2. **App.** Set the purpose and [import policies](/ai-security/#policies-and-intents-from-a-file). Owners can [discover remote targets](/ai-security/#discover-a-target). Review suggestions before accepting them.
3. **Generators.** Choose frameworks or areas. Individual IDs override both. Check dataset licenses. Selecting `unsafebench` permits unpinned downloads.
4. **Strategies.** Choose **Add recommended set** for offline defaults. S105 audio uses 0security Cloud unless you specify your own endpoint.
5. **Run.** Select the judge and generation mode. Check hosted services and set limits for cost (`maxCostUsd`), repeats and conversations.
6. **Review.** Check YAML, warnings and estimates. A `+` indicates missing costs. **Preview** stays local. **Send** contacts the remote target without grading.

## Run from the console

In **Evaluations**, choose **Run evals** for configs with `evals:` (`redteam evals --config <file>`). In **Assessments**, choose **Run** (`redteam run --config <file>`).

Owners can start and cancel jobs. Stopping the console interrupts active jobs. When isolation is unavailable, **Run without isolation** (`--unsafe-no-isolation`) removes sandbox protection. Use a disposable runner.

- Select **Open run** to inspect results. Exit codes are `0` for passed, `1` for failed and `2` for inconclusive.
- For saved assessments, choose **Re-run failed** (`--only-failed <run>`) or **Resume** (`--resume <run>`) after cancellation or a budget stop.
- **Re-score** fetches fresh traces through `tracing.pull`.

## Empty state

Check the project and workspace or use **Import run**. See [run history](/redteam-history/).

## Run files

Use `0.redteam.run.v1` with an ID matching the file name. The console calculates rates from result rows.
