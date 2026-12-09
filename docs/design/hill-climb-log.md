# Hill-climb log: model-layer scan, strict F1 on the hard fixtures

> The benchmark harness, its fixtures and their answer keys are maintained in a private repository, so that fixtures with public answer keys do not leak into tuning. Paths such as `bench/...` below are relative to that harness, not to this repository. This page keeps the method, the numbers and the caveats.

Goal: more real bugs with fewer false positives at a sane cost, measured with the harness in `bench/compare/`. Model `gpt-6-luna` through `chatgpt-codex`, fresh `HOME` per run, `--concurrency 3` (one scan at a time, so at most 3 concurrent model threads). Tuning sets: java-ledger, ts-workspace, DVNA, VAmPI. Held out and run once at the start on the unmodified baseline: variants-tenant, NodeGoat, Juice Shop, the 547 held-out OWASP ids. Raw results: `bench/compare/results/hill-climb/` (`baseline`, `baseline-extra`, `iter1`, `iter2`, `replay`). Summaries: `node bench/compare/hillclimb.mjs <folder> [--complete-only]`.

The raw per-run traces are no longer kept in this repository. The numbers in this log are the record.

**Result: nothing beat the noise. No scan-behaviour change is kept and none is recommended for merge.** This PR carries tooling, the Foxguard reconciliation and this log only.

Primary metric: strict F1 = 2PR/(P+R), R = planted bugs credited / planted, P = credited findings / all findings (a lower bound on precision: real extras the key does not list count against it). Averaged over the two hard tuning fixtures.

## A correction to an earlier reading (read this first)

The first comparison said iter1 moved F1 from 0.35 to 0.57 and recommended keeping it. That was wrong, for two reasons:

1. **Half of the first baseline runs timed out and were scored as zero.** 6 of the 12 baseline tuning runs (3 of 6 hard) ended `failed (no report)` after 3,300 to 5,700 s while another session's work had the machine at load average about 48; a zero-finding run drags recall, precision and F1 to 0 and inflates the standard deviation. The iter1 and iter2 queues ran at load 3 to 8 and had no such failures. The baseline's later repeats (same build, lower load) behave like iter1.
2. **The tool let held-out variants-tenant into the "hard" mean.** `hillclimb.mjs` averaged every hard fixture present. It now defaults to java-ledger and ts-workspace only (test added).

Both are fixed in the tool, and the comparison below is redone.

## Corrected hard-fixture baseline and comparison

Baseline = unmodified `main` at the start (CLI 0.47.x), repeats r1 to r6 per fixture (r1 to r3 first, r4 to r6 added later on the same build to resolve the confound). iter1 and iter2 = r1 to r3. Mean ± sample sd over runs.

| view | arm | runs | recall | strict precision | F1 | tokens (M) | not complete / failed with no report |
|---|---|---|---|---|---|---|---|
| all runs, failed scored as zero | baseline | 12 | 0.66 | 0.33 | 0.44 ± 0.27 | 7.7 | 7 / 3 |
| | iter1 | 6 | 0.88 | 0.43 | 0.57 ± 0.06 | 10.0 | 1 / 0 |
| | iter2 | 6 | 0.78 | 0.41 | 0.51 ± 0.08 | 10.0 | 3 / 0 |
| runs that wrote a report | baseline | 9 | 0.88 | 0.44 | 0.58 ± 0.08 | 10.2 | 4 / 0 |
| | iter1 | 6 | 0.88 | 0.43 | 0.57 ± 0.06 | 10.0 | 1 / 0 |
| | iter2 | 6 | 0.78 | 0.41 | 0.51 ± 0.08 | 10.0 | 3 / 0 |
| complete runs only | baseline | 5 | 0.88 | 0.46 | 0.60 ± 0.08 | 9.3 | 0 / 0 |
| | iter1 | 5 | 0.88 | 0.43 | 0.58 ± 0.07 | 8.6 | 0 / 0 |
| | iter2 | 3 | 0.83 | 0.41 | 0.55 ± 0.11 | 9.3 | 0 / 0 |

Per fixture, runs that wrote a report: java-ledger F1 0.64 ± 0.03 (baseline, n=5) vs 0.63 ± 0.01 (iter1) vs 0.56 ± 0.09 (iter2); ts-workspace 0.51 ± 0.06 (baseline, n=4) vs 0.52 ± 0.04 (iter1) vs 0.45 ± 0.02 (iter2).

The "all runs" row shows the apparent gain of iter1 (+0.14), which is below the baseline sd (0.27) and is entirely the failed baseline runs. On runs that produced a report the gain is -0.01 (iter1) and -0.08 (iter2); on complete runs only -0.03 and -0.06, against baseline sds of 0.08. **Keep rule (gain above one baseline sd, cost within 25 percent): not met in any view for either change.**

Other facts worth keeping:

- **The scan itself is the same quality when it finishes.** About 0.88 recall (9 of 10 planted bugs) and strict precision 0.44 to 0.49, 18 to 25 findings, 7 to 16M tokens and 8 to 17 minutes, on both fixtures.
- **ts-workspace baseline repeats r4 to r6 all ended partial** ("thread failed": 19, 23 and 35 entry points not reached) at low machine load, still with 8 to 9 of 10 found. Partial coverage on that fixture is a reliability problem of the product, not only of the machine, and is a candidate for a follow-up. It overlaps the work in #881 (retries, truthful coverage).
- **Cost is high and variable**: java-ledger 5 to 10M tokens, ts-workspace 8 to 17M per run.
- **Apps (tuning), complete runs**: DVNA 9/17 (baseline r2, r3) vs 9, 8, 10 (iter1) vs 9, 11, 9 (iter2); VAmPI 5 to 6 of 9 in all arms. Differences are within one or two items.

## Iterations

| # | hypothesis | diff | before (baseline) | after | decision |
|---|---|---|---|---|---|
| 0 | The two Foxguard OWASP numbers (22 percent, 91 percent) disagree | Reconciliation in the internal scanner comparison (no longer in this repository): Foxguard build and averaging, not the scorer or `--config` isolation | n/a | n/a | Documented; neither number to be quoted externally |
| 1 | (c) Tightening the finding rubric (entry point, missing control cited at `path:line`, attacker action; unconfirmed ideas go to the summary, not to a finding) removes false positives | `scan.yaml` section 5 and one line of the scan prompt; two tests | F1 0.60 ± 0.08 on complete runs (n=5); 0.58 ± 0.08 on runs with a report (n=9) | 0.58 ± 0.07 (complete, n=5); 0.57 ± 0.06 (n=6) | **Reverted: no gain beyond noise.** Strict precision did not move (0.44 to 0.43): the model already writes all three elements, and the extras the key counts against it are mostly defensible findings, not pattern restatements |
| 2 | (b) Giving each batch the routes the code graph flags `missingGuard` as a checklist beats hoping the model loads the tools | `missingGuardRoutes` plus a `<guard-leads>` block per batch (at most 12 routes), tests | same | F1 0.55 ± 0.11 (complete, n=3); 0.51 ± 0.08 (n=6) | **Reverted: no gain, and worse reliability**: 3 of 6 runs partial or timed out (one java-ledger run stopped at 93 of 235 entry points), ts-workspace time 2,136 s vs 737 s |
| 3 | (a) A fresh-thread verification pass over the findings drops false positives | Offline replay (`verify-replay.mjs`) of `findings verify` over finished scans; no scan code changed | see below | see below | **Not adopted**: safe but nearly no effect. Candidate for a follow-up |

Iterations 4 to 8 (batch size and ordering, smaller context, severity calibration, dedupe by root cause) were not run: after two consecutive iterations with no gain beyond noise the stop rule applies, and most of the budget went to the baseline confound. They are in the follow-up list.

### Iteration 3 detail: verification replay

Each replay imports the findings of one finished scan into a fresh home and runs `0 findings verify --concurrency 3 --no-variants` on a copy of the fixture with no key in it. The result is rescored under three drop policies: keep all, drop `false-positive` verdicts, drop `false-positive` and `uncertain`. Seven valid replays on baseline and iter1 findings; some stopped early (the command stops after three checks in a row without a verdict), so they judged only part of the findings:

| replay | judged / findings | verdicts | F1 keep all | F1 drop false-positive | F1 drop false-positive and uncertain |
|---|---|---|---|---|---|
| baseline java-ledger r1 | 17 / 17 | 16 true-positive, 1 false-positive | 0.667 | 0.692 | 0.692 |
| baseline java-ledger r3 | 19 / 21 | 19 true-positive | 0.600 | 0.600 | 0.600 |
| baseline ts-workspace r3 | 2 / 29 | 2 true-positive | 0.471 | 0.471 | 0.471 |
| iter1 java-ledger r1 | 4 / 24 | 3 true-positive, 1 uncertain | 0.643 | 0.643 | 0.667 |
| iter1 java-ledger r2 | 2 / 21 | 2 true-positive | 0.621 | 0.621 | 0.621 |
| iter1 ts-workspace r1 | 17 / 23 | 14 true-positive, 2 false-positive, 1 uncertain | 0.500 | 0.533 | 0.552 |
| iter1 ts-workspace r3 | 4 / 34 | 4 true-positive | 0.450 | 0.450 | 0.450 |

(The replay of the failed baseline runs judged nothing and is ignored.) Reading: of 65 findings judged, 60 were called true-positive, 3 false-positive and 2 uncertain. **No planted bug was ever dropped** under any policy (found count unchanged), the three false-positive verdicts were all decoy or clean-file findings, and F1 rose by 0.00 to 0.05. The effect is below the noise of the tuning set, and more than half of the findings in these replays (104 of 169) were never judged because the command stopped early. Cost where it finished: 0.8 to 0.9M tokens, about 10 percent of a scan. This matches the earlier measurement in [benchmark.md](benchmark.md): the verifier is conservative (it builds an attack for a missing check, so most key "false positives" stay), which is by design. It is safe to run and offers little gain on these fixtures; a better test needs a fixture with real noise to remove.

## Held-out baseline (unmodified `main`, run once at the start)

Not rerun: nothing was kept, so the baseline numbers are the result and nothing needs confirming.

| set | runs | result | tokens (M) | seconds |
|---|---|---|---|---|
| variants-tenant (hard, 8 planted) | 3 | 7, 6, 7 of 8 found; 19, 15, 32 findings; strict precision 0.37, 0.40, 0.22 | 7.3, 8.1, 13.6 | 415, 535, 760 |
| NodeGoat (17 key items) | 3 | 8, 8, 8 of 17; 16, 13, 12 findings | 2.0, 1.5, 1.6 | 199, 153, 151 |
| Juice Shop (32 key items) | 1 | 6 of 32; 30 findings (24 unmatched) | 18.1 | 744 |
| OWASP held-out (547 ids) | 1 | TPR 30.7 percent, FPR 3.5 percent, score 27.2; 100 findings | 6.2 | 697 |

## Caveats

- One shared Mac and one shared ChatGPT account. Other sessions' builds and scans ran during the baseline (load average up to 49 in the first part, 3 to 8 during iter1 and iter2). Timings are in the raw runs and the load average before and after each unit is in the `load.log` of each results folder.
- The sample is small: 3 to 6 runs per arm and per fixture; a standard deviation from three runs is a rough spread only.
- Strict precision cannot tell a false positive from a real bug the key does not list. Replay verdicts suggest most extras are defensible findings. "Fewer false positives" by this metric partly means "fewer real extras".
- The baseline held-out and the iterations used the same fixtures as earlier work in this repository; prompts were adjusted while looking at some of them.

## Follow-ups worth doing

1. Partial coverage on ts-workspace at low load ("thread failed", up to 35 of 210 entry points not reached): find the failing cause (provider, token ceiling or retry policy) and whether #881 closes it.
2. Cost per scan (8M tokens, about 70 batches on java-ledger): measure batch size 12 and 16, and fewer groups of "other files", against recall. A first measurement on a small public corpus is in [batch-size-bench.md](batch-size-bench.md); the "other files" part is still open.
3. A fixture with real noise (injected look-alike decoys) so a verification pass or a stricter rubric can be measured; today's keys cannot show a precision gain.
4. Report strict F1 with a re-judged key extension (extras a human accepted as real), so extras stop counting against precision.
5. Regenerate the Foxguard rows of the comparison table at `main`.
