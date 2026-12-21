# Batch size and "other files" group size on the hard sets (issue #922)

Run on 2026-12-21. Raw numbers: `hard-sets-batch-2026-12-21.json`. Harness: `scripts/bench/hard-sets-batch.mjs`. This follows
`docs/design/batch-size-bench.md`, whose small corpus could not show a recall effect because recall was saturated.

## Short answer

On both hard sets, neither `--batch-size 16` nor `--other-group-size 40` changed recall measurably against the defaults (8 and 25).
Every difference is a fraction of one planted bug, and the 95% intervals include zero. Batch size 16 used 6 to 11% fewer tokens.
On the TypeScript set it also reported about 8 fewer findings per run, almost all of them false positives. The data does not
support changing either default.

## Method

- Corpora: the private hard sets `java-ledger` (Spring Boot, 239 source files) and `ts-workspace` (Express/TypeScript, 183 files),
  each with 10 planted multi-hop authorization bugs, decoys and files verified as correct (`docs/design/hard-benchmark.md`). The
  sets and keys stay private so they cannot leak into tuning, and the harness reads them from `--fixtures-dir`. The key file is
  never copied into the scanned folder.
- Scoring: the strict oracle of `scripts/bench/match.mjs`. A finding is credited only in the item's file (or an `alsoAt` hop),
  within 3 lines, in the item's family and naming the route or entity. A false positive is a finding on a decoy, or an
  authorization finding in a verified-correct file.
- Model `gpt-6-luna` with an OpenAI API key. CLI at `53b4cc65f` (0.49.0). `--prepass off`, so recall comes from the model.
  `--budget 4 --timeout 2400`, default concurrency (4). Fresh HOME per run. Scans ran one at a time.
- Arms:

| arm | flags | batches, java-ledger | batches, ts-workspace |
|---|---|---|---|
| default | `--batch-size 8 --other-group-size 25` | 26 | 24 (11 other groups) |
| batch16 | `--batch-size 16` | 18 | 16 |
| other40 | `--other-group-size 40` | not run: the plan is identical to default (41 groups at any size, no folder has more than 25 non-entry files) | 24 (8 other groups) |

- 10 repeats per arm and corpus (50 runs). Within each repeat the arm order was rotated. The first 3 repeats were run first; the
  spread was as large as the gaps, and runs cost about $0.02, so the same design was extended to 10 repeats before any summary was
  computed.

## Results

Found is out of 10 planted bugs, as a mean with a 95% t interval over runs. "Without collapsed" leaves out the 3 runs that reviewed fewer than
half their batches (see Limits).

| corpus | arm | runs | found per run | found mean (95% CI) | without collapsed | false pos. mean | findings mean | tokens mean | time mean |
|---|---|---|---|---|---|---|---|---|---|
| java-ledger | default | 10 | 7 8 5 6 0 7 6 6 8 6 | 5.9 (4.3-7.5) | 6.6 (5.8-7.3), 9 runs | 2.2 | 11.4 | 99.6k | 49 s |
| java-ledger | batch16 | 10 | 7 6 5 6 7 0 6 8 5 5 | 5.5 (3.9-7.1) | 6.1 (5.3-6.9), 9 runs | 2.6 | 11.6 | 93.9k | 45 s |
| ts-workspace | default | 10 | 6 7 6 8 6 7 6 5 7 6 | 6.4 (5.8-7.0) | same | 10.6 | 25.4 | 76.0k | 50 s |
| ts-workspace | batch16 | 10 | 7 6 7 5 7 2 5 7 7 8 | 6.1 (4.9-7.3) | 6.6 (5.8-7.3), 9 runs | 5.0 | 15.9 | 67.4k | 44 s |
| ts-workspace | other40 | 10 | 7 7 7 6 7 6 7 6 6 7 | 6.6 (6.2-7.0) | same | 11.5 | 27.3 | 75.3k | 46 s |

The "found per run" column lists repeats 1 to 10 in order. Differences from default, as the mean with a Welch 95% interval:

| comparison | found | false positives | findings |
|---|---|---|---|
| java-ledger, batch16 minus default (without collapsed) | -0.4 (-1.5 to 0.6) | +0.4 (-1.3 to 2.2) | +0.2 (-2.5 to 2.9) |
| ts-workspace, batch16 minus default (without collapsed) | +0.2 (-0.8 to 1.1) | -5.0 (-9.9 to -0.2) | -8.0 (-14.5 to -1.4) |
| ts-workspace, other40 minus default | +0.2 (-0.5 to 0.9) | +0.9 (-4.8 to 6.6) | +1.9 (-7.1 to 10.9) |
| both corpora, batch16 minus default (without collapsed) | -0.1 (-0.8 to 0.5) | | |

Per item, the arms hit mostly the same bugs. No arm found `jl-vendor-bank`, `tw-public-export` or, apart from 2 default runs,
`tw-webhook-deliveries`. One difference stands out but is not significant on its own: `tw-security-case` was found in 3 of 10 batch16 runs and in 0 of 10
default and other40 runs. In the other direction, `tw-task-history` was found in 6 of 10 batch16 runs against 10 of 10 default runs.

## Reading it

- **Batch size.** Doubling the batch size cut the batch count by a third (26 to 18 and 24 to 16) and tokens by 6 to 11%. Recall
  did not move. On ts-workspace the larger batches also reported fewer findings, almost all of the drop in false positives. That
  pattern appears on one corpus only, and its interval is wide. The default stays at 8: the saving is small in absolute terms
  (under half a cent per scan at today's token use), and fewer findings could hide a recall loss on larger code.
- **Other-group size.** Raising it to 40 changes the plan only when a folder holds more than 25 files without an entry point. That was
  never true on java-ledger and only slightly true on ts-workspace (11 to 8 groups, same 24 batches). Recall, findings and tokens did not
  change. These corpora cannot show an effect for this flag, and none should be claimed.
- **Comparison with November.** The November hard-set runs (`docs/design/hard-benchmark.md`) found 8.6 to 9.2 of 10 with about 8M
  tokens per scan. Today's default found about 6 to 6.5 with about 0.1M tokens. The scan path, the provider (API key instead of
  subscription) and the harness have all changed since then, so this is not a controlled comparison. It does suggest that the
  current bounded source review is much shallower, and worth its own look.

## Cost

Measured spend for the 50 runs was about $0.78 (median $0.016 per run). The spend ledger says $12.77. It charged the whole
$4 budget to each of 3 runs whose report had no cost, because a batch "did not return a valid usage receipt"; their known
lower bounds were $0.001 to $0.004. The ledger is the conservative figure, and it was the figure checked against the cap.

## Limits

- **Partial runs.** 38 of 50 runs ended `partial` (12 `complete`): in the runs that did not collapse, 1 to 3 batches failed with "Pi returned invalid source finding for this source
  review", "Committed-source review did not complete" or "did not return a valid usage receipt". Three runs collapsed: default
  java-ledger rep 5 (4 of 26 batches reviewed), batch16 java-ledger rep 6 (8 of 18) and batch16 ts-workspace rep 6 (7 of 16). The
  primary numbers keep all runs with a report, as the pre-fix harness does; the sensitivity view leaves out the three collapsed
  ones. Neither view changes the conclusion. The batch failures are a product problem to follow up on, separate from this benchmark.
- Two synthetic corpora of 10 planted bugs each, all authorization flaws. One model and one provider.
- The other-group arm was run on one corpus only, and there it barely changed the plan.
- The fixtures are private, so a third party cannot rerun this without them. The per-item ids are public in
  `docs/design/hard-benchmark.md`.

## Reproduce (needs the private fixtures)

```bash
pnpm install --frozen-lockfile && pnpm build
node scripts/bench/hard-sets-batch.mjs --dry-run --fixtures-dir <hard sets> --arms default,batch16,other40 --skip other40:java-ledger
node scripts/bench/hard-sets-batch.mjs --run --fixtures-dir <hard sets> --arms default,batch16,other40 --skip other40:java-ledger \
  --repeat 10 --out /tmp/bench-922 --cap 90 --budget 4 --timeout 2400
node scripts/bench/hard-sets-batch.mjs --summarize --fixtures-dir <hard sets> --out /tmp/bench-922 --json results.json
```
