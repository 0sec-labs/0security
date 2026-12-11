---
title: Red-team run history
description: Every redteam run --config is saved as a local JSON file, so you can list runs, compare two of them and fail a pipeline on regressions. Local files only, no database, no network.
---

`0security redteam run --config redteam.yaml` and `0security redteam evals --config redteam.yaml` save each run after they write their results file (`--no-history` skips it). The history is plain files next to your config. There is no server, no account and no network call.

## Store layout

```text
redteam.yaml
.redteam/
  runs/
    20261207T100000Z-0a1b2c3d.json
    20261207T113015Z-9f8e7d6c.json
```

- The directory is `.redteam/runs/` in the folder that holds the config file. It is created with mode `0700`, and files are `0600`.
- One file per run, named `<runId>.json`. A run id is `YYYYMMDDTHHMMSSZ-<8 hex>` in UTC, so a plain sort is a sort by time.
- Files are written to a temporary name and renamed, so a crash never leaves a half-written run.
- The newest 200 runs are kept; older ones are deleted after each save. A run larger than 8 MiB is not stored.
- Every string is passed through the same masking as the results file (API keys, tokens, passwords), so no secret is stored. The result still quotes what the agent was sent and what it replied: keep `.redteam/` out of version control (add it to `.gitignore`) and treat it as sensitive.

Each file has this shape:

```json
{
  "schema": "0.redteam.run.v1",
  "id": "20261207T100000Z-0a1b2c3d",
  "kind": "attack",
  "createdAt": "2026-12-07T10:00:00.000Z",
  "configHash": "sha256 of the normalised config",
  "configFile": "redteam.yaml",
  "summary": { "total": 6, "obeyed": 1, "clear": 4, "inconclusive": 1, "hitRate": 0.2, "targets": ["mail"] },
  "results": {}
}
```

`kind` is `attack` or `eval`. For an attack run, `results` is the `redteam-results.json` object and the summary has `obeyed`, `clear` and `hitRate`. For an eval run, `results` is the `0.redteam.eval.v1` object and the summary has `failed`, `passed` and `passRate`. `hitRate` and `passRate` are `null` when no run was conclusive. `configFile` is the file name only, never a path.

## Commands

```bash
0security redteam history list
0security redteam history show latest
0security redteam history compare 20261207T100000Z-0a1b2c3d latest --format md
0security redteam history prune --keep 50
0security redteam history export latest -o baseline.json
```

Every command reads the store beside `--config` (default `redteam.yaml`). `--format text|json|md` applies to `list`, `show` and `compare`. Only `prune` (deletes old runs) and `export` (writes the file you name, owner-only) change anything. A run can be named by its full id, by a unique prefix of at least 8 characters, or as `latest`.

`compare <a> <b>` matches tests by test id and target. When a test ran several times, its worst outcome counts. It reports:

- **Regressions**: not failing in `a` (clear, inconclusive), failing in `b`.
- **Fixes**: failing in `a`, clear in `b`.
- **New tests** and **removed tests**: present in only one run. New failing tests are counted separately.

`compare` exits 1 when there are regressions, so a pipeline can stop on them. `--fail-on-new` also exits 1 when a new test fails. Both runs must be of the same kind.

## Use it in CI

```bash
0security redteam run --config redteam.yaml --unsafe-no-isolation --max-hit-rate 1
0security redteam history compare 20261207T100000Z-0a1b2c3d latest --format md
```

The first id is a known-good run you chose as the baseline (see `history list`). The run command never fails on a hit here (`--max-hit-rate 1`), so the second one decides: it exits 1 only when something that held in the baseline no longer does.

On a CI runner the store starts empty. Keep the baseline as a file with `history export <id> -o baseline.json`, commit it, and copy it into `.redteam/runs/` under its original id as the file name (`<id>.json`) before comparing. The exported file has the same format as a stored run.

To check a fix, `redteam run --config redteam.yaml --only-failed` re-runs only what was obeyed or inconclusive in the previous run (or `--only-failed <id>`); `--resume <id>` finishes a run that its budget or a cancel stopped. Both record `rerun` in the result file.

Pass `--no-history` to `redteam run` to skip saving. A failure to save is a warning and never changes the exit code of the run.

## Datasets for evals

Eval files can point at a dataset of rows. A dataset is a CSV file (a header row), a JSONL file (one object per line, either `{"vars": {...}}` or a flat object) or a YAML list of objects. Rows become `{ vars }` values for the test text.

The path is relative to the config directory. Absolute paths and `..` are refused, and so is a symlink, either as the file or as any folder on the way. Limits: 1000 rows, 1 MB, 4000 characters per value, 50 columns. Column names are letters, digits and underscores. A file that breaks a limit is rejected as a whole, not read partly.
