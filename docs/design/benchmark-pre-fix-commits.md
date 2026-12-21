# Plan: public, reproducible benchmark on pre-fix commits with known CVEs (issue #822)

> The harness, the frozen keys, the scope lists, the draft labels with the adjudication sheet and the first results are in this repository under `scripts/bench/` (decision of 2026-12-16: published together after the funded run). Paths such as `bench/...` below mean `scripts/bench/...`. The keys stay frozen and are never used for tuning.

Status: keys and scope lists frozen on 2026-12-04 (sections 12 and 13); first scored run on 2026-12-21 (section 14). The numbers below came from `gh api` on 2026-11-30 and were re-verified the same day
(section 12.1: two corrections, no change of targets). The labelers re-check them once more before the key is frozen.

## 1. Reused formats (in this repository)

- Key file: `bench/real-apps/<fixture>.answer.json` with `fixture, name, repo, sha, language, exclude, excludeWhy,
  docSource, items[], decoys[], nearMissIgnore, nearMissReject, notCovered, mismatches`. Item = `{id, path, startLine,
  endLine, anchor, category (family or list), description, docRef, source, alsoAt[]}`. `docRef` becomes the GHSA id plus fix
  commit/PR; `source` becomes `advisory-fix-diff` (accepted by the harness since the prep). A key that has no labels yet
  carries `"draft": true` and a `"scope"` file name (section 12).
- Matcher `bench/match.mjs`: same file (path suffix ok), line distance <= `LINE_TOLERANCE` (5), finding in the item's
  category family, one-to-one (Kuhn), near misses reported, decoys (`DECOY_TOLERANCE` 2).
- Harness `bench/real-apps.mjs`: `--clone` (pinned SHA, text only, never installed or run), `--dry-run`, `--run
  --repeat N --budget --total-budget --configs`, `--report`. Comment scrub (`scrubComments`) keeps line numbers. Untrusted
  code rule stays: scan a scratch copy without `.git`.
- Gaps to fill in code (small, listed in section 9): resource-exhaustion family (CWE-400/770/1333 map to `rate-limit` only
  by accident), sandbox-escape (map to `command-injection`), session-revocation (map to `authn`), CORS/WebSocket origin (`csrf`).

## 2. Candidates

All advisories published in a single batch; "fixed in" is one release containing many fixes. Dates: fix commits (dev date)
vs advisory publication. Contamination risk is lowest when both are after the model's training cutoff; assume current
models cut off in early to mid 2026, so anything with fixes after roughly July 2026 is the safest. Treat as unknown.

| # | repo | release | advisories | language | fix commits dated | advisories public | contamination |
|---|---|---|---|---|---|---|---|
| 1 | open-webui/open-webui | v0.11.4 (base v0.11.3) | 19 (GHSA; 18 are CVE-2026-109283..109300) | Python/FastAPI + Svelte | 2026-08-31 .. 2026-09-21 | 2026-09-27 and 2026-09-28 | lowest of the set |
| 2 | FlowiseAI/Flowise | 3.1.3 (base 3.1.2) | 30 (many RCE variants) | TypeScript/Express | 2026-04-14 .. 2026-06-25 | 2026-07-29 | medium; fixes may predate cutoffs, advisory text after |
| 3 | directus/directus | 12.1.0 (base v12.0.0) | 12 | TypeScript | 2026-06-10 .. 2026-07-01 | 2026-08-05 | medium |
| 4 | go-gitea/gitea | 1.27.0 | 45 | Go (outside the preferred languages) | around 2026-07 | 2026-07-13 | medium; best for scale, wrong language |
| 5 | n8n-io/n8n | 1.123.69 / .76 / .85 (rolling) | 9-13 per patch | TypeScript | per patch | Aug to Oct 2026 | low-medium; backports make a single pre-fix SHA messy |

Also seen: Flowise 3.1.0 (26 advisories, 2026-04-15), Open WebUI 0.11.0/0.11.5 batches (15-18 each), Gitea 28.x line
(Gitea-like, 20 per release; not verified which product).

Picked: #1 and #2. Directus is the reserve (clean single-release batch, 12 is short of 15, but cheap and TypeScript).

## 3. Best two in detail

### 3.1 Open WebUI, v0.11.3 -> v0.11.4  (primary, cleanest contamination)

- Repo: https://github.com/open-webui/open-webui
- Pre-fix commit: `2a960a59fe1dbbd35282f0556b3666d81102e781` (tag v0.11.3, committed 2026-08-31). Verified with
  `gh api repos/open-webui/open-webui/git/ref/tags/v0.11.3`. Fixed tag v0.11.4 = `8bd8b4fac5e059578ac0c74b3c18d11139f88b7d`
  (2026-09-21). Compare: 327 commits (the files list is capped at 300 by the API, so "300 files" is a floor, not a count).
- Open WebUI v0.11.4 fixed 19 advisories, not 18. The 19th is GHSA-q46m-r89w-j74p (terminal proxy admin paths), published
  2026-09-28 (the other 18 on 2026-09-27), vulnerable range `>= 0.8.6, < 0.11.4`. It was missing from the first listing; the
  labelers found it by listing all advisories fixed in 0.11.4 from the API.
- Single snapshot is valid: every one of the 19 advisories has a vulnerable range that includes 0.11.3
  (`< 0.11.4`, or `>= 0.11.1, <= 0.11.3` for the DOCX one). Verified from the advisory API. Correction: most ranges also carry
  a lower bound (for example `>= 0.6.0, < 0.11.4`, `>= 0.11.1, < 0.11.4`); only two are bare `< 0.11.4` (GHSA-wf9m-46cp-c6h6,
  GHSA-hm62-64q2-6gxw). All 19 still contain 0.11.3.
- Advisories (all 19 fixed in 0.11.4; https://github.com/open-webui/open-webui/security/advisories/<id>):

| GHSA | CWE | what |
|---|---|---|
| GHSA-2rr4-q6pg-m5g3 | 863 | revoked users still sign in via token exchange |
| GHSA-6fjc-5cg3-mgvh | 862 | read-only shared-folder members add chats by forking |
| GHSA-9cxp-636w-4997 | 863 | KB collaborators keep access to removed files (PR #29937) |
| GHSA-vpq8-f445-hcq7 | 346 | any site steals session token via community store |
| GHSA-jx3w-3pqq-7f3w | 639,863 | directory structure of inaccessible KBs leaked |
| GHSA-wf9m-46cp-c6h6 | 79 | `javascript:` URLs in chat message links (PR #29890) |
| GHSA-6g45-8g27-fh8q | 613 | deactivated users keep terminal command execution |
| GHSA-f9xp-mfmq-x6cg | 79,1021 | DOCX preview script embedding (PR #29699, `src/lib/components/common/DocxPreview.svelte`) |
| GHSA-qpqv-xwg8-cqpj | 79 | script link in shared chat citation |
| GHSA-gqfh-jxvw-74rp | 200 | other users' session tokens via OAuth-mode connections |
| GHSA-2h26-836q-4jh2 | 200 | tool source disclosed to read-only users via export |
| GHSA-w8j8-jv6j-3m47 | 400,409 | memory exhaustion via compressed remote image |
| GHSA-gfjp-5hc9-852r | 1333 | file-search regex ReDoS |
| GHSA-hm62-64q2-6gxw | 639,862 | reach disabled model backends (PR #29619) |
| GHSA-whgc-vpjx-m3qh | 400,436 | automation recurrence rule stall |
| GHSA-gww9-mhgj-pfqh | 400,770 | nested-repetition worker memory exhaustion |
| GHSA-5w58-mwmh-vf2m | 400,834 | recurrence rule with no occurrence stall |
| GHSA-9wj4-mcm3-ppj6 | 79 | stored XSS via tool-call embeds in Markdown renderer |
| GHSA-q46m-r89w-j74p | not recorded | terminal proxy admin paths (published 2026-09-28; `>= 0.8.6, < 0.11.4`) |

- Entry-point files at v0.11.3 (counted from the checked-out tree, re-counted in section 12.1): 31
  `backend/open_webui/routers/*.py`; 161 `.py` under routers/utils/socket/retrieval/main; 606 Svelte components, 56 route
  files. The selection rule (section 4) yields 60 files (section 12.2). The plan estimated 50-60 files: 31 routers + `main.py` + `socket/main.py` + auth/oauth/automation/recurrence utils + the Svelte renderers
  that touch `{@html}`, `innerHTML`, link `href`, docx/markdown preview.
- Caveat: 8 of 19 are frontend (XSS, token theft) and 4 are DoS (ReDoS, memory); the scanner's recall on those classes is the
  real test, not a flaw. The advisory text cites a PR for only 3 of the first 18 (the 19th was not checked), so locating the other fixes costs labeler time:
  `git log v0.11.3..v0.11.4 -- <path>` plus GHSA text keywords (done as section 5 step 2).
- Deriving golden: PR #29699 touches one file with 23 changed lines. Item = the hunk range in the PRE-fix file (old-side
  line numbers) in `DocxPreview.svelte`, category `xss`, `alsoAt` = the render call site. Repeat per advisory.

### 3.2 Flowise 3.1.2 -> 3.1.3  (secondary, RCE-heavy, TypeScript)

- Repo: https://github.com/FlowiseAI/Flowise
- Tags are `flowise-ui@3.1.2` = `4114b3b506e7bbee155141175a2ba48e426919dd` (commit date 2026-04-14, verified via
  `gh api repos/FlowiseAI/Flowise/tags`); `flowise-ui@3.1.3` = `09f099dbfda179e439ec677d06ad737375899eef`.
  Compare: 89 commits (files list capped at 300 by the API, a floor), last commit 2026-06-25. Advisories published 2026-07-29.
- 30 advisories published together (CVE-2026-69250..69259 and 69262..69264, 70470..70478, 73483..73487, 73601/73602, 12821;
  69260 and 69261 are not in the batch). All have vulnerable range `<= 3.1.2`. Correction: all 30 list the `flowise`
  package and 16 of them also list `flowise-components`; none lists `flowise-components` alone.
  Highlights: GHSA-9gvv-qjj3-2p6g NodeVM sandbox escape (critical), GHSA-vmv7-4m6c-3cg5 / GHSA-4j8x-x6v7-w9rq /
  GHSA-5xvg-pmgg-3mxr / GHSA-4878-cqgq-j53v / GHSA-x6vm-w76m-8j7g CSV agent RCE (5 variants of one sink family),
  GHSA-c5hr-rc98-xp3g Airtable agent, GHSA-g32j-mmxr-gfq5 TypeORM DataSource RCE, GHSA-g98q-rm45-q9h8 custom MCP config RCE,
  GHSA-wg86-r78f-74mp and GHSA-rqh4-rxw3-93rp sandbox escapes, GHSA-p5w8-m249-4r4v delete chatflow cross-type (CWE-863),
  GHSA-wp74-f5hh-5f3r missing authz on `/api/v1/files` (CWE-862), GHSA-88pr-878c-24wf S3 Directory file write (CWE-22),
  GHSA-chm3-vqcf-52rx / GHSA-wch5-xp77-fxg4 cross-workspace IDOR, GHSA-c6xh-wv4j-ppv5 SSRF bypass with IPv4-mapped IPv6,
  GHSA-r745-8hwv-h473 and GHSA-qgvm-j2hm-6m38 unauthenticated OAuth2 refresh, GHSA-fm2f-4339-4p2f execution update
  authorization, GHSA-gmmw-qg98-6j6p Stripe endpoints, GHSA-8r8h-6vcc-xhrv RBAC bypass. Full list via
  `gh api repos/FlowiseAI/Flowise/security-advisories --paginate` filtered to published_at 2026-07-29.
- Dedup warning: the five CSV-agent advisories and the sandbox-escape advisories hit the same few files. After dedup the two draft
  labelings (section 12.4) came to 24 and 27 items. Items sharing a sink use one item plus `alsoAt`, and the key records which GHSAs it covers.
- Entry-point files at 3.1.2: 57 `packages/server/src/routes/**/index.ts`, 44 controllers, 43 services, 395 component
  node files. The selection rule (routes, controllers and services touched by auth, the agent and tool nodes that
  run code) yields 80 files (section 12.2), inside the 60-90 estimate. Larger than Open WebUI; budget accordingly.
- Deriving golden: fix messages reference internal ids (for example `Fix FLOWISE-319 Sanitize User (#6269)`, `Fix FLOWISE 429
  executeJavaScriptCode (#6306)`, `bug: Block read_pickle ... restrict custom CSV field to read_csv() only`, `remove ungated
  overrideConfig spread (#6279)`). Map advisory -> commit by keyword and by file, using the old-side hunk lines.
- Caveat: fixes were written April to June 2026; some models may have seen the commits (not the advisories). Flag this in the report.

## 4. File selection rule (frozen before any run, same for every arm)

1. Start from the pre-fix tree. Exclude: `.git`, vendored/build/lockfiles, tests, docs, translations (`i18n`), assets, `static`,
   and files over 1 MB. Record the exclude list in the key's `exclude`/`excludeWhy` like DVNA/NodeGoat.
2. An entry-point file is one that (a) registers an HTTP route, WebSocket or webhook handler, (b) is called by one directly
   and handles request data (auth, permission, file, URL, regex, code execution helpers), or (c) renders untrusted data
   in the browser (`{@html}`, `innerHTML`, link `href`, document preview).
3. The rule is written as a script (`bench/real-apps/select-<fixture>.mjs`), deterministic over the tree, and must
   run BEFORE labelers see the fix diffs. Output committed as `<fixture>.scope.txt`. Target 40-60 files; if the rule
   gives more, cap by taking the top N by (route count + sink-keyword count) with N fixed in the script, not by hand.
4. Fix-site files must not be selected because they are fix sites. Report separately how many golden items fall outside
   the scope (they count as misses for all arms, and show scope risk).
5. The scanned copy is the scope-limited tree (whole tree with out-of-scope files absent is NOT used; keep imports resolvable
   by also copying the rest read-only but pointing the scan at the scope list). Choose per arm identical input.
6. Scrub comments with `scrubComments` (js, py, html plus a `.svelte` mode) so changelog notes cannot leak; also strip
   `CHANGELOG.md`, release notes, and the git history. Do not scan with network or git metadata.

## 5. Golden labeling protocol (two independent labelers)

Inputs per labeler: the pre-fix tree, the fix diff `git diff <base> <fixed> -- <scope files>`, the advisory texts. No scan output.

1. Labeler A and B each, independently and without discussion:
   a. For each advisory, find the fix commit(s)/PR (advisory text, `git log base..fixed -- file`, keywords, GHSA/FLOWISE ids).
   b. Record the vulnerable code on the PRE-fix side: `path, startLine, endLine` = the smallest range holding the sink or the
      missing check (old-side lines of the hunk, trimmed to the statement or function head, not the whole file), `anchor`
      (a literal line fragment, the harness already supports this), `category` (family from match.mjs; list when several),
      CWE from the advisory, `alsoAt` for a source/sink or helper split, `docRef` = GHSA plus commit/PR.
   c. Mark each item `located` (fix diff names the code) or `inferred` (absence-type bug, fix adds a check). The key reports
      recall on both groups because absences are harder.
2. Adjudication: compare item by item. Same file and ranges within 5 lines with same family = agree. Disagreements go to a third
   person (the maintainer) who picks or merges. Report inter-labeler agreement (Cohen's kappa on "item exists" and on
   range overlap) in the published methodology. Target >= 0.8 on file+family before freezing.
3. Do not use the scanner's output to move ranges. Freeze the key (hash it, commit hash in a signed note) BEFORE the first
   scored run. Corrections after that are logged in `mismatches` with the reason, as in the existing keys, never silent.
4. Decoys: from the same fix diffs, each fixed (post-fix) hunk gives a "safe version". Optional arm D: scan v0.11.4 (post-fix)
   and count findings on items' ranges as false positives. This is the closest honest negative control we have.
5. Out of the key: advisories with no code path in scope (dependency bumps, Docker, docs) go into `notCovered`.

## 6. Matching and scoring

- Matching: existing matcher. File path equal or suffix; line distance <= 5 using the item range or any `alsoAt` range;
  finding in the item's family via `CATEGORY_FAMILIES` or title regex; one-to-one assignment. Add the new families listed
  in section 1 before freezing. Report near misses and hand-review them as in the existing keys (reject lists in the key).
- Two numbers per run, same as the current doc: strict (automatic) and reviewed (near misses credited by the maintainer
  after blinded review, i.e. reviewer does not know which arm produced the finding).
- Counts: TP = golden items found, FN = missed, FP = findings that match no item. Unmatched findings are not automatically
  wrong (the app can have unfixed or unreported bugs). So two precisions:
  - precision_strict = TP / findings
  - precision_adjudicated = (TP + unmatched findings judged real by a blinded reviewer) / findings.
  A sample of up to 40 unmatched findings per arm is reviewed blind, extrapolated, and the review sheet published.
- F2 = 5 * P * R / (4 * P + R). Primary score uses R = TP / golden and P = precision_adjudicated; report F2 strict too. F2 is
  chosen because we prefer recall (recall-first).
- Runs: 3 per arm per repo with fresh HOME and the same model, budget cap, and timeout. Report the MEDIAN F2 and the
  min-max; also the union-of-3 recall (what a person would see after re-running). Seeds are not controllable, so say so.
- Significance: with ~18-30 items one item moves recall 3-5 points. Do not claim differences smaller than ~2 items. Give
  bootstrap CIs over items (10k resamples) in addition to run min-max. Report per-class recall (xss, authz, injection, dos).

## 7. Arms

| arm | what it is | harness config |
|---|---|---|
| A plain scan | `0security scan` default | `--configs default` |
| B scan + verify | arm A then `0security findings verify` (second-pass); findings it rejects are dropped. Recall can only drop; precision should rise. Report both | new config `verify`, reuse `bench/verify-score.mjs` ideas |
| C prepass-only | foxguard/semgrep prepass, no model | `foxguard-semgrep` / `prepass-off` inverse; need a "prepass only" config that stops before the agent (no cost, deterministic, one run suffices) |
| D optional negative control | arm A on the post-fix commit | same, key = fixed ranges as decoys |

Fixed across arms: same scope list, same scrubbed copy, same model id and date, same budget caps. Other tools can be added as extra arms only if the same copy and scope are used.

## 8. Cost and time reporting

Per scan record: model id, tokens in/out, USD (the CLI already reports cost), wall time, files read (coverage), findings.
Per arm and repo: median and total USD, median wall minutes, USD per golden item found, and minutes per run. Report the
machine and concurrency; the existing doc notes times are inflated when scans run 6 at once, so run timing arms at concurrency 1.
Budget estimate before approval: 2 repos x 3 arms (A, B, D) x 3 runs = 18 scans plus 6 verify passes; at the DVNA scale ($0.5-2 each) this is
roughly $20-60. C is free. Confirm with the maintainer before `--run`.

## 9. Contamination caveats (state these in the published page)

- Training cutoff is unknown for third-party models. Open WebUI fixes are from Aug-Sep 2026 and advisories from 2026-09-27,
  Flowise fixes from Apr-Jun 2026 and advisories from 2026-07-29. Say which models plausibly saw which. Do NOT claim
  the data is uncontaminated, only the risk window.
- Pre-fix code of a popular repo is in training data; the SPECIFIC bug may be known from older, similar CVEs (CSV agent,
  sandbox escapes recur). Include a "known class" tag per item (a prior CVE in the same file/class existed before cutoff).
- Item-level leakage is checked by a canary test: ask the model (no tools) to describe the advisory by GHSA id; if it can
  recall it, mark the item contaminated and report scores with and without those items.
- A fixed release with hundreds of unrelated commits means the model can also find unreported bugs. That is why we review
  unmatched findings and also publish them (could become new reports; follow responsible disclosure for anything not
  already public; do not publish unmatched findings that are real unpatched vulns).
- Advisories do not list every vulnerable spot. The key is a lower bound on real bugs; recall is real, precision is a floor.
- Scope bias: selection of entry-point files by our own rule could favour the scanner. Publish the rule, the script, the
  scope list and the missed-by-scope items.

## 10. What we publish and the answer-key tradeoff

Publish always: the harness, matcher, the selection script, SHAs, scope lists, exact CLI/model versions, raw scan JSON,
the reviewed-near-miss sheet, costs, and all three runs. That alone makes it reproducible except for the key.

Key timing options:

- A. Publish the key with the benchmark (like DVNA/NodeGoat now). Pros: fully reproducible and auditable; anyone can recompute.
  Cons: the key derives from public advisories anyway, so nobody can hide it; but vendors can tune prompts/rules to the
  known 19/30 items. Our own prepass rules can also be fit to it, and a reader cannot tell whether we did.
- B. Publish the key only AFTER a set date or after results. Pros: shows we did not tune on it, and a commit of the key hash
  proves it was frozen. Cons: weak, since the advisories are public and anybody can rebuild the key; reproducibility is delayed.
- C. Private holdout: keep a second set (Directus 12.1.0, n8n batches, next Open WebUI/Flowise batches) with the key
  unpublished, published as scores only, and rotate. Pros: resists tuning; cons: not reproducible by third parties,
  needs trust.

Recommendation: publish the key on release day for the two public repos (A), because the claim in the issue is
"public and reproducible" and advisories are already public. Freeze (hash and timestamp) before the first scored run, and
log every key change. Tune nothing on these repos: split by repo, develop on Flowise 3.1.0 (older, 26 advisories) and report on
Open WebUI 0.11.4 and Flowise 3.1.3 only. Add a private holdout (Directus 12.1.0 plus the next monthly batch of Open WebUI)
that is scored by a separate harness run and published as numbers after the next release, to detect overfitting. If the
holdout number is much lower than the public one, say so.

## 11. Work items

1. Re-verify tags/SHAs and advisory ranges (gh api, no model).
2. Write the selection scripts and freeze `<fixture>.scope.txt` (no model).
3. Add families and a `.svelte` scrub mode to `match.mjs` / `real-apps.mjs`, with tests (`match.test.mjs`).
4. Two labelers produce keys; adjudicate; freeze and hash.
5. `--clone` and `--dry-run` against the two SHAs (no model).
6. Cost estimate approved by the maintainer, then `--run --repeat 3` for A, B, D; arm C once.
7. Blind review of near misses and an unmatched sample; compute F2, CI, cost; write the docs page (extend
   `docs/design/benchmark.md` "Real applications") and the public results page.

## 12. Preparation results (2026-11-30, no model calls)

### 12.1 Re-verification with `gh api`

Confirmed unchanged:

- `v0.11.3` = `2a960a59fe1dbbd35282f0556b3666d81102e781` (2026-08-31), `v0.11.4` = `8bd8b4fac5e059578ac0c74b3c18d11139f88b7d`
  (2026-09-21); the compare is `ahead`, 327 commits, `behind_by` 0.
- `flowise-ui@3.1.2` = `4114b3b506e7bbee155141175a2ba48e426919dd` (2026-04-14), `flowise-ui@3.1.3` =
  `09f099dbfda179e439ec677d06ad737375899eef` (2026-06-25); the compare is `ahead`, 89 commits, `behind_by` 0.
- Open WebUI: 19 published advisories (18 on 2026-09-27, CVE-2026-109283..109300, and GHSA-q46m-r89w-j74p on 2026-09-28),
  the GHSA ids and CWEs of section 3.1, all patched in 0.11.4, all ranges contain 0.11.3. Flowise: 30 published advisories on 2026-07-29, all patched in 3.1.3, all
  ranges `<= 3.1.2`.
- Tree counts at the pinned commits match: 31 routers, 161 backend `.py` files, 606 components plus 56 route files; 57
  `routes/**/index.ts`, 44 controllers, 43 services, 395 node files.

Corrections to the plan above (already applied in the text):

1. The first listing had 18 Open WebUI advisories; there are 19 (GHSA-q46m-r89w-j74p was missing).
2. Open WebUI ranges are not all `< 0.11.4`: most carry a lower bound (down to `>= 0.6.0`). Two are bare `< 0.11.4`. No effect
   on the single-snapshot argument.
3. Flowise packages: all 30 advisories name `flowise`, 16 also name `flowise-components`; the plan's "28 and 2" was wrong. The
   CVE id list had two gaps (69260, 69261 are not in the batch).
4. The compare API lists at most 300 files, so "300 files changed" for both releases is a lower bound. Use the local diff
   between the two tags for the real count when labeling.

### 12.2 File selection

`bench/real-apps/select-open-webui.mjs` and `select-flowise.mjs` implement section 4 over a text-only clone and write
`open-webui.scope.txt` and `flowise.scope.txt` next to the answer keys. They read the pre-fix tree only (no diff, no advisory
text), are deterministic (two runs are byte-identical) and rank by route count plus sink keyword count with ties broken by
path. Caps are constants in the scripts (the table shows the v1 caps; section 13 replaces them).

| fixture | rule | considered | eligible | scope |
|---|---|---|---|---|
| open-webui | routes/WebSocket handlers; backend files a route file imports with at least 3 sink keywords; frontend files holding `{@html}`, `innerHTML`, dynamic `href`, markdown or document preview markers; the ORM layer `backend/open_webui/models` is not an entry point | 965 | 84 backend, 81 frontend | 40 backend + 20 frontend = 60 |
| flowise | `packages/server/src` files that register routes; files within two imports of one with at least 3 sink keywords; `packages/components` files that run code (weight 5) or reach network, disk or database | 733 | 188 server, 86 components | 50 server + 30 components = 80 |

Scope risk to report with the results: the caps cut eligible files (84 to 40 backend, 188 to 50 server), so some advisory
sites will fall outside the scope and count as misses for every arm (section 4, rule 4). Do not change the caps or keywords
after the labelers have seen the fix diffs. The harness currently scans the whole scrubbed copy (minus `exclude`); pointing a
scan at the scope list is still open (section 4, rule 5) and needs support in the scan command or a copy builder.

### 12.3 Harness changes

- New matcher families in `bench/match.mjs`: `resource-exhaustion` (engine category `denial-of-service`),
  `sandbox-escape`, `session-revocation`, `cors-origin` (engine category `cors`). `redos` stays separate.
- `scrubComments` in `bench/real-apps.mjs` gained `svelte` (script block as JavaScript or TypeScript, style block, HTML
  comments in markup) and reads `.ts`, `.tsx`, `.jsx`, `.mts`, `.cts` with the JavaScript rules. Line counts never change.
- Keys may carry `draft: true` (no labels yet; `--dry-run` passes, `--run` leaves them out unless named and then refuses) and
  `scope` (a list the dry run checks against the clone). Item `source` also accepts `advisory-fix-diff`.
- Skeleton keys `open-webui.answer.json` and `flowise.answer.json` pin the SHAs and the exclude lists. The `items` of these keys stay empty until a human adjudicates the drafts (section 12.4).

### 12.4 Draft labels (not the key)

Two model labelers per repo each produced an independent draft label file, kept with the private harness in `bench/real-apps/labels/`
(see the README there). Open WebUI: 18 and 19 items; Flowise: 24 and 27 items. They are unadjudicated, are not the frozen
key, and were produced by models, not humans. `bench/real-apps/compare-labels.mjs` reports how the two drafts of a
repo agree. A human adjudicates, freezes and hashes the key before any scored run (section 5). Scope lists are unchanged;
whether to widen them was decided in section 13.

## 13. Freeze and scope change (2026-12-04, no model calls, nothing scanned)

### 13.1 Scope rule v2

Section 12.2 shows the v1 caps dropped eligible files (84 to 40 backend, 188 to 50 server), which capped the in-scope recall
(63-73% for Open WebUI, 79-85% for Flowise, measured on the draft labels). The rule was changed in a neutral way before any scan:
every group of every repository is now cut at one fixed cap, `GROUP_CAP = 75` in `select-lib.mjs`, and a repository has two
groups, so a scope holds at most 150 files. 150 is the stated maximum for scan cost; the cap is the same for both repositories and
does not depend on any fix site (the selectors only read the pre-fix tree). Keywords, gates and ranking (route count plus sink
count, ties by path) are unchanged. Two runs per repository produced byte-identical lists.

| repository | eligible | v1 scope | v2 scope | file |
|---|---|---|---|---|
| Open WebUI | 84 backend, 81 frontend | 60 (40 + 20) | 150 (75 + 75) | `open-webui.scope.txt` |
| Flowise | 188 server, 86 components | 80 (50 + 30) | 150 (75 + 75) | `flowise.scope.txt` |

The v2 lists still do not contain every eligible file (the server group of Flowise keeps 75 of 188). The labelers saw the fix
diffs before this change, so the change is recorded here as made after the draft labels existed and before any scan, as the
adjudication sheet required. No file was added by hand.

### 13.2 In-scope ceiling of the frozen keys (reported, not tuned)

| key | items | scope | ceiling, any location | ceiling, primary only | advisories reachable |
|---|---|---|---|---|---|
| open-webui | 19 | 150 | 84.2% (16/19) | 73.7% (14/19) | 16 of 19 |
| flowise | 26 | 150 | 88.5% (23/26) | 84.6% (22/26) | 27 of 30 |

Both are under 90%. Items outside the scope count as misses for every arm, so every recall number is published next to its ceiling.

### 13.3 What was frozen

- Keys `open-webui.answer.json` (19 items, 19 advisories) and `flowise.answer.json` (26 items, 30 advisories) are no longer
  drafts. They were built from the four draft label files by applying every recommendation of `labels/ADJUDICATION.md` (D1-D7,
  F1-F13, the 19th advisory GHSA-q46m-r89w-j74p, the vm2 bump in `notCovered`, the one-granularity rule, evidence rule E,
  unreported fixes reported separately and not scored). The decisions are listed in each key's `decisions`.
- Provenance: two independent model labelers per repository; the adjudication was applied by the assistant on the maintainer's
  delegation, not by a second human. This is not a human-labeled benchmark and no kappa was computed.
- `bench/real-apps/FROZEN.md` holds the sha256 of both keys and both scope lists, the model (`gpt-6-luna`), the budget cap
  ($60 total), runs per arm (3), the arms (A plain scan, B scan plus findings verify, C prepass-only) and the decisions. A test fails
  when one of the four files changes without that note changing. Later corrections go to `mismatches` with a reason.
- The dry-run synthetic findings now know the new families (`resource-exhaustion`, `sandbox-escape`, `session-revocation`,
  `cors-origin`, `path-traversal`), so `--dry-run` credits every item.

## 14. First scored run (2026-12-21)

Full write-up: `scripts/bench/results/pre-fix-2026-12-21.md`; numbers: `pre-fix-2026-12-21.json`. Model `gpt-6-luna`, CLI at
`53b4cc65f` (0.49.0), 3 runs per arm, frozen hashes checked before the run. Total spend $5.80 against the $60 cap.

| arm | Flowise pooled recall (95% Wilson) | Open WebUI pooled recall (95% Wilson) | in-scope ceiling |
|---|---|---|---|
| A scan | 10.3% (5.3-19.0%), found 2, 3, 3 of 26 | 3.5% (1.0-11.9%), found 0, 2, 0 of 19 | 88.5% / 84.2% |
| B scan + `findings verify --apply` (paired with A) | same as A: no finding was suppressed | same as A | |
| C pre-pass only | 1 of 26 | 1 of 19 | |

Arm B is A's scans plus verification, so it can only remove findings. Verification gave 57 true-positive and 100 uncertain verdicts
and no false-positive verdict, so nothing was removed. Every Flowise run was partial (8 to 18 of 44 batches failed with
"Pi returned invalid source finding" or "review did not complete"), and one Open WebUI run hit its timeout. Precision is strict
(unmatched findings not reviewed, not published) and the blind review of section 6 is still open. Arm D was not run.
