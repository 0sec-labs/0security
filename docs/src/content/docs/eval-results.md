---
title: Evaluation results
description: Read the report, compare runs or grade saved replies.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="reading-the-result"></span>

## Read a report

Open **Overview** to compare pass rate, latency and cost by target and prompt. Reported costs override token estimates. Unknown prices leave costs incomplete. Cache hits cost zero. Judge charges are separate.

Use `--results` to move `redteam-eval-results.json`.

| Exit | Meaning |
| --- | --- |
| `0` | every target passed at or above `minPass`, with nothing inconclusive |
| `1` | a target is below `minPass` because of failed cells |
| `2` | inconclusive or misconfigured: a target gave no reply, a model-graded check had no judge, a required cost was unavailable, nothing ran, or the config is invalid |

Inconclusive cells count against the pass rate. Assertions grade the original reply. The report masks credential-like text, removes control characters and stores up to 2,000 characters. Treat a pass as evidence for the replies and checks covered by the run.

`--min-pass <0 to 1>` overrides the threshold in the file.

<span id="write-the-table-to-google-sheets-opt-in"></span>

## Export to Google Sheets

Use `-o sheets://<spreadsheet id>` for a new `0security <date time>` tab. **To clear and replace an existing tab**, use `-o sheets://<id>/<tab name>` or `https://docs.google.com/spreadsheets/d/<id>/edit#gid=<n>`. Default and `--format csv` exports use the same rows. JSON saves before upload.

Set `GOOGLE_SHEETS_ACCESS_TOKEN` or point `GOOGLE_APPLICATION_CREDENTIALS` to a service-account JSON key. Give that account editor access. Review sharing permissions because failure reasons may quote replies.

To upload manually, run `--format csv -o results.csv`.

<span id="importing-openai-evals-results"></span>

## Import OpenAI Evals

Download JSONL from the OpenAI Evals dashboard with `run_id`, `data_source_idx`, `item`, `sample`, `grades` and `passes` per row.

```bash
0 test import evalrun_abc.jsonl                         # report on stdout, results in redteam-eval-import.json
0 test import evalrun_abc.jsonl --config evaluation.yaml   # also save it to that config's run history
0 compare previous latest --config evaluation.yaml
```

Each run becomes a target, each item a case and each grader a metric. Missing verdicts or sample errors are inconclusive. Import runs offline and masks credentials. Limits are 16 MiB and 20,000 rows.


<span id="grading-recorded-replies-offline"></span>

## Grade recorded replies

On a current source build, use `--model-outputs <file>` to grade replies from a log, tool or prior run. The [support routing example](https://github.com/0sec-labs/0security/tree/main/examples/support-routing) uses one set of cases and checks for two prompts.

:::tip[Require a reply for each case in CI]
Select the candidate prompt and add `--require-complete` to fail on missing replies. By default, the CLI warns and skips them.
:::

Supply JSON (up to 50 million characters and 2,000 entries). Targets are skipped. Judge requests can still run.

```json
["first recorded reply", { "id": "v2", "output": "second reply", "latencyMs": 850, "costUsd": 0.0004 }]
```

**List of outputs.** Each output becomes a column (`output-1` or its `id`) graded against every case. Its input is a label, so prompt-dependent checks such as `answer-relevance` lack the original prompt.

```json
[{ "case": "refund-policy", "prompt": "support", "target": "bot-v1", "output": "Refunds take 5 days." }]
```

**List of records.** Each record applies to its case and prompt, or every prompt if omitted. The target defaults to `recorded`. The run counts skipped cells and unmatched records.

**Saved results.** Pass `redteam-eval-results.json` from `0 test` to apply current assertions. Saved replies are cleaned and clipped to 2,000 characters. Transformed or errored replies are excluded.

Results mark cells `recorded`. Missing `latencyMs` or `costUsd` makes `latency` or `max-cost` inconclusive respectively. All filters work except `--target`, `--filter-targets`, `--target-config` and `--retry-errors`.

```bash
0 test --config evaluation.yaml --model-outputs replies.json
```


<span id="regression-gate-against-a-baseline"></span>

## Check for regressions

On v0.49.0, use the [threshold-only gate](/eval-ci/#run-it-in-ci).

On a current source build, save a known-good run. In CI, compare the fraction of conclusive cells that failed per target and case. The pass threshold still checks the current run.

```bash
# Once, on a known-good revision: write the baseline and commit it.
0 test --config evaluation.yaml --repeat 5 --save-baseline redteam-baseline.json

# In CI: fail when a rate rose by more than 2 percentage points.
0 test --config evaluation.yaml --repeat 5 --baseline redteam-baseline.json --tolerance 2
```

- `--save-baseline <file>` stores version 1 counts and rates per target and `target | prompt | case` after a complete run.
- `--baseline <file>` warns and exits 1 for increases above `--tolerance` (0–100 percentage points, default 0) or previously measured groups without conclusive results. Exit 2 takes precedence.
- Use `--repeat <n>` and `--no-cache` for more samples. The matrix shows the worst outcome.

Regenerate the baseline when cases change. It omits the config.
