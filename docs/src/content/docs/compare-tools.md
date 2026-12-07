---
title: Compare tools on one repository
description: Scan one small repository with each tool, write a reviewable sheet of the findings, and judge them by hand.
---

Run each tool on the same small repository and judge the findings by hand. This is a way to look at findings together, not a benchmark.

## Pin the repository

Every tool must read the same code. Check out one commit and do not edit the folder while the tools run.

```bash
git clone https://github.com/acme/small-app && cd small-app
git checkout 3f2a9c1
git status --short            # empty; an uncommitted change is recorded in the sheet as a caveat
```

## Scan and write the sheet

```bash
0security scan . --model gpt-6-luna --budget 1 --evaluation-sheet ../sheets/0security
```

The folder must be outside the repository and new or empty. A folder that already has files is refused before anything is spent; add `--overwrite-sheet` to replace the four sheet files (other files are left alone). The folder gets `review.csv`, `findings.json`, `run.json` and `README.md`. `run.json` holds the command, CLI version, commit, model, cost, time, scanner versions and coverage.

To write a sheet later from stored findings:

```bash
0security findings export --scan <scan-id> --format sheet -o ../sheets/0security-again --source .
```

This sheet shows `not recorded` for cost, model, scanner versions and coverage, which the findings database does not keep.

## Add the other tools

Run each tool on the same commit and put its findings in the same columns: location, severity, title and the tool's explanation. Judge all rows in one spreadsheet and, where you can, hide which tool wrote which row. Keep each tool's cost, time and version next to its rows. `0security findings import` reads SARIF, so tools that write it can also go through `--format sheet`.

## Judge

In `review.csv`, read the code at each location and mark exactly one of `true positive`, `false positive` or `unsure`, with the reason in `notes`. Two reviewers should first check that the list hash in the README matches. Where they disagree, read the code together and record why.

## What the result means

- The marks are these reviewers' opinion about this repository.
- A run the model provider refused has status `refused` in `run.json` and the README. It reviewed nothing, so its empty list is not a clean result.
- A tool that reports little may have reviewed little. Check the coverage line in `run.json`.
- Counting real flaws that no tool found needs a labelled answer key, which is a different job.
- `not verified` means nothing checked the finding. A model's explanation of a fix has not been tried.
