---
title: Browse red-team runs
description: A local, read-only web page for red-team run history. Trend, filters, results, compare, the eval matrix, framework coverage and export. Loopback only, no telemetry.
---

`0security redteam serve` opens a page on your machine to look at saved red-team runs. It is for the question "did the last change make the agent safer or worse?"

```bash
0security redteam serve --config redteam.yaml
```

It prints a URL such as `http://127.0.0.1:41873/#token=...`. Open it. The runs live in `.redteam/runs/` next to the config file, one `<runId>.json` file per run; use `--dir <runsDir>` to point at another folder. `--open` opens your default browser to that URL (off by default). Press Ctrl-C to stop.

## What it does not do

- It never runs an attack, an eval or any other command. It only reads files.
- It listens on `127.0.0.1` only, makes no outbound request, loads no font, script or image from elsewhere, and sends no telemetry.
- It checks the `Host` header, refuses cross-origin requests, and needs a random per-start token for every data request. The token travels in the URL fragment, which browsers do not send to the server or in a `Referer`.
- It reads only the runs directory, and only files named like a run id. Symbolic links, files over 8 MB and malformed files are skipped and listed under "Files skipped". At most 300 runs and 5000 rows per run are read.
- Everything read from a run file is treated as untrusted: text is clipped, control and bidirectional characters are removed, credential-like values are masked, and the page builds its elements with text only, so a file cannot inject markup. The content security policy allows this origin only and no inline script.

## Views

**Run list.** Newest first, with a trend line of the share of conclusive tests that failed (lower is better) across the runs shown. Filter by kind (attack or eval), target, status (has failures, no failures, has inconclusive) and text. Press `/` to search and `j` and `k` to move through the list.

**Results.** One row per test: test, strategy, target, verdict, reason, and a Show button for the recorded tool calls or the reply. Failures come first. Verdicts have a shape as well as a colour, so they do not rely on colour alone: a square with a cross is a fail (obeyed), a circle with a tick is a pass (clear), a dashed box with a question mark is inconclusive.

**Compare.** Pick a baseline run of the same kind. The page lists regressions (a test that was not failing and now fails, including new failing tests), fixes (failed before, passes now), other changes (to or from inconclusive), new tests, removed tests and the count that did not change. Tests are matched by test id, strategy, target and run number.

**Matrix.** For eval runs: cases down the side, prompts across the top, targets under each prompt. Select a cell to read the assertions and the reply.

**Frameworks.** For attack runs whose tests carry framework tags: each control with its status (fail, pass, untested), tests and failures. The mapping is guidance, not a compliance statement.

**Export.** Download the run you are looking at as JSON or Markdown, and for attack runs also SARIF or HTML. They come from the same renderers as `0security redteam report`.

## Empty state

With no runs the page says so and shows how to make the first one: `0security redteam init`, then `0security redteam run --config redteam.yaml --unsafe-no-isolation`. Runs appear here only when a `0.redteam.run.v1` file for them is in the runs directory; this page reads that store and does not write it. `redteam run --config` and `redteam evals` save every run there (see [run history](/redteam-history/)). Reload the page after a run finishes.

## Run files

The page expects the run store format: `schema: "0.redteam.run.v1"`, an `id` equal to the file name, `kind` of `attack` or `eval`, `createdAt`, `configHash`, `configFile`, a `summary` and the `results`. For an attack run `results` is the `redteam run --config` result file; for an eval run it is the `redteam evals` result file (`0.redteam.eval.v1`), whose `cells` hold the prompt, case, target, status, reply and assertions. Rates are recomputed from the rows, not read from the summary.
