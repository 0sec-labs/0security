# False positives after the batch fix, on the hard sets

Run on 2026-12-22. Raw numbers: `hard-sets-precision-2026-12-22.json`. Harness: `scripts/bench/hard-sets-batch.mjs`, the same one
and the same settings as `hard-sets-batch-2026-12-21.md` (issue #922). This measures the change that follows #1622.

## Short answer

#1622 raised recall on the private hard sets, but java-ledger false positives rose from 2.2 to 9.6 per run. With this change,
recall is the same as after #1622 and false positives are less than half:

| set | found, after #1622 | found, now | false pos., after #1622 | false pos., now | findings, now | tokens, now | time, now |
|---|---|---|---|---|---|---|---|
| java-ledger | 9.0 (9 in all 10 runs) | **8.9** (9 in 9 runs, 8 in one) | 9.6 | **4.1** (3.2-5.0) | 17.0 | 219k | 57 s |
| ts-workspace | 7.3 (8.0 without one collapsed run) | **7.0** (7 in all 10 runs) | 6.0 | **4.8** (3.8-5.8) | 17.9 | 170k | 60 s |

The "after #1622" column is from the #1622 description (10 runs per set, same harness and model). Its raw runs were not kept,
so the per-bug comparison below uses the 2026-12-21 runs and the diagnostic runs of this change.

## What the new false positives were

Five diagnostic scans of the #1622 build (4 java-ledger, 1 ts-workspace, scored by the same oracle, read finding by finding):

- About 60% of all findings cited a file that the batch imports rather than a file under review. Those citations carried
  half of the recall gain: removing them would have dropped java-ledger from 9 to 4 bugs found. So they could not just be
  filtered out.
- Most false positives were authorization claims in services, repositories and mappers reviewed without their callers:
  "approval decisions lack a manager-role check" (the controller enforces it), "contract access is scoped only by tenant",
  "org-scoped update can change the record's organization" (six identical findings on templated repositories in one batch),
  "client can set the spent amount" on a mapper. By the key these are decoy hits or authorization findings in files verified
  correct: 3.3 decoy and 7.3 clean-file hits per java-ledger run.
- The same flaw in an imported file was reported by several batches, one or two lines apart and worded differently. The
  existing merge needs overlapping lines or similar titles, so most of these stayed separate.
- Line repair was not a cause: no finding in the diagnostic runs had been moved off a blank line. Split replies were not
  checked separately.

## Changes

- The findings prompt now says what evidence a finding needs: in a service, repository, mapper or helper without a supplied
  caller, do not report a missing role, permission or ownership check (the caller usually enforces it); when a supplied route
  calls the code, judge them together; always report code that ignores the scope it receives or takes a user, owner or
  tenant id from client input (filed as access control or mass assignment, not authentication); no hardening advice or
  theoretical risks. A related file may be cited when a request from the supplied files reaches it.
- Findings that cite an imported file are marked (`reviewAnnotation.viaImport`), and two findings of one category in one
  file, cited within 2 lines of each other with at least one of them cited through an import, merge into one.

Effect of each part on these runs: the merge removed 6 duplicate findings on java-ledger and 35 on ts-workspace over the 10
default runs, and 1 false positive. Almost all of the false-positive drop comes from the prompt.

## Method

- Private hard sets `java-ledger` and `ts-workspace` (10 planted multi-hop authorization bugs each, decoys, files verified
  correct; `docs/design/hard-benchmark.md`), strict oracle of `scripts/bench/match.mjs`. A false positive is a decoy hit or an
  authorization-class finding in a verified-correct file.
- Model `gpt-6-luna`, OpenAI key, `--prepass off --budget 4 --timeout 2400`, default concurrency, fresh HOME per run, one
  scan at a time. Arms `default` (`--batch-size 8`) and `batch16`, 10 runs each per set (40 runs), arms rotated per repeat.
- CLI: branch `fix/scan-precision` on `f74133e94`.
- All 40 runs ended `complete`, no run overlapped a system sleep, and every run had a measured cost.

## Results

| set | arm | found per run | found mean (95% CI) | false pos. per run | false pos. mean (95% CI) | findings | tokens | time |
|---|---|---|---|---|---|---|---|---|
| java-ledger | default | 9 9 9 9 9 9 8 9 9 9 | 8.9 (8.7-9.1) | 4 3 5 4 6 4 6 4 3 2 | 4.1 (3.2-5.0) | 17.0 | 219k | 57 s |
| java-ledger | batch16 | 9 9 9 8 9 9 9 9 9 9 | 8.9 (8.7-9.1) | 1 2 2 2 2 2 2 2 2 2 | 1.9 (1.7-2.1) | 15.7 | 188k | 50 s |
| ts-workspace | default | 7 7 7 7 7 7 7 7 7 7 | 7.0 | 2 6 5 4 4 5 7 4 6 5 | 4.8 (3.8-5.8) | 17.9 | 170k | 60 s |
| ts-workspace | batch16 | 7 7 7 7 7 7 7 8 8 7 | 7.2 (6.9-7.5) | 4 3 1 2 2 2 1 3 1 2 | 2.1 (1.4-2.8) | 13.6 | 131k | 43 s |

Per bug (default arm, runs out of 10): every java-ledger bug 9 or 10 except `jl-vendor-bank` (0, as in every run since
November); ts-workspace `tw-attachment-filename` 0, `tw-security-case` 0, `tw-webhook-deliveries` 0, every other bug 10.
`tw-attachment-filename` was missed by the #1622 build too in the diagnostic runs (it reports an authorization gap at the same
service instead of the filename flaw). `tw-webhook-deliveries` (a read route above a manager guard, which
`docs/design/hard-benchmark.md` notes a reviewer may call a design choice) was found by 2 of 10 #1622 runs and by none here:
the possible loss on ts-workspace is this one bug, about 0.2 per run.

batch16 minus default (Welch 95% interval): found 0.0 (-0.3 to 0.3) and +0.2 (-0.1 to 0.5); false positives -2.2 (-3.1 to -1.3)
and -2.7 (-3.9 to -1.5); tokens -14% and -23%. See "Batch size" below.

## How the prompt was chosen (tuning on these sets)

The prompt was tuned on these two sets with short diagnostic runs (2 to 4 scans per variant) before the
40 runs above. A strict wording ("do not report anything that code you were not given could provide") cut false positives to
1 to 5 but lost 1 to 3 bugs per run. A wording that told the model to report code that "trusts an identity from client
input" made it file spoofed-author and spoofed-approver bugs as `broken-authentication`, which the oracle does not credit
(java-ledger 7.8 found in a full 40-run round, run on 2026-12-22 and discarded). A clause against reporting request values
that a middleware "could set" missed `jl-billing-header` in 3 of 9 complete runs (another discarded full round: java-ledger
8.7 found and 2.8 false positives, ts-workspace 7.1 and 1.9). Because the final wording was chosen on these sets, the numbers above may flatter it. The
pre-fix benchmark (`pre-fix-2026-12-22.md`) was not used for tuning.

## Batch size (issue #922)

After this change, `--batch-size 16` found the same bugs as the default with about half the false positives, 14 to 23% fewer
tokens and 12 to 28% less time on both sets. Before the change (2026-12-21) it was the same recall and fewer false positives on
ts-workspace only. This is now consistent across both sets. The default stays at 8 here: two synthetic sets of ten
authorization bugs cannot show whether larger batches lose recall on larger or different code. That is worth a decision of
its own.

## Cost

Measured spend for the 40 runs: $1.10 (median $0.028 per run). The ledger agrees, because no run had an unknown cost. The two
discarded full rounds cost $1.02 and $0.98 measured (their ledgers show $13.02 and $4.98, because runs that lost their network
or slept were charged their whole $4 budget). The diagnostic runs cost $0.94.

## Limits

- Two synthetic sets, all authorization bugs, one model. The prompt was tuned on them.
- The #1622 comparison column comes from its description. The 2026-12-21 runs and the diagnostic runs give the per-bug view.
- The false-positive count is an upper bound set by the key's decoys and clean files, as in `docs/design/hard-benchmark.md`.

## Reproduce (needs the private fixtures)

```bash
pnpm install --frozen-lockfile && pnpm build
node scripts/bench/hard-sets-batch.mjs --run --fixtures-dir <hard sets> --arms default,batch16 --repeat 10 --out /tmp/sp-hard --cap 30 --budget 4 --timeout 2400
node scripts/bench/hard-sets-batch.mjs --summarize --fixtures-dir <hard sets> --out /tmp/sp-hard --json results.json
```
