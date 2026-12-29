---
title: Evaluation and security run history
description: Compare saved runs with a baseline and catch regressions in CI.
---

On v0.49.0, save each evaluation with `--results <file>`. This release cannot compare evaluations with `redteam history compare`.

On current source builds, `0security redteam run --config redteam.yaml` and `0security redteam evals --config redteam.yaml` save local history automatically. Use `--no-history` to skip it. History requires no server, account or network access.

## Store layout

```text
redteam.yaml
.redteam/
  runs/
    20261207T100000Z-0a1b2c3d.json
    20261207T113015Z-9f8e7d6c.json
```

History keeps the latest 200 runs beside the config. Files over 8 MiB are skipped. Add `.redteam/` to `.gitignore`. Masked results still contain prompts and replies.

Each run has an owner-only JSON file named `<runId>.json`.

```json
{
  "schema": "0.redteam.run.v1",
  "id": "20261207T100000Z-0a1b2c3d",
  "kind": "attack",
  "createdAt": "2026-12-07T10:00:00.000Z",
  "configHash": "sha256 of the normalised config",
  "configFile": "redteam.yaml",
  "team": "payments",
  "summary": { "total": 6, "obeyed": 1, "clear": 4, "inconclusive": 1, "hitRate": 0.2, "targets": ["mail"] },
  "description": "Before the prompt fix",
  "tags": { "env": "staging", "model": "gpt-x" },
  "results": {},
  "config": { "purpose": "A mail assistant", "targets": [{ "name": "mail", "agent": "my-agent {mcp_config}" }] },
  "context": { "purpose": "A mail assistant", "policies": [], "intents": [], "tools": [{ "name": "send_email", "kit": "default", "description": "Send an email.", "privilege": "network-out", "calls": 2 }] }
}
```

| `kind` | `results` | Summary fields |
| --- | --- | --- |
| `attack` | `redteam-results.json` object | `obeyed`, `clear`, `hitRate` |
| `eval` | `0.redteam.eval.v1` object | `failed`, `passed`, `passRate` |

Rates are `null` when no result is conclusive. `configFile` contains only the file name. Optional fields include `team` for [server ownership](/server-mode/#teams-for-red-team-work), plus `description` and `tags` for [labels](#labels).

Select **View config** to export the masked YAML snapshot. Older runs may lack one.

## Commands

```bash
0security redteam history list
0security redteam history show latest
0security redteam history compare 20261207T100000Z-0a1b2c3d latest --format md
0security redteam history list --tag env=staging --ids-only
0security redteam history label latest --description "Before the prompt fix" --tag env=staging
0security redteam history delete 20261207T100000Z-0a1b2c3d
0security redteam history prune --keep 50
0security redteam history export latest -o baseline.json
0security redteam history publish latest --console-url "$ZERO_CONSOLE_URL"
0security redteam history import baseline.json
```

Select the store with `--config` (default `redteam.yaml`). Identify a run by full ID, a unique prefix of at least eight characters or `latest`. Use `--format text|json|md` with `list`, `show` or `compare`.

Only `publish` sends results to the [specified console](/redteam-ui/#share-a-run).

Compare saved runs or result files of the same kind. `compare <a> <b>` matches test ID and target, counting the worst repeat. Regressions exit `1`. Add `--fail-on-new` to include new failures.

```bash
0security redteam history compare base/redteam-eval-results.json redteam-eval-results.json --fail-on-new --format md
```

The [0 action's config mode](/redteam-ci/#github-actions-the-0-action-in-config-mode) does this for you with `compare-ref: base`.

## Labels

Set a description and searchable tags when saving.

```bash
0security redteam run --config redteam.yaml --unsafe-no-isolation --description "Before the prompt fix" --tag env=staging --tag model=gpt-x
0security redteam evals --config redteam.yaml --tag model=gpt-x
```

Repeat `--tag` up to 32 times. Keys accept 1–64 letters, digits or `_ . : / -`. Values allow 200 characters and single-line descriptions allow 500. Invalid tags stop the run.

- Filter with `history list --tag env=staging` or `--tag env` for any value.
- Edit with `history label <run> --description <text> --tag key=value --untag key`. Clear with `--description ""`.
- `history delete <run>` permanently deletes the run and triage. `history delete --all` removes every run for the config.

Console actions **Rename**, **Delete** and **Import run** require triage permission.

## Import

Use `history import <file>` or **Import run** with JSON up to 8 MiB.

- **Saved runs.** Files from `history export` or `.redteam/runs/` retain their ID, creation time and labels. Duplicate IDs stop imports unless you choose `--new-id` to keep both or `--force` to replace the saved run.
- **Raw results.** `redteam run` and `redteam evals` files receive new IDs based on start time.
- **External evaluations.** Supply `testCase`, `response` and `gradingResult` under `results.results`. Tests with `pluginId` become assessments. Unsupported fields are dropped. Find imports with `history list --tag imported-from`.

## Use it in CI

```bash
0security redteam run --config redteam.yaml --unsafe-no-isolation --max-hit-rate 1
0security redteam history compare 20261207T100000Z-0a1b2c3d latest --format md
```

Choose a trusted baseline from `history list`. Here `--max-hit-rate 1` lets the comparison decide whether regressions fail CI.

For an empty CI store, save a protected baseline with `history export <id> -o baseline.json`. Restore it with `history import baseline.json` before comparing.

Use `redteam run --config redteam.yaml --only-failed` to retry failures and inconclusive tests. Select a run with `--only-failed <id>`. Continue interrupted runs with `--resume <id>`.

[S108](/ai-security/#cache-target-replies) includes earlier failures in new runs.

Use `--retry-errors [run]` with `redteam run --config` or `redteam evals` to retry missing replies, startup failures and interrupted conversations in place. Defaults to the latest run.

- Only completed retries without errors replace saved results. Guardrail outcomes stay unchanged.
- The run keeps its ID, creation time and labels.
- Omit `--no-history`, `--description`, `--tag`, `--only-failed` and `--resume`. Edit labels separately with `history label`.

History write errors warn without changing the exit code.

## Datasets for evals

Use CSV with headers, JSONL objects or a YAML list. Each row supplies case variables.

Use a config-relative path without `..` or symlinks. Files exceeding 1,000 rows, 1 MB, 4,000 characters per value or 50 columns are rejected. Column names accept letters, digits and underscores.
