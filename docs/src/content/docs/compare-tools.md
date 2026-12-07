---
title: Compare tools on one repository
description: Scan one small repository with each tool, write a reviewable sheet of the findings, and judge them by hand.
---

## Pin the repository

This compares findings by hand; it is not a benchmark. Do not edit the folder while the tools run.

```bash
git clone https://github.com/acme/small-app && cd small-app
git checkout 3f2a9c1
git status --short   # must be empty
```

## Scan and write the sheet

```bash
0security scan . --model gpt-6-luna --budget 1 --evaluation-sheet ../sheets/0security
```

The folder must be outside the repository, and new or empty. Otherwise the scan is refused before anything is spent; `--overwrite-sheet` replaces the four sheet files. The sheet can quote scanned files: treat it like the repository.

From stored findings (cost, model, scanner versions and coverage show `not recorded`):

```bash
0security findings export --scan <scan-id> --format sheet -o ../sheets/again --source .
```

## Add the other tools

Run each on the same commit. `0security findings import` reads SARIF, so tools that write it can use `--format sheet`.

## Judge

In `review.csv`, mark each row `true positive`, `false positive` or `unsure`, with the reason in `notes`. Two reviewers first check the README list hash matches.

- Status `refused` in `run.json` means nothing was reviewed; an empty list is not a clean result.
- Check the coverage line in `run.json`: a tool that reports little may have reviewed little.
