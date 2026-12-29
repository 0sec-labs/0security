---
title: Compare tools on one repository
description: Compare scanner findings by hand on the same revision.
---

## Pin the repository

Replace the repo and commit. Keep the checkout clean across scans.

```bash
git clone https://github.com/acme/small-app && cd small-app
git checkout 3f2a9c1
git status --short   # must be empty
```

## Scan and write the sheet

```bash
0security scan . --model gpt-6-luna --budget 1 --evaluation-sheet ../sheets/0security
```

Use an empty folder outside the repo. `--overwrite-sheet` replaces all four files. Protect source excerpts in the sheet.

From stored findings (cost, model, scanner versions and coverage show `not recorded`):

```bash
0security findings export --scan <scan-id> --format sheet -o ../sheets/again --source .
```

## Add the other tools

Run each on the same commit. `0security findings import` reads SARIF, so tools that write it can use `--format sheet`.

## Judge

For two reviewers, compare the README list hashes first. In `review.csv`, mark each row `true positive`, `false positive` or `unsure`. Explain why in `notes`.

- In `run.json`, `refused` means the review never ran.
- Check coverage before comparing counts.
