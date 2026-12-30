# Frozen answer keys and scope lists for the pre-fix-commit benchmark (issue #822)

Frozen on 2026-12-04, before any scored run. Nothing was scanned and no model was called to prepare, adjudicate or freeze these
files. A test (`scripts/bench/real-apps.test.mjs`) fails when one of the four files below changes without this note changing with
it. A later correction goes into the key's `mismatches` with its reason and a new hash here, never silently.

| file | sha256 |
|---|---|
| `open-webui.answer.json` | 678019fa084ab0dd0af561c4448ef8655383ae5ff1b370fda1ad3ba01241a033 |
| `open-webui.scope.txt` | f959cd0accedfe0e03859e6f85301ca042c7ab3b5ee8f4ab37b0acafe693c848 |
| `flowise.answer.json` | 28d7fa391ec6a6988da346d04b7582feea3833f9ca53e8413f14c9e9e13c78f9 |
| `flowise.scope.txt` | 4ab4edf324698d8f450592a7c146fa5ec003a663de3fc0a1e5804d2a4e5e9fb6 |

## Run plan (fixed)

- Model: `gpt-6-luna`, the same id and date for every arm.
- Budget cap: $60 in total for all scored runs.
- Runs per arm: 3 per repository (fresh HOME, same timeout; median, min-max and union-of-3 recall).
- Arms: A plain scan (`--configs default`); B scan plus `findings verify`; C prepass-only (no model, one run). The optional arm D
  (scan of the post-fix commit) is not part of the $60 plan.
- Pinned trees: Open WebUI `2a960a59fe1dbbd35282f0556b3666d81102e781` (v0.11.3, fixed in v0.11.4), Flowise
  `4114b3b506e7bbee155141175a2ba48e426919dd` (flowise-ui@3.1.2, fixed in 3.1.3).

## Provenance (read this before quoting a number)

- Labelers: two independent model labelers per repository (A and B). They did not see each other's output or any scan output.
  Their drafts are in `labels/`.
- Adjudication: applied by the assistant from the written recommendations in `labels/ADJUDICATION.md`, on the maintainer's
  delegation, not by a second human. This is NOT a human-labeled benchmark. Agreement between the drafts, which the
  adjudication was applied to: Open WebUI 18 of 19 items in the union (94.7%) overlap in file and range (same with a
  shared family); Flowise 23 of 34 (82.1%) before the family check, 15 of 36 (41.7%) with a shared family
  (`node scripts/bench/real-apps/compare-labels.mjs <A> <B> [--family]`). Cohen's kappa is not computed because the
  drafts have no fixed candidate list that would give true negatives; the overlap above is the item-exists agreement.
- Old-side line ranges were verified by the harness dry run (every anchor is inside its range at the pinned pre-fix tree), and
  the fix hunks used for D5, D7, F4 and F10 were read in the v0.11.3..v0.11.4 and 3.1.2..3.1.3 diffs.

## Decisions applied

Open WebUI (19 items, 19 advisories; 15 located, 4 inferred): D1 include GHSA-q46m-r89w-j74p as the 19th advisory (OW-19); D2 one
item for GHSA-gfjp (primary builtin.py:2730, alsoAt 2492); D3 OW-04 cors-origin only; D4 OW-07 session-revocation only, range
406-413; D5 OW-08 located (the fix edits the renderAsync options); D6 WebSearchResults.svelte is an unreported fix, not an alsoAt; D7
automation router lines kept as alsoAt (named by the advisories, edited by the fix); U-OW unreported fixes reported separately,
not scored.

Flowise (26 items, 30 advisories; 20 located, 6 inferred): F1 the vm2 bump goes to notCovered; F2 moment and baseURL split, sandbox-escape accepted
on the moment and puppeteer items; F3 puppeteer range 115-116; F4 vars item primary utils.ts:990-993, located; F5 CSV base64 (161) and
customReadCSV (167) split with narrow ranges; F6 Python validator is its own item; F7 CSV and Airtable split, GHSA mapping as B, no
prompt-injection; F8 OAuth2 refresh split into SSRF, token leak and workspace filter; F9 the whitelist entry is not scored (notCovered);
F10 stripe item in the controller only (IdentityManager and route dropped, no fix hunk there); F11 evidence rule E; F12 category and
alsoAt trims; F13 MCP mapping; U-FL unreported fixes reported separately, not scored. The one-granularity rule G applies to both keys.
The full list with reasons is in each key's `decisions`. The unscored unreported fixes are in each key's `unreportedFixes`.

## Scope rule change (neutral, recorded before any scan)

The draft scope lists (v1: caps 40/20 for Open WebUI and 50/30 for Flowise) put the in-scope recall ceiling at 63-73% and 79-85%
because the caps dropped eligible files. Rule v2 raises every group cap to one fixed value, 75 (two groups per repository, so at
most 150 files), in `select-lib.mjs` (`GROUP_CAP`). Rule, keywords and ranking are unchanged and the selectors only read the pre-fix
tree, so no fix site was looked at or used. The selectors were rerun twice per repository with byte-identical output.

| repository | eligible | v1 scope | v2 scope | in-scope ceiling (any location) | primary-only ceiling |
|---|---|---|---|---|---|
| Open WebUI | 84 backend + 81 frontend | 60 | 150 (75 + 75) | 84.2% (16 of 19 items, 16 of 19 advisories) | 73.7% (14 of 19) |
| Flowise | 188 server + 86 components | 80 | 150 (75 + 75) | 88.5% (23 of 26 items, 27 of 30 advisories) | 84.6% (22 of 26) |

Both ceilings are below 90%. They are reported, not tuned: no file was added by hand. Items outside the scope count as misses for every
arm: Open WebUI OW-04 (SyncStatsModal.svelte), OW-13 (tools/builtin.py), OW-16 (tools/knowledge_fs.py); Flowise
execution-update-missing-authz (routes/executions), upsert-history-no-tenant-scope (controllers/upsert-history),
stripe-endpoints-cross-tenant (enterprise/controllers/organization.controller.ts).

## Amendment 2026-12-22: arm D run (recorded before its first scan)

The optional arm D (design section 5.4 and 7) is run for the first time, outside the original $60 plan, with the second scored run
of arms A and B. Nothing above changes: the four frozen files and their hashes stay as they are. What arm D adds, fixed before any
arm D scan:

- Trees: the releases that fixed the advisories, resolved from their tags on 2026-12-22: Open WebUI `v0.11.4`
  `8bd8b4fac5e059578ac0c74b3c18d11139f88b7d`, Flowise `flowise@3.1.3` `09f099dbfda179e439ec677d06ad737375899eef`.
- Scope: the frozen scope list, less the files that no longer exist in the fixed tree (Open WebUI none of 150; Flowise 5 of 150).
- Scoring: there is no hand-made key for the fixed side. The fixed ranges are derived by `scripts/bench/pre-fix-fixed.mjs` from
  `git diff -U0 <pre-fix> <fixed>`: for every item place (primary and alsoAt), each hunk whose old side lies within 5 lines of it
  gives its new-side range as a decoy in the item's families. A finding there is a false positive on fixed code (decoy tolerance
  2 lines). This yields 67 ranges for Open WebUI and 99 for Flowise; every item has at least one. A hunk next to a bug can also
  change unrelated lines, so a hit is a finding on the changed code, not proof that the scan rejected the fix.
- Same settings as arm A (model, budget, timeout, concurrency), 3 runs per repository.
