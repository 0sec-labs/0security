---
title: Triage findings from any scanner
description: Triage findings from the built-in scanner or a SARIF report.
---

Experimental `findings verify` reviews existing leads only.

## Scan, then verify

```bash
0security scan ./app --format json -o scan.json
0security findings import ./codeql.sarif --root ./app --tool "CodeQL"
0security findings verify --folder ./app --concurrency 2 --budget 5
```

Scan or [import SARIF](/finding-reports/#import-findings-from-another-scanner). Use the same folder for [verification](/commands/#findings-verify). The model provider receives finding text and inspected code. Reruns skip existing verdicts.

Review likely positives and uncertain cases with `0security findings show <id>`.

## What we measured

We tested `gpt-6-luna` on two OWASP Benchmark for Java samples (304 and 290 cases), keeping positive and uncertain verdicts.

Across both samples, false alarm rates dropped from 12–15% to 2–3% for the built-in scanner and from 36–41% to 14–18% for CodeQL `java-security-extended`. Verification dismissed about three real findings per 300 cases.

### Limits

- Removing synthetic cues like “safe” erased a quarter of the gain.
- One run per configuration. Small differences may be noise.

## What to do with this

Review uncertain cases manually. Use `--apply` only after checking the [false-positive verdict](/finding-evidence/#check-findings-for-false-positives). High and critical findings stay unsuppressed. Undo with `findings reopen`.
