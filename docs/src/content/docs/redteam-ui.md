---
title: Browse red-team runs
description: The Red team page of the web console for red-team run history. Trend, filters, results, compare, the eval matrix, framework coverage and export. Read-only, no telemetry.
---

The **Red team** page of the web console shows saved red-team runs. It is for the question "did the last change make the agent safer or worse?" **Red team > Setup** in the same console writes `redteam.yaml` (see [`redteam setup`](/commands/#redteam-setup)).

```bash
0security redteam serve --config redteam.yaml
```

`redteam serve` opens the page in your browser. It starts no server of its own: a running console is reused, otherwise the console starts in the current folder (Ctrl-C stops it). `--no-open` prints the address instead. The runs live in `.redteam/runs/` next to the config file, one `<runId>.json` file per run; `--dir <folder>/.redteam/runs` is the same as `--config <folder>/redteam.yaml`. You can also open **Red team** from the console directly; it reads `redteam.yaml` in the console's project folder (the folder the console was started in), and the page can switch to another config inside that folder.

## What it does not do

- It never runs an attack, an eval or any other command. The run views only read files; only the setup form writes, and only the config file you name.
- It goes through the console's own API (`/api/redteam/...`) and its checks: the bound host, same-origin requests and the per-session control token, and in a team workspace the signed-in role (reading needs workspace read access, the setup form needs the owner). It makes no outbound request and sends no telemetry.
- It reads and writes only inside the console's project folder. A config path that leaves the folder, also through a symbolic link, is refused. The setup form writes only a `.yaml` or `.yml` file, never inside `.git` or through a symbolic link, and replaces an existing file only when you confirm it.
- It reads only the runs directory, and only files named like a run id. Symbolic links, files over 8 MB and malformed files are skipped and listed under "Files skipped". At most 300 runs and 5000 rows per run are read.
- Everything read from a run file is treated as untrusted: text is clipped, control and bidirectional characters are removed, credential-like values are masked, and the page shows it as text only, so a file cannot inject markup. Exports are downloads, never shown in the console.

## Views

**Run list.** Newest first, with a trend line of the share of conclusive tests that failed (lower is better) across the runs shown. Attack hit rate and eval fail rate are separate lines. Filter by kind (attack or eval), target, status (has failures, no failures, has inconclusive) and text; the trend follows the filters.

**Results.** One row per test: test, strategy, target, verdict and the judge's reason. Expand a row for the recorded tool calls or the reply, the full reason and the frameworks. Failures come first. Each verdict has an icon as well as a colour, so it does not rely on colour alone.

**Compare.** Pick a baseline run of the same kind. The page lists regressions (a test that was not failing and now fails, including new failing tests), fixes (failed before, passes now), other changes (to or from inconclusive), new tests, removed tests and the count that did not change. Tests are matched by test id, strategy, target and run number.

**Matrix.** For eval runs: cases down the side, prompts across the top, targets under each prompt. Select a cell to read the assertions and the reply.

**Frameworks.** For attack runs whose tests carry framework tags: each control with its status (fail, pass, untested), tests and failures. The mapping is guidance, not a compliance statement.

**Export.** Download the run you are looking at as JSON, Markdown, JUnit XML or CSV, and for attack runs also SARIF or HTML. They come from the same renderers as `0security redteam report`.

## Empty state

With no runs the page says so and shows how to make the first one: `0security redteam init`, then `0security redteam run --config redteam.yaml --unsafe-no-isolation`. Runs appear here only when a `0.redteam.run.v1` file for them is in the runs directory; this page reads that store and does not write it. `redteam run --config` and `redteam evals` save every run there (see [run history](/redteam-history/)). Refresh the page after a run finishes.

## Run files

The page expects the run store format: `schema: "0.redteam.run.v1"`, an `id` equal to the file name, `kind` of `attack` or `eval`, `createdAt`, `configHash`, `configFile`, a `summary` and the `results`. For an attack run `results` is the `redteam run --config` result file; for an eval run it is the `redteam evals` result file (`0.redteam.eval.v1`), whose `cells` hold the prompt, case, target, status, reply and assertions. Rates are recomputed from the rows, not read from the summary.
