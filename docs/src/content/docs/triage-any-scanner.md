---
title: Triage findings from any scanner
description: Scan, then verify. Use leads from the built-in scanner or from another tool's SARIF, let 0 check each one, keep true-positive and uncertain, and read the measured results with their limits.
---

`findings verify` checks each scanner lead with a fresh model thread that reads the code. It is experimental and never adds bugs the scanner missed.

## Scan, then verify

1. Get leads from the built-in scanner or from another tool's SARIF:

   ```bash
   0security scan ./app --format json -o scan.json
   0security findings import ./codeql.sarif --root ./app --tool "CodeQL"
   ```

   `findings import` reads SARIF 2.1.0 (CodeQL, Semgrep, ZAP, Strix, Nuclei and others) and executes nothing in the file. `--root` is the folder that was scanned, so absolute paths become repository paths. See [Import findings from another scanner](/findings/#import-findings-from-another-scanner).

2. Verify, passing the scanned folder so the threads can read the code:

   ```bash
   0security findings verify --folder ./app --concurrency 2 --budget 5 --per-finding 0.1 --no-variants
   ```

   | Flag | Meaning | Default |
   | --- | --- | --- |
   | `--budget` | Total spend in USD for the run | 2 |
   | `--per-finding` | Spend cap for one finding, in USD | 0.3 |
   | `--concurrency` | Threads at the same time (1 to 3) | 1 |
   | `--no-variants` | Do not hunt for the same bug at other sites after a true-positive verdict | off |

   Each thread sees only the finding's text and reads the code. It records a verdict: true-positive, false-positive, fixed, uncertain or duplicate (no verdict counts as uncertain). A re-run skips findings that already have one, so restart after a transport error. See [Check findings for false positives](/findings/#check-findings-for-false-positives) and [findings verify](/commands/#findings-verify).

3. Keep true-positive and uncertain; set aside the rest. `0security findings list` and `0security findings show <id>` print each verdict and its reasoning.

A verdict is advice: severity and status change only with `--apply`, which never suppresses critical or high findings. `findings reopen` undoes a suppression.

Dropping uncertain lost real bugs in the measurements below.

## What we measured

Leads imported into 0, verified with `gpt-6-luna`, scored against the OWASP Benchmark for Java answer key, keeping true-positive and uncertain.

### Limits

- The benchmark is synthetic. Safe cases often contain cues such as the word "safe" in a comment or string. With those removed, about a quarter of the gain disappears; that cue-free score is the better estimate for real code.
- Sample A has 304 cases and B has 290, from one benchmark, so B is a weak holdout. Each configuration ran once; a few cases of difference is noise.
- Verification can only keep recall or lower it. It wrongly dismissed a real finding about three times per 300 cases.
- One model, one benchmark: not your repository's result.

### Built-in scanner leads

| Sample | Score before | Score after | False alarm rate before | False alarm rate after | Real cases dropped |
| --- | --- | --- | --- | --- | --- |
| A | 0.763 | 0.862 | 0.151 | 0.033 | 3 |
| B | 0.822 | 0.902 | 0.122 | 0.020 | 3 |

Cue-free, sample A reached 0.836.

### CodeQL leads

The `java-security-extended` suite, filtered to the sample files, found every real case on A.

| Sample | Score before | Score after | Recall after | False alarm rate before | False alarm rate after |
| --- | --- | --- | --- | --- | --- |
| A | 0.592 | 0.822 | 1.000 | 0.408 | 0.178 |
| B | 0.642 | 0.851 | 0.993 | 0.358 | 0.142 |

Cue-free, sample A scored 0.750 to 0.770. Keeping only true-positive lost 10 real cases on A and 6 on B, all uncertain; keeping both lost none on A and one on B.

### SonarQube Community leads

Converted from its issue list, as it has no SARIF export. Lead recall was 0.368 on A and 0.394 on B. On A, verification cut the false alarm rate from 0.125 to 0.053 and raised the score from 0.243 to 0.316; recall did not change.

### Cost and speed

- About a tenth of a cent per finding ($0.413 for 425 CodeQL findings on A).
- About 10 findings a minute at `--concurrency 2`.

### Real vulnerabilities

39 real Java vulnerabilities from Vul4J, scanned before the fix. A hit is a finding of the right weakness class in a file the fix changed.

| Scanner | Hits on 39 |
| --- | --- |
| Semgrep OSS | 2 |
| foxguard, the built-in pattern scanner | 7 |
| Model scan (`0security scan`), told which package to scan | 10 |

The model scan was told the package of the fix, so 10 is an upper bound. One run, projects from 2013 to 2019; repeat runs vary by two or three, and the interval is roughly 14% to 42%. The scan's own triage also rejected two real flaws it had found.

## What to do with this

- Use verification to cut review time, not to decide that code is safe. A person decides the uncertain findings.
- Use `--apply` only for low and medium findings, and read the reasoning first.
- Run more than one scanner, and scan with the model too.
