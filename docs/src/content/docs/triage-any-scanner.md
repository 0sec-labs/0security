---
title: Triage findings from any scanner
description: Scan, then verify. Use leads from the built-in scanner or from another tool's SARIF, let 0 check each one, keep true-positive and uncertain, and read the measured results with their limits.
---

`findings verify` re-checks each lead with a fresh model thread that reads the scanned folder. It is experimental and never adds bugs the scanner missed.

## Scan, then verify

```bash
0security scan ./app --format json -o scan.json
0security findings import ./codeql.sarif --root ./app --tool "CodeQL"
0security findings verify --folder ./app --concurrency 2 --budget 5
```

- `findings import` reads SARIF 2.1.0 and executes nothing in the file. `--root` is the scanned folder. See [Import findings from another scanner](/findings/#import-findings-from-another-scanner).
- Each thread sees only the finding's text and the files, and records true-positive, false-positive, fixed, uncertain or duplicate. A re-run skips findings that have a verdict.
- The threads send the finding text and the code they read to the model provider.
- Defaults: `--budget` 2 USD per run, `--per-finding` 0.3 USD, `--concurrency` 1 (max 3). A true-positive also starts a variant hunt; `--no-variants` turns it off. All flags: [findings verify](/commands/#findings-verify).
- Keep true-positive and uncertain, then read the reasoning with `0security findings show <id>`. Dropping uncertain lost real bugs in the measurements below.

A verdict is advice. Severity and status change only with `--apply`, which never suppresses critical or high findings. `findings reopen` undoes a suppression. See [Check findings for false positives](/findings/#check-findings-for-false-positives).

## What we measured

Leads verified with `gpt-6-luna`, scored on the OWASP Benchmark for Java, keeping true-positive and uncertain. Samples A (304 cases) and B (290 cases).

| Leads from | Sample | Score before | Score after | False alarm rate before | False alarm rate after |
| --- | --- | --- | --- | --- | --- |
| Built-in scanner | A | 0.763 | 0.862 | 0.151 | 0.033 |
| Built-in scanner | B | 0.822 | 0.902 | 0.122 | 0.020 |
| CodeQL `java-security-extended` | A | 0.592 | 0.822 | 0.408 | 0.178 |
| CodeQL `java-security-extended` | B | 0.642 | 0.851 | 0.358 | 0.142 |

- Verification wrongly dismissed a real finding about 3 times per 300 cases.
- Cost: about a tenth of a cent per finding, about 10 findings a minute at `--concurrency 2`.

### Limits

- The benchmark is synthetic and its safe cases carry cues such as the word "safe". Without them about a quarter of the gain disappears.
- One model, one benchmark, one run per configuration: a few cases of difference is noise, and it is not your repository's result.

## What to do with this

- Use verification to cut review time, not to declare something safe. A person decides the uncertain findings.
- Use `--apply` only for low and medium findings, after reading the reasoning.
- Run more than one scanner, and scan with the model too.
