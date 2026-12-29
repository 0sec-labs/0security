# False positives after the batch fix, on the hard sets

Run on 2026-12-22 and 23. Raw numbers: `hard-sets-precision-2026-12-22.json`. Harness: `scripts/bench/hard-sets-batch.mjs`,
with the same settings as `hard-sets-batch-2026-12-21.md` (issue #922). This measures the change that follows #1622.

## Short answer

#1622 raised recall on the private hard sets, but java-ledger false positives rose from 2.2 to 9.6 per run. With this change,
recall is the same or higher and false positives are lower:

| set | found, after #1622 | found, now (95% CI) | false pos., after #1622 | false pos., now (95% CI) | findings, now | tokens, now | time, now |
|---|---|---|---|---|---|---|---|
| java-ledger | 9.0 (9 in all 10 runs) | **9.0** (9 in all 10 runs) | 9.6 | **4.0** (3.2-4.8) | 17.4 | 214k | 49 s |
| ts-workspace | 7.3 (8.0 without one collapsed run) | **7.7** (7.4-8.0) | 6.0 | **4.1** (3.3-4.9) | 17.4 | 164k | 50 s |

The "after #1622" column is from the #1622 description (10 runs per set, same harness and model). Its raw runs were not kept.
On Flowise, which the hard sets cannot cover, the final prompt found 8.0 of 26 in 3 runs against 7.8 in 5 same-day runs of the
#1622 build (section "Held-out check").

## What the new false positives were

Five diagnostic scans of the #1622 build (4 java-ledger, 1 ts-workspace) were scored with the same oracle and read finding by finding:

- About 60% of all findings cited a file that the batch imports rather than a file under review. Those citations carried
  half of the recall gain: removing them would have dropped java-ledger from 9 to 4 bugs found. So they could not just be
  filtered out.
- Most false positives were authorization claims in services, repositories and mappers reviewed without their callers:
  "approval decisions lack a manager-role check" (the controller enforces it), "contract access is scoped only by tenant",
  "org-scoped update can change the record's organization" (six identical findings on templated repositories in one batch).
  Next came range and format checks with no security impact ("currency rates are not validated"). By the key: 3.3 decoy and
  7.3 clean-file hits per java-ledger run, 31 findings per run.
- The same flaw in an imported file was reported by several batches, one or two lines apart and worded differently. The
  existing merge needs overlapping lines or similar titles, so most of these stayed separate.
- Line repair was not a cause: no finding in the diagnostic runs had been moved off a blank line. Split replies were not
  checked separately.

## Changes

- The findings prompt states the evidence an access-control or validation finding needs:
  - In a service, repository, mapper or helper reviewed without a supplied caller, do not report a missing role, permission or
    ownership check.
  - A write of the fields it is given counts only when the source shows they come from client input.
  - When a supplied route calls the code, judge the route and the code together.
  - Always report ignored scope and client-supplied user, owner or tenant ids, filed as access control or mass assignment,
    not authentication.
  - Report missing input validation only with a shown security impact.
  - The rules do not narrow the review of injection, request forgery, path handling, code execution or secrets.
  - A related file may be cited when a request from the supplied files reaches it.
- Findings that cite an imported file are marked (`reviewAnnotation.viaImport`). Two findings of one category in one file
  now merge when they are cited within 2 lines of each other and at least one was cited through an import.

The merge removed 4 duplicate findings on java-ledger and 38 on ts-workspace over the 10 default runs, and 4 false
positives. Most of the false-positive drop comes from the prompt.

## Method

- Private hard sets `java-ledger` and `ts-workspace` (10 planted multi-hop authorization bugs each, decoys, files verified
  correct; `docs/design/hard-benchmark.md`), strict oracle of `scripts/bench/match.mjs`. A false positive is a decoy hit or an
  authorization-class finding in a verified-correct file.
- Model `gpt-6-luna`, OpenAI key, `--prepass off --budget 4 --timeout 2400`, default concurrency, fresh HOME per run, one
  scan at a time. Arms `default` (`--batch-size 8`) and `batch16`, 10 runs each per set (40 runs), arms rotated per repeat.
- CLI: branch `fix/scan-precision` at `40ef91103` (on `f74133e94`).
- 39 of 40 runs ended `complete`. Default java-ledger run 4 ended `partial` (a transport error left one batch's cost unknown)
  with 9 of 10 found, and is counted. No run overlapped a system sleep.

## Results

| set | arm | found per run | found mean (95% CI) | false pos. per run | false pos. mean (95% CI) | findings | tokens | time |
|---|---|---|---|---|---|---|---|---|
| java-ledger | default | 9 9 9 9 9 9 9 9 9 9 | 9.0 | 4 5 3 2 6 5 3 4 4 4 | 4.0 (3.2-4.8) | 17.4 | 214k | 49 s |
| java-ledger | batch16 | 9 9 9 9 9 9 9 9 9 9 | 9.0 | 3 1 2 5 4 2 2 1 2 1 | 2.3 (1.3-3.3) | 15.9 | 187k | 43 s |
| ts-workspace | default | 7 8 8 8 7 8 7 8 8 8 | 7.7 (7.4-8.0) | 4 3 3 5 3 5 3 5 4 6 | 4.1 (3.3-4.9) | 17.4 | 164k | 50 s |
| ts-workspace | batch16 | 7 6 7 8 7 8 8 6 8 6 | 7.1 (6.5-7.7) | 4 2 1 4 2 2 1 4 2 2 | 2.4 (1.6-3.2) | 12.9 | 128k | 34 s |

Per bug (default arm, runs out of 10): every java-ledger bug 10 except `jl-vendor-bank` (0, as in every run since November).
On ts-workspace, `tw-attachment-filename` was found in 6 runs, `tw-security-case` in 1 and `tw-webhook-deliveries` in 0, and
every other bug in 10. `tw-webhook-deliveries` is a read route above a manager guard, which `docs/design/hard-benchmark.md`
says a reviewer may call a design choice. #1622 found it in 2 of 10 runs.

## How the prompt was chosen

The prompt was tuned on these two sets with diagnostic runs (2 to 4 scans per variant) and three full rounds that were then
discarded. Because the final wording was chosen on these sets, the numbers above may flatter it.

| variant | what changed | java-ledger found / false pos. | ts-workspace found / false pos. | outcome |
|---|---|---|---|---|
| strict | "do not report anything code you were not given could provide" | 7-8 / 4-5 (2 runs) | 5-6 / 0-1 (2 runs) | lost recall |
| v1 (full round) | caller rule plus "trusts an identity from client input" | 7.8 / 4.2 | 7.1 / 1.2 | spoofed author and approver filed as authentication, not credited |
| v2 (full round) | v1 with the id named as access control, plus "a middleware could set it" | 8.7 / 2.8 (one collapsed run left out) | 7.1 / 1.9 | missed `jl-billing-header` in 3 of 9 |
| v3 (full round) | v2 without the middleware clause, plus "no hardening advice or theoretical risk" | 8.9 / 4.1 | 7.0 / 4.8 | held-out loss on Flowise, see below |
| p6 | v3 without the hardening sentence | 9, 9, 9 / 6.3 | 8, 9, 9 / 6.3 | false positives back up |
| **final** | p6 plus "missing validation only with a security impact" | 9.0 / 4.0 | 7.7 / 4.1 | this run |

## Held-out check (Flowise, from the pre-fix benchmark)

The v3 prompt passed the hard sets but lost recall on Flowise, the benchmark of real advisories (arm A, same settings as
`pre-fix-2026-12-21.md`). These were same-day runs:

| build | Flowise found of 26 per run | mean |
|---|---|---|
| #1622 (`f74133e94`) | 7, 8, 7, 8, 9 | 7.8 |
| v3 | 6, 5, 6, 5, 6 | 5.6 |
| p6 | 7, 10, 8 | 8.3 |
| final | 6, 9, 9 | 8.0 |

v3 lost `oauth2-refresh-ssrf` (found in 5 of 5 runs of #1622 and 0 of 5 with v3), `python-validator-denylist` and
`csvagent-base64-injection` (4 of 5 to 1 of 5) and `oauth2-refresh-token-leak` (3 to 0). The blanket "theoretical risk" sentence
also suppressed SSRF and denylist bypasses, so it was replaced by the narrower validation rule. Flowise was used to reject v3
and to check p6 and the final prompt, so it is no longer fully held out for this change. Open WebUI was not used for tuning.

## Batch size (issue #922)

After this change, `--batch-size 16` against the default (Welch 95% interval):

- Found: 0.0 on java-ledger (every run found 9) and -0.6 (-1.3 to 0.1) on ts-workspace.
- False positives: -1.7 on both sets (-2.9 to -0.5 and -2.8 to -0.6).
- Tokens: 13 to 22% fewer. Time: 12 to 31% less.

On ts-workspace it found `tw-attachment-filename` in 5 runs against 6, and `tw-comment-author` in 7 against 10. This matches
#922: fewer findings and fewer false positives, with a possible small recall cost. The default stays at 8.

## Cost

Measured spend for the 40 runs: $1.07 (median $0.028 to $0.032 per default run). The ledger says $5.04, because one run with
an unknown cost was charged its whole $4 budget. Tuning cost about $5.50 measured: three discarded full rounds ($1.02, $0.98
and $1.07), diagnostic hard-set runs ($1.30) and 16 Flowise runs ($2.03). The ledgers of the discarded rounds are higher ($13.02
and $4.98), because runs that lost their network or slept were charged their whole budget.

## Limits

- Two synthetic sets, all authorization bugs, one model. The prompt was tuned on them.
- The #1622 comparison column comes from its description. The per-bug view uses this change's diagnostic runs.
- The false-positive count is an upper bound set by the key's decoys and clean files, as in `docs/design/hard-benchmark.md`.

## Reproduce (needs the private fixtures)

```bash
pnpm install --frozen-lockfile && pnpm build
node scripts/bench/hard-sets-batch.mjs --run --fixtures-dir <hard sets> --arms default,batch16 --repeat 10 --out /tmp/sp-hard --cap 30 --budget 4 --timeout 2400
node scripts/bench/hard-sets-batch.mjs --summarize --fixtures-dir <hard sets> --out /tmp/sp-hard --json results.json
```
