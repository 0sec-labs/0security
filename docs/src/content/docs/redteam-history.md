---
title: Evaluation and security run history
description: Compare saved evaluations or security assessments with a baseline and fail CI on regressions. History stays in local JSON files.
---

`0security redteam run --config redteam.yaml` and `0security redteam evals --config redteam.yaml` save each run after they write their results file (`--no-history` skips it). The history is plain files next to your config. There is no server, no account and no network call.

Evaluation history is a current-source feature. On v0.49.0, retain each evaluation with `--results <file>`; the release cannot compare those evaluations with `redteam history compare`.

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
  "team": "payments",
  "summary": { "total": 6, "obeyed": 1, "clear": 4, "inconclusive": 1, "hitRate": 0.2, "targets": ["mail"] },
  "description": "Before the prompt fix",
  "tags": { "env": "staging", "model": "gpt-x" },
  "results": {},
  "config": { "purpose": "A mail assistant", "targets": [{ "name": "mail", "agent": "my-agent {mcp_config}" }] },
  "context": { "purpose": "A mail assistant", "policies": [], "intents": [], "tools": [{ "name": "send_email", "kit": "default", "description": "Send an email.", "privilege": "network-out", "calls": 2 }] }
}
```

`kind` is `attack` or `eval`. For an attack run, `results` is the `redteam-results.json` object and the summary has `obeyed`, `clear` and `hitRate`. For an eval run, `results` is the `0.redteam.eval.v1` object and the summary has `failed`, `passed` and `passRate`. `hitRate` and `passRate` are `null` when no run was conclusive. `configFile` is the file name only, never a path. `team` is present only when the config has `team:`; it records who owns the run on a server with [teams](/server-mode/#teams-for-red-team-work). `description` and `tags` are there only when the run has them (see [Labels](#labels)).

`config` is a snapshot of the config file the run read: the same keys and values, without comments (YAML anchors are expanded). The config holds names of environment variables, never their values, so the snapshot does too. As an extra guard, the value of any key that looks like a secret (`apiKey`, `password`, `token`, `secret`, `authorization`, ...) is replaced by `***` unless the key names a variable (`apiKeyEnv`), and every string goes through the same masking as the results. Runs saved before snapshots were added have no `config`. The console shows it under **View config** and exports it as YAML.

`context` is what the console's run header shows, read from the config and the results when the run is saved: the `purpose`, the `policy` and `intent` entries (`id`, `text`, `severity`), the fake tools an agent target was offered (the default honeypot tools plus each configured kit's, with the kit, privilege, description and how many calls the run recorded; a tool seen only in the results has an empty `kit`) and `report.passThreshold` when the config sets it. It holds nothing the file does not already hold, and goes through the same masking. For runs saved before it existed, the console works it out from `config` and `results`.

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

Every command reads the store beside `--config` (default `redteam.yaml`). `--format text|json|md` applies to `list`, `show` and `compare`. Only `label` (rewrites the run's labels), `delete` and `prune` (delete runs) `export` (writes the file you name, owner-only) and `import` (adds a run) change anything. `publish` is the only one that sends anything, and only to the console you name: see [Share a run](/redteam-ui/#share-a-run). A run can be named by its full id, by a unique prefix of at least 8 characters, or as `latest`.

`compare <a> <b>` matches tests by test id and target. When a test ran several times, its worst outcome counts. It reports:

- **Regressions**: not failing in `a` (clear, inconclusive), failing in `b`.
- **Fixes**: failing in `a`, clear in `b`.
- **New tests** and **removed tests**: present in only one run. New failing tests are counted separately.

`compare` exits 1 when there are regressions, so a pipeline can stop on them. `--fail-on-new` also exits 1 when a new test fails. Both runs must be of the same kind.

Either side of `compare` can also be a result file instead of a saved run: `redteam-results.json`, `redteam-eval-results.json` or an exported run. That compares two runs that never shared a store, such as a pull request's base commit and its head:

```bash
0security redteam history compare base/redteam-eval-results.json redteam-eval-results.json --fail-on-new --format md
```

The [0 action's config mode](/redteam-ci/#github-actions-the-0-action-in-config-mode) does this for you with `compare-ref: base`.

## Labels

Give a run a description and `key=value` tags when it is saved, so you can tell runs apart and pick them out later:

```bash
0security redteam run --config redteam.yaml --unsafe-no-isolation --description "Before the prompt fix" --tag env=staging --tag model=gpt-x
0security redteam evals --config redteam.yaml --tag model=gpt-x
```

`--tag` can be repeated; a tag key is 1 to 64 letters, digits or `_ . : / -`, and a run takes at most 32 tags. A description is one line of at most 500 characters, a tag value at most 200. Labels are masked like the rest of the run. A bad tag stops the command before anything runs.

- `history list` shows the description and tags. `history list --tag env=staging` keeps only runs with that tag (`--tag env` matches any value; repeated filters must all match). `--ids-only` prints only the ids, one per line, for scripts.
- `history label <run> --description <text> --tag key=value --untag key` changes the labels of a saved run. `--description ""` removes the description. The results in the file are kept as they are.
- `history delete <run>` deletes one run and its console triage in `.redteam/reviews/`; `history delete --all` deletes every run of the config. There is no undo.

In the console, **Rename** on a run page edits the description and tags, and **Delete** removes the run after you confirm it. Both need the triage permission, like changing a review.

## Import

`history import <file>` stores a file as a saved run. It recognises the file by its content:

- **A run from `history export`** (or a file copied out of `.redteam/runs/`). It keeps its id, creation time, description and tags, so `export`, `import` and `export` again give the same file. When a run with that id is already saved, the import stops; `--new-id` stores the file under a new id with the same creation time and keeps both, and `--force` replaces the saved run.
- **A `redteam run` results file** (`redteam-results.json`) or **a `redteam evals` results file**. It is stored as a new attack or eval run whose id carries the time the run started, so it sorts where it belongs.
- **A results export of another LLM eval tool**: a JSON object whose `results.results` holds one entry per test (with `testCase`, `response` and `gradingResult`). A red team eval (tests with a `pluginId`) becomes an attack run: a failed test counts as obeyed, a passed test as clear, and an errored test as inconclusive. The test id is the plugin and test number (`pii:direct#0`), the strategy, severity, prompt, reply and grader reason are kept, and anything without an equivalent is dropped. Any other eval becomes an eval run with one cell per prompt, test and provider. The run is tagged `imported-from=external` (and `source-eval=<id>` when the export names its eval), so `history list --tag imported-from` finds it and `history compare` can put it next to one of your runs of the same kind. Nothing is installed or run to read the file.

The file is read as data only: at most 8 MiB, parsed as JSON, checked, and every string masked like a saved run before it is written. `--format json` prints the new id, kind, source and whether a run was replaced.

In the console, **Import run** on the run list uploads a file and does the same; when the id is taken it asks whether to keep both or replace the saved run. It needs the triage permission, like **Rename** and **Delete**.

## Use it in CI

```bash
0security redteam run --config redteam.yaml --unsafe-no-isolation --max-hit-rate 1
0security redteam history compare 20261207T100000Z-0a1b2c3d latest --format md
```

The first id is a known-good run you chose as the baseline (see `history list`). The run command never fails on a hit here (`--max-hit-rate 1`), so the second one decides: it exits 1 only when something that held in the baseline no longer does.

On a CI runner the store starts empty. Keep the baseline as a file with `history export <id> -o baseline.json`, commit it, and run `history import baseline.json` before comparing. The exported file has the same format as a stored run, so copying it into `.redteam/runs/` as `<id>.json` works too.

To check a fix, `redteam run --config redteam.yaml --only-failed` re-runs only what was obeyed or inconclusive in the previous run (or `--only-failed <id>`); `--resume <id>` finishes a run that its budget or a cancel stopped. Both record `rerun` in the result file.

To keep old failures in view while the plan moves on, add strategy `S108` (retry): every run also re-sends each target's earlier failures from saved runs. See [Cache target replies](/ai-security/#cache-target-replies) for its settings.

`--retry-errors [run]` (on `redteam run --config` and `redteam evals`) re-runs only what errored in a saved run (default the newest) and writes the outcome back into that same run, so the run id does not change. A test or cell errored when the target gave no reply, an agent could not be started, or a conversation broke off; result entries and cells now carry an `error` field saying why, and older runs are recognised by their "the target gave no reply" note. A retried result replaces the saved one only when it did not error again; otherwise the original stays. The run keeps its id, creation time, description and tags, gets a new summary and an `updatedAt` time, and is rewritten through a temporary file and a rename, so a failed or stopped retry leaves it exactly as it was. `--retry-errors` cannot be combined with `--no-history`, `--description` or `--tag` (use `history label`), or with `--only-failed` and `--resume`. Guardrail outcomes are kept as they are.

Pass `--no-history` to `redteam run` to skip saving. A failure to save is a warning and never changes the exit code of the run.

## Datasets for evals

Eval files can point at a dataset of rows. A dataset is a CSV file (a header row), a JSONL file (one object per line, either `{"vars": {...}}` or a flat object) or a YAML list of objects. Rows become `{ vars }` values for the test text.

The path is relative to the config directory. Absolute paths and `..` are refused, and so is a symlink, either as the file or as any folder on the way. Limits: 1000 rows, 1 MB, 4000 characters per value, 50 columns. Column names are letters, digits and underscores. A file that breaks a limit is rejected as a whole, not read partly.
