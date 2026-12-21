# Batch size against recall and cost (issue #922)

This is a single-provider, single-model data point on a small corpus. It makes no general claim about other models, providers or code bases. It does not support changing the default batch size, and none is changed.

Question from #922: does `--batch-size` 12 or 16 (default 8) change recall or cost? The issue also asks about fewer groups of "other files". That part was not measured (see "Not done").

## Setup

- Model `tencent/hy4-flash` on GMI Cloud, through the generic OpenAI-compatible provider (`ZERO_SELECTED_PROVIDER=openai`, `OPENAI_BASE_URL=https://api.gmi-serving.com/v1`). List price used for cost: $0.07 per million input tokens and $0.281 per million output tokens.
- Corpus: 16 files of the OWASP Benchmark for Java, pinned at `10dfcc54ad02dcfcb358b0ba4a0fef8c919a6d17` (the same ground truth `packages/foxguard/benchmarks/precision/owasp_java.py` uses, `expectedresults-1.2.csv`). Four categories (`sqli`, `cmdi`, `pathtraver`, `xss`), 3 real and 1 safe file each, picked by a seeded hash. 12 real files, 4 safe.
- The built-in matchers find no entry points in Benchmark servlets, so every file would be an "other" group and batch size would do nothing. The run adds one entry-point matcher through `--matchers` (`public void doPost(` as `http-route`). That gives 18 entry points (16 routes and 2 `exec` units in the same files) and plans of 3 batches at size 8, 2 at size 12 and 2 at size 16.
- Flags: `--prepass off --batches on --concurrency 4 --batch-size N`, a fresh `HOME` per run. The pre-pass is off so that recall comes from the model, not from foxguard leads.
- Settings were run interleaved, in a rotated order each repeat, 3 complete repeats each (9 runs). Every run finished with status `complete`.
- Scoring: a real file counts as found when a finding in that file has a category or title in the file's family (for example `sql` for `sqli`). The harness also prints the looser "any finding in the file" recall. A safe file with a matching finding counts as a false positive.
- Counting: a recording proxy sits between the CLI and the API, so model calls, failed calls and tokens come from the API's own responses. Its token totals equal the CLI report's totals in all 9 runs. No call failed and none lacked a usage block.

## Results

| setting | batches | recall (12 real files) | tokens, M (mean, sd) | cost, USD (mean, sd) | model calls (mean, sd) |
|---|---|---|---|---|---|
| batch size 8 (default) | 3 | 1.00 in 3 of 3 runs | 4.17 (1.30) | 0.307 (0.096) | 119 (40) |
| batch size 12 | 2 | 1.00 in 3 of 3 runs | 2.88 (1.17) | 0.212 (0.083) | 74 (21) |
| batch size 16 | 2 | 1.00 in 3 of 3 runs | 2.31 (0.23) | 0.171 (0.017) | 66 (18) |

Per run (tokens are input plus output, in millions):

| run | tokens | calls | cost USD | safe files flagged |
|---|---|---|---|---|
| size 8, r1 | 5.67 | 164 | 0.418 | 0 of 4 |
| size 8, r2 | 3.32 | 103 | 0.243 | 1 of 4 |
| size 8, r3 | 3.54 | 90 | 0.260 | 1 of 4 |
| size 12, r1 | 4.23 | 97 | 0.308 | 0 of 4 |
| size 12, r2 | 2.24 | 70 | 0.165 | 1 of 4 |
| size 12, r3 | 2.17 | 55 | 0.162 | 1 of 4 |
| size 16, r1 | 2.15 | 62 | 0.159 | 1 of 4 |
| size 16, r2 | 2.57 | 85 | 0.191 | 1 of 4 |
| size 16, r3 | 2.21 | 50 | 0.164 | 1 of 4 |

## Reading it

- **Recall did not move.** All 9 runs found 12 of 12 real files. The corpus is too easy for this model to show a recall difference, so the data cannot say whether larger batches lose recall on harder code. It only says they did not here.
- **Cost fell as batch size rose, with wide spread.** Medians: 3.54M, 2.24M and 2.21M tokens (about $0.26, $0.165 and $0.164). Every size 8 run (3.32 to 5.67M) used more than every size 16 run (2.15 to 2.57M). Size 12 sits between, with one run (4.23M) as high as the size 8 runs. With 3 runs per setting this is a pattern, not a significant result, and the run-to-run spread at size 8 and 12 (sd 1.2 to 1.3M) is as large as the gap between size 12 and 16.
- **Size 12 and size 16 are the same plan shape.** Both make 2 batches (12 plus 6, and 16 plus 2). The corpus cannot separate them.
- **Likely limiter (inferred, not profiled).** Tokens per call are about the same in every setting (30 to 44 thousand), while the number of calls falls from about 119 to 66. Fewer batches means fewer threads that each reload the scan skill and re-read the inventory. The 3 to 2 drop in batch count matches the drop in calls. Nothing here profiles a batch, so the per-batch overhead is a guess.
- **Run order.** The first repeat was the most expensive for sizes 8 and 12. Provider load or warm-up may have played a part; the rotated order does not remove that with 3 repeats.
- **Safe files flagged** went 0 or 1 of 4 in every setting. That is too few files to read anything into.

## Decision

The default stays at 8. The data shows a cost saving at larger sizes on one small, easy corpus, and no recall change on it. That is not enough to move a default, because the recall side of the trade is untested on code where recall is below 1. The next step is the same script on the private hard sets from `hill-climb-log.md` (java-ledger, ts-workspace), where recall is not saturated.

## Follow-up on the hard sets (2026-12-21)

The funded run on the private hard sets (java-ledger, ts-workspace) with `gpt-6-luna` is in
`scripts/bench/results/hard-sets-batch-2026-12-21.md`: 10 repeats per arm, 50 runs. Batch size 16 and `--other-group-size 40`
did not change recall against the defaults (all differences under one planted bug, intervals include zero). Batch size 16 used
6 to 11% fewer tokens. Both defaults stay. The "fewer groups" arm could only be tested on ts-workspace, and there it barely
changed the plan.

## Not done

- **Fewer groups of "other files".** `0security scan --other-group-size <n>` (5 to 40, default 25) sets the group size (`otherChunk` in `buildInventory`). It is a flag because `inventory-options.ts` takes inventory settings from flags only. The cap is 40 because a batch prompt lists at most 40 files of one unit. A larger group changes the number of batches only when a folder has more than 25 non-entry files. A run needs a corpus with that many such files, and a model run on it did not fit the budget. The script's `other40` setting passes `--other-group-size 40`. It has not been run against the model.
- **A larger corpus.** One earlier run on 34 entry points plus 50 unkeyed library files (6 batches, size 8) used 15.2M input tokens and cost about $1.11 alone. It found all 24 of the 24 real files in its 32-file key. That run is why the corpus above is small, and it is not part of the table.
- **Wall time** was not compared. Concurrency was 4 and the machine was shared.

## Spend

The target was about $3. A matrix on the larger corpus would not have fit, so the corpus was cut and the repeat count kept. The measured total still came to about $3.30, because the larger-corpus run and the smoke run were spent before the cut: the 9 runs above cost $2.07, the single larger-corpus run $1.11 and a 5-file smoke run $0.12, all computed from the API's usage fields at the list prices above.

## Reproduce

```bash
git clone https://github.com/OWASP-Benchmark/BenchmarkJava /tmp/BenchmarkJava
git -C /tmp/BenchmarkJava checkout 10dfcc54ad02dcfcb358b0ba4a0fef8c919a6d17
pnpm build
export OPENAI_API_KEY=...   # a GMI Cloud key; read from the environment, never written or printed
node scripts/bench-batch-size.mjs --benchmark-dir /tmp/BenchmarkJava --out /tmp/bench-922 \
  --arms default,batch12,batch16 --repeats 3 --spend-cap 3
```

`--dry-plan true` prints the plans without calling a model. Running the script again with the same `--out` skips finished runs.
