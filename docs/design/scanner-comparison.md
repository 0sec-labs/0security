# Scanner comparison: one ground truth, one scorer, several scanners

This page records the baselines for a fair, repeatable comparison of `0 scan` against other scanners, and the harness that produced them. The goal is a fixed yardstick for later work on the model layer. **Nothing here is tuned.** Measured on 2026-11-29/30 on one shared Mac (see "Runtime" for why times are rough), with the CLI at 0.47.0 built from `main` at `2a2ef2a29` and Foxguard 0.14.3 built from `packages/foxguard` in the same checkout.

Harness: `scripts/bench/compare/`. Raw results of our own scans (findings and numbers only, no credentials, no environment, no session text): `scripts/bench/compare/results/`. The raw outputs of the other scanners (SpotBugs, Semgrep, CodeQL) are not kept in this repository; the tables below are the record, and the commands and pinned versions in this document reproduce them. Tests: `scripts/bench/compare/compare.test.mjs`.

## Where we are weak (read this first)

Numbers below are the baselines in the table; every sentence repeats a cell of it.

- **On the OWASP Benchmark our model tier is the weakest of the five on the same 306 cases, except SpotBugs.** `0 scan` with `gpt-6-luna`: score 23.7 ± 6.2 (TPR 28.9%, FPR 5.2%, three repeats of 30.6, 22.0 and 18.6). On the same sample Foxguard scores 72.7, CodeQL 50.6, Semgrep 38.3 and SpotBugs + FindSecBugs 18.2. The model tier has by far the lowest false-positive rate (5%) and by far the lowest recall (29%): it reports few findings (37 to 73 per run for 306 files) where the pattern tools flag almost everything that looks like the template. It finds nothing in weak random (0%) and almost nothing in trust boundary (2%), hash (14%), crypto (14%) and secure cookie (19%): the classes that need a rule ("this API is always wrong"), not reasoning. Part of this is protocol (the scan reviews a folder in bulk and reports what stands out; no per-file verdict), see biases. It is the product's real behaviour on this input.
- **The model tier varies a lot between identical runs**: TPR 37.8%, 27.8%, 21.2% on the same files (score 30.6, 22.0, 18.6), with 73, 57 and 37 findings. A hill-climb must average several repeats before believing a difference smaller than about 10 score points on this sample.
- **Foxguard's OWASP score (73) is the best here and the least trustworthy**: its rules were measured against this benchmark during development (it has its own OWASP harness). It is also the cheapest and fastest (46 s for 2,740 files). On the apps it finds 2 of 32 Juice Shop items, 3 of 17 NodeGoat, 4 of 17 DVNA, 2 of 9 VAmPI, and **0 of 28 planted bugs on the hard fixtures**. The OWASP number says nothing about those.
- **No pattern scanner finds any hard-fixture bug** (Foxguard, Semgrep and CodeQL: 0 of 10, 10 and 8; SpotBugs and CodeQL on `java-ledger` did not run). These are missing-authorization bugs that need the call graph and the sibling routes; no rule describes them. This is where the model tier earns its cost: 9.0 of 10 on `java-ledger`, 8.7 of 10 on `ts-workspace`, 7.3 of 8 on held-out `variants-tenant` (recall 87 to 92%).
- **But its precision on those fixtures is low**: 19 to 23 findings per fixture for 8 to 10 planted bugs. Strict precision 36 to 48% and decoy precision 54 to 65% (the second counts only findings the key calls wrong, the first also counts real extras the key does not list). Roughly one finding in two or three is a false positive or at least unconfirmed. Filing it as "noise" or "extra true bug" needs a human; the key cannot tell.
- **Known apps: the model tier is ahead but far from complete.** Recall 59% on DVNA (10 of 17), 59% on VAmPI (5.3 of 9), 41% on NodeGoat (7 of 17). Pattern tools are at 11 to 41%. On Juice Shop (32 keyed items, 14 of them in the Angular frontend, infrastructure or data files) every pattern tool is below 16%; the model tier was not run on it, so there is no baseline for the hardest app.
- **Cost and time**: a model run of one fixture or the OWASP sample takes 100 to 950 seconds and the CLI estimates $0.01 to $0.46 of API-equivalent spend and 0.3 to 10 million tokens (cached input included); a pattern tool takes 0 to 305 seconds and nothing. CodeQL and SpotBugs need a compile for Java.
- **Reliability**: 3 of the 21 model runs ended partial (some groups of files not reached) and one more died at start-up with no report (3 seconds, exit 1; it was run again by resume and the harness now retries start-up failures up to 3 times in the first 90 seconds). Partial runs are scored as they are and listed under the table.
- **What the numbers do not say**: they say nothing about real-world precision, about any language other than Java and TypeScript or JavaScript (plus one Python app), or about repositories larger than the fixtures. One run per scanner-only tool; three per model case; no confidence intervals.

## Reconciliation: Foxguard "22 percent" and "91 percent" on the same Benchmark

**Do not quote either number externally as the scanner's detection rate.** They are two different Foxguard builds scored with two different averages, and neither is a measure of how the scanner does on code it was not tuned against (see biases).

`docs/qualification/enterprise-completion-status.md` records 312 TP / 1,103 FN / 52 FP / 1,273 TN on the full OWASP Benchmark Java (22 percent). The table above says Foxguard has TPR 92.1 and FPR 18.8 on the same 2,740 cases. Both are right for what they measured. Checked on 2026-11-29 by building Foxguard at three commits and running each through this harness's scorer on all 2,740 cases (`foxguard --format sarif <folder>`, scratch working directory, once as the harness runs it and once with the engine's isolation argument `--config <empty file>`):

| Foxguard build | invocation | findings | TP | FN | FP | TN | TPR, pooled | FPR, pooled | TPR, mean of 11 categories | FPR, mean of 11 categories |
|---|---|---|---|---|---|---|---|---|---|---|
| 0.14.2 at `60243ac50` (the build of the old receipt) | plain and `--config <empty>` | 1,697 | 303 | 1,112 | 51 | 1,274 | 21.4% | 3.8% | 11.8% | 2.4% |
| 0.14.3 at `2a2ef2a29` (the table above) | plain and `--config <empty>` | 3,134 | 1,319 | 96 | 278 | 1,047 | 93.2% | 21.0% | 92.1% | 18.8% |
| 0.14.3 at `main` (after the Java taint rules for XXE, reflected XSS, open redirect, expression language, JNDI, log injection and FreeMarker/JSP) | plain and `--config <empty>` | 3,268 | 1,319 | 96 | 345 | 980 | 93.2% | 26.0% | 92.1% | 27.1% |

What explains the two numbers:

- **The scanner version is the cause.** The receipt's build has no rules for weak digests, weak ciphers, insecure cookies, predictable random, path traversal, LDAP and XPath injection (added in #757 and #761, 2026-11-26/27) and no cross-file constant resolution (#776). Its per-category receipt shows 0 TP for crypto, hash, LDAP, path traversal and secure cookie; those are exactly the classes those commits added. With them, TP goes from about 300 to 1,319 of 1,415. Scored by the same scorer, the old build gives 303/1,112/51/1,274: within 9 TP and 1 FP of the receipt, so the scoring convention is not what separates 22 and 91.
- **The averaging is the second, small difference.** The 91 to 92 percent in the table is the Benchmark's own score convention (TPR and FPR per category, averaged over the 11 categories); the old build's "22 percent" is pooled (TP over all real cases). The same old build is 21.4% pooled and 11.8% category-mean. The same new build is 93.2% pooled and 92.1% category-mean.
- **The isolation arguments change nothing.** `--config {emptyConfig}` (the engine passes an empty file; `/dev/null` was also tried on the newest build) gave byte-identical SARIF counts to the plain call on every build. Foxguard has no tiers or rule sets to choose here: the same built-in rules ran every time. The only difference between the engine's pre-pass and this harness is that the engine hands the model the first 60 hits as leads, which is not part of any scanner score.
- **The rules were written against this Benchmark.** Foxguard carries an OWASP Benchmark precision harness, so the 92 percent is a development score. It is expected to be high, and it says nothing about unseen code (hard fixtures: 0 of 28 planted bugs, see above).
- **A third number to know about:** the table's FPR (18.8% category-mean) is for the build at `2a2ef2a29`. Foxguard at `main` produces 67 more false positives on the same cases (345, FPR 27.1% category-mean) at the same recall, because the newer taint rules fire on not-real cases too. The table has not been regenerated; a Foxguard row must name its commit.

The numbers above were produced by an ad hoc script over the committed scorer (`score.mjs`, unchanged). Foxguard 0.14.2 and the `2a2ef2a29` build were built from `git archive` copies of those commits with `cargo build --release --locked -p foxguard`.

## Baseline table

Generated by `node scripts/bench/compare/report.mjs` from the raw results. Sections: OWASP Benchmark (overall and per category), hard fixtures, known apps, runs that did not complete.

### OWASP Benchmark Java v1.2beta

Score = TPR - FPR, averaged over the 11 categories (the Benchmark's own convention); pooled = all cases together. Scanner-only tools ran every case; the model tier ran the 306-case sample, so each tool is also scored on that same sample (apples to apples). Mean ± sample standard deviation over repeats where there are several.

| scanner | cases scored | TPR % | FPR % | score | pooled score | runtime s | tokens | cost | runs |
|---|---|---|---|---|---|---|---|---|---|
| codeql | all (2740) | 96.5 | 44.3 | 52.2 | 50.2 | 215 | - | - | 1 |
| codeql | dev (2193) | 96.6 | 44.1 | 52.5 | 50.0 | 215 | - | - | 1 |
| codeql | heldout (547) | 96.0 | 45.2 | 50.9 | 50.8 | 215 | - | - | 1 |
| codeql | sample (306) | 96.8 | 46.1 | 50.6 | 50.6 | 215 | - | - | 1 |
| foxguard | all (2740) | 92.1 | 18.8 | 73.3 | 72.2 | 46 | - | - | 1 |
| foxguard | dev (2193) | 92.5 | 19.0 | 73.5 | 71.9 | 46 | - | - | 1 |
| foxguard | heldout (547) | 90.7 | 18.4 | 72.3 | 73.6 | 46 | - | - | 1 |
| foxguard | sample (306) | 90.9 | 18.2 | 72.7 | 72.6 | 46 | - | - | 1 |
| semgrep | all (2740) | 88.1 | 55.3 | 32.8 | 42.2 | 305 | - | - | 1 |
| semgrep | dev (2193) | 89.0 | 54.5 | 34.6 | 42.2 | 305 | - | - | 1 |
| semgrep | heldout (547) | 84.0 | 58.3 | 25.7 | 41.8 | 305 | - | - | 1 |
| semgrep | sample (306) | 90.3 | 51.9 | 38.3 | 38.2 | 305 | - | - | 1 |
| spotbugs | all (2740) | 97.2 | 79.3 | 17.9 | 30.5 | 124 | - | - | 1 |
| spotbugs | dev (2193) | 97.2 | 79.3 | 17.9 | 30.4 | 124 | - | - | 1 |
| spotbugs | heldout (547) | 97.2 | 79.2 | 18.0 | 30.5 | 124 | - | - | 1 |
| spotbugs | sample (306) | 97.4 | 79.2 | 18.2 | 18.1 | 124 | - | - | 1 |
| zero-model | sample (306) | 28.9 ± 8.3 | 5.2 ± 2.3 | 23.7 ± 6.2 | 23.5 ± 6.1 | 480 (305-674) | 4905k | $0.15 | 3 |

### Per category on the model-tier sample

Each cell is TPR / FPR in percent (mean over repeats for the model tier).

| category | real/not real | codeql | foxguard | semgrep | spotbugs | zero-model |
|---|---|---|---|---|---|---|
| cmdi | 14/14 | 100% / 43% | 79% / 50% | 79% / 79% | 100% / 100% | 26% / 12% |
| crypto | 14/14 | 100% / 100% | 100% / 29% | 100% / 7% | 100% / 100% | 14% / 5% |
| hash | 14/14 | 71% / 43% | 71% / 0% | 71% / 0% | 71% / 0% | 14% / 0% |
| ldapi | 14/14 | 100% / 57% | 86% / 0% | 100% / 79% | 100% / 100% | 64% / 12% |
| pathtraver | 14/14 | 100% / 57% | 86% / 71% | 100% / 71% | 100% / 100% | 31% / 7% |
| securecookie | 14/14 | 100% / 0% | 100% / 0% | 100% / 100% | 100% / 100% | 19% / 0% |
| sqli | 14/14 | 93% / 93% | 86% / 7% | 93% / 79% | 100% / 100% | 57% / 5% |
| trustbound | 14/14 | 100% / 64% | 93% / 0% | 64% / 29% | 100% / 100% | 2% / 0% |
| weakrand | 14/14 | 100% / 0% | 100% / 0% | 100% / 0% | 100% / 0% | 0% / 0% |
| xpathi | 12/14 | 100% / 21% | 100% / 7% | 100% / 64% | 100% / 100% | 44% / 14% |
| xss | 14/14 | 100% / 29% | 100% / 36% | 86% / 64% | 100% / 71% | 45% / 2% |

### Hard fixtures (strict matcher)

Found = planted bugs credited (path, line, family and, where the item has one, a mention of the named route or entity). Precision (strict) = credited findings / all findings: every other finding counts against it, including real extras the key does not list, so it is a lower bound. Precision (decoy) = found / (found + decoy hits + findings in verified-clean files): only findings the key says are wrong. Model tier: mean over repeats.

| scanner | fixture | split | found / planted | recall % | findings | precision strict % | precision decoy % | runtime s | tokens | cost | runs |
|---|---|---|---|---|---|---|---|---|---|---|---|
| codeql | ts-workspace | dev | 0.0 / 10 | 0.0 | 4.0 | 0.0 | n/a | 33 | - | - | 1 |
| codeql | variants-tenant | heldout | 0.0 / 8 | 0.0 | 12.0 | 0.0 | n/a | 26 | - | - | 1 |
| foxguard | java-ledger | dev | 0.0 / 10 | 0.0 | 4.0 | 0.0 | n/a | 1 | - | - | 1 |
| foxguard | ts-workspace | dev | 0.0 / 10 | 0.0 | 1.0 | 0.0 | n/a | 0 | - | - | 1 |
| foxguard | variants-tenant | heldout | 0.0 / 8 | 0.0 | 0.0 | n/a | n/a | 0 | - | - | 1 |
| semgrep | java-ledger | dev | 0.0 / 10 | 0.0 | 0.0 | n/a | n/a | 9 | - | - | 1 |
| semgrep | ts-workspace | dev | 0.0 / 10 | 0.0 | 1.0 | 0.0 | n/a | 14 | - | - | 1 |
| semgrep | variants-tenant | heldout | 0.0 / 8 | 0.0 | 1.0 | 0.0 | n/a | 9 | - | - | 1 |
| zero-model | java-ledger | dev | 9.0 ± 0.0 / 10 | 90.0 ± 0.0 | 19.3 ± 4.5 | 48.3 ± 11.3 | 65.4 ± 15.9 | 623 (432-953) | 9317k | $0.37 | 3 |
| zero-model | ts-workspace | dev | 8.7 ± 0.6 / 10 | 86.7 ± 5.8 | 23.3 ± 1.2 | 37.1 ± 0.7 | 55.3 ± 1.7 | 703 (575-922) | 9967k | $0.46 | 3 |
| zero-model | variants-tenant | heldout | 7.3 ± 0.6 / 8 | 91.7 ± 7.2 | 21.0 ± 6.1 | 36.2 ± 6.7 | 54.0 ± 16.7 | 507 (426-662) | 7272k | $0.33 | 3 |

### Known-vulnerable apps

Found = key items credited by the same matcher. Keys list only what the projects document (see the design doc for what is and is not ground truth), so precision is not reported: a finding off the key may be a real bug.

| scanner | app | split | found / key items | recall % | findings | unmatched findings | runtime s | tokens | cost | runs |
|---|---|---|---|---|---|---|---|---|---|---|
| codeql | dvna | dev | 6.0 / 17 | 35.3 | 33.0 | 27.0 | 40 | - | - | 1 |
| codeql | nodegoat | heldout | 6.0 / 17 | 35.3 | 17.0 | 8.0 | 48 | - | - | 1 |
| codeql | juice-shop | heldout | 3.0 / 32 | 9.4 | 39.0 | 36.0 | 46 | - | - | 1 |
| foxguard | dvna | dev | 4.0 / 17 | 23.5 | 10.0 | 2.0 | 0 | - | - | 1 |
| foxguard | nodegoat | heldout | 3.0 / 17 | 17.6 | 7.0 | 2.0 | 0 | - | - | 1 |
| foxguard | vampi | dev | 2.0 / 9 | 22.2 | 3.0 | 1.0 | 0 | - | - | 1 |
| foxguard | juice-shop | heldout | 2.0 / 32 | 6.3 | 35.0 | 33.0 | 1 | - | - | 1 |
| semgrep | dvna | dev | 7.0 / 17 | 41.2 | 22.0 | 8.0 | 16 | - | - | 1 |
| semgrep | nodegoat | heldout | 4.0 / 17 | 23.5 | 17.0 | 8.0 | 10 | - | - | 1 |
| semgrep | vampi | dev | 1.0 / 9 | 11.1 | 1.0 | 0.0 | 14 | - | - | 1 |
| semgrep | juice-shop | heldout | 5.0 / 32 | 15.6 | 69.0 | 63.0 | 88 | - | - | 1 |
| zero-model | dvna | dev | 10.0 ± 1.0 / 17 | 58.8 ± 5.9 | 12.0 ± 3.0 | 0.3 ± 0.6 | 226 (142-316) | 2081k | $0.09 | 3 |
| zero-model | nodegoat | heldout | 7.0 ± 0.0 / 17 | 41.2 ± 0.0 | 10.7 ± 0.6 | 3.3 ± 0.6 | 206 (153-270) | 1264k | $0.05 | 3 |
| zero-model | vampi | dev | 5.3 ± 0.6 / 9 | 59.3 ± 6.4 | 5.7 ± 1.2 | 0.3 ± 0.6 | 103 (86-124) | 275k | $0.01 | 3 |

### Runs that did not complete

Partial runs are included in the tables above; failed runs are not.

| scanner | dataset | unit | status | coverage |
|---|---|---|---|---|
| zero-model | hard | java-ledger-r3 | partial | reviewed 235 of 235 entry points; 23 of 40 groups of other files reviewed; 17 not reached; 40 files never opened |
| zero-model | hard | ts-workspace-r2 | partial | reviewed 210 of 210 entry points; 9 of 11 groups of other files reviewed; 2 not reached; 5 files never opened |
| zero-model | owasp | sample-r2 | partial | reviewed 10 of 10 entry points; 12 of 13 groups of other files reviewed; 1 not reached |

## What was run

| tool | version and rules | datasets | notes |
|---|---|---|---|
| Foxguard (ours, scanner only) | 0.14.3, rules built into this repository | OWASP (all 2,740), hard fixtures, apps | `foxguard --format sarif <folder>` |
| `0 scan` (ours, model tier) | CLI 0.47.0, provider `chatgpt-codex`, model `gpt-6-luna`, reasoning effort `medium` (the engine default; read from the saved threads, not passed), pre-pass on (Foxguard leads) | OWASP sample (306 cases, 3 repeats), hard fixtures (3 repeats), apps except Juice Shop (3 repeats) | fresh `HOME` per run, `--budget` per run, `--concurrency 3` |
| Semgrep | CE 1.176.0 with `semgrep/semgrep-rules` at `a5ad1714f00c` (the `java`, `javascript`, `typescript`, `python` folders) | OWASP, hard fixtures, apps | `--metrics=off`; rules cloned at the pinned commit, not the registry, so the ruleset cannot drift |
| CodeQL | CLI 2.27.6, `codeql/java-queries@1.12.2` and `codeql/javascript-queries@2.5.2`, suite `security-extended` | OWASP (Java), the two TypeScript hard fixtures, DVNA, NodeGoat, Juice Shop | see "License" below |
| SpotBugs + FindSecBugs | SpotBugs 4.8.6, `findsecbugs-plugin` 1.13.0 (Maven Central, pinned in `java/spotbugs-pom.xml`), `-effort:max -low` | OWASP only | bytecode of the cases |
| OpenGrep | not installed on this machine | none | skipped |

Not run, and why:

- **CodeQL on `java-ledger`, SpotBugs on `java-ledger`**: the fixture is a Spring service with no resolved build here; no build, no bytecode and no CodeQL database. Marked as not run, not as zero.
- **CodeQL on VAmPI (Python)**: the Python pack was not downloaded; Python was not part of the brief for CodeQL.
- **SpotBugs on the JavaScript and Python apps**: Java only.
- **`0 scan` on Juice Shop**: the scanned copy is large (the Angular frontend is in it); it was left out to keep the spend inside the caps. Scanner-only tools did run on it.
- **Held-out OWASP cases under the model tier**: the model tier ran the 306-case sample, which is drawn from the non-held-out cases, so it has no held-out number yet. Scanner-only tools have held-out numbers (the table scores each tool on `all`, `dev`, `heldout` and `sample`).
- **Commercial tools**: not run, see below.

### License of each run

- CodeQL: its terms ([`github/codeql-cli-binaries` LICENSE.md](https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md)) allow analysis of open-source codebases (code under an OSI-approved license), academic research and demonstration; they do not allow use on other code. Every dataset it ran on here is OSI-licensed (OWASP Benchmark GPL-2.0, DVNA and Juice Shop and VAmPI MIT, NodeGoat Apache-2.0, our fixtures MIT/Apache-2.0). The runner refuses CodeQL for a dataset that is not marked open source. **Do not point it at a customer repository or private code.**
- Semgrep Rules License v1.0: internal business use only, no redistribution. The rules are cloned at run time and are not copied into this repository; numbers are aggregate results.
- SpotBugs (LGPL-2.1) and FindSecBugs (LGPL-3.0): no restriction on running them.
- OWASP Benchmark is GPL-2.0, Juice Shop MIT; both are fetched at run time at a pinned commit into a cache folder outside the repository. Nothing third-party is vendored. The derived Juice Shop key is a list of file and line numbers and challenge names.

## Ground truth

### 1. OWASP Benchmark Java v1.2beta

- Pin: `https://github.com/OWASP-Benchmark/BenchmarkJava`, tag `1.2beta`, commit `2734ae486356765ea4e45393a28e20bcb5047f8c`; `expectedresults-1.2beta.csv` SHA-256 `ae8e9386b13ec0164500f1a6fa3d0fa981495911a0f29e88a611e9a9df1b4567`. The loader refuses any other commit or CSV. 2,740 cases, 11 categories, 1,415 real and 1,325 not real.
- The tag is named `1.2beta`; it is the "v1.2" 2,740-case release. The `master` branch carries the same cases under `expectedresults-1.2.csv`.
- Scoring (`score.mjs`): a case is detected when a finding sits in that case's file and is about the case's category. A finding is about a category when its CWE tags include one of the category's CWE ids (the Benchmark's own CWE plus the usual neighbours: CWE-338 for weak random, CWE-916 for hashes, and so on), or its rule id, title or category names the category in words (needed for tools that carry no CWE; the word lists are the ones `triage-truth.mjs` already uses). Per category: TPR over real cases, FPR over not-real cases, score = TPR - FPR. Overall follows the Benchmark's scorecard: the mean over the 11 categories. The pooled rates (all cases together) are in the table because categories differ in size.
- Sensitivity of the matching rule: scoring with CWE only changes Foxguard and Semgrep not at all (all their findings carry CWE tags). SpotBugs moves from 17.9 to 21.1 because only about 45% of its findings carry a CWE; the word fallback costs it a little FPR. The rule is the same for every tool.
- The Benchmark's own scoring counts a tool's output per test case, which is what this does; it is not the official scorecard generator (BenchmarkUtils) and the numbers can differ by a few points from it.
- Findings in helper files (not a `BenchmarkTest*.java`) and findings that name a different category in a case file do not enter the rates; the result file records their counts.

### 2. Hard fixtures (our own, frozen)

`scripts/bench/code-index-hard`: `java-ledger` (10 planted bugs, 35 decoys), `ts-workspace` (10, 29 decoys) and `variants-tenant` (8). Multi-hop authorization and business-logic bugs in services of 100 to 300 files, written to have headroom. Matcher: `scripts/bench/match.mjs` with the strict oracle (path, line within 3 of the item or its `alsoAt` spots, family, and a mention of the named route or entity). The same matcher reads every scanner; a CWE tag adds the families it implies (CWE-89 means SQL injection and so on) so tools that do not word their findings like ours are not penalised for wording.

Precision is reported two ways because the key is not exhaustive: **strict** = credited / all findings (every non-key finding counts against it, including real extras, so it is a lower bound) and **decoy** = found / (found + decoy hits + findings in files verified correct). Neither is a true precision.

These fixtures were written by us and used while building 0's scan; the scanner-only tools did not see them. They are our own test, not an independent one (see biases).

### 3. Known-vulnerable apps

| app | pin | key | split |
|---|---|---|---|
| DVNA | `9ba473add536` | 17 items from `docs/solution/*.md` (the project's own file and function) | dev |
| VAmPI | `f16052dce83f` | 9 classes from the README, lines located by us; 6 documented-safe decoys | dev |
| NodeGoat | `c5cb68a7084e` | 17 items from the tutorial pages (16 documented, 1 located by us) | held out |
| Juice Shop v20.5.0 | `ab1f9935be5a` | 32 items derived here from the project's own `vuln-code-snippet vuln-line` markers and `challenges.yml` | held out |

The first three keys already existed (`scripts/bench/real-apps`, see `docs/design/benchmark.md`) and are reused unchanged. The scanned copy blanks comments that name the flaw and leaves out the answer source, exactly as the earlier harness does.

**What is not true ground truth.** These are lists of what each project documents, not lists of every weakness. A finding that is not on a key is "unmatched" and may be a real bug; no precision is reported for apps. Juice Shop: only the 32 challenges that carry a code-snippet marker are keyed (of 118; 5 markers belong to categories a code scanner does not label and are left out and recorded in the key). The mapping from a challenge category to scanner families (`derive-juice-key.mjs`, `CATEGORY_FAMILIES`) is our decision and is generous (an injection challenge is credited by SQL or command injection). The marker comments are cut from the scanned copy, but the project name and structure are visible, so a model may know Juice Shop. VAmPI's lines and NodeGoat's one absence item were located by us. A key item is a place, so a tool that reports the right class one function away gets no credit.

## Held-out split

A fixed list the hill-climb must never tune on: change a prompt, a rule, a threshold, a tool set or a model setting looking at these, and the number stops meaning anything. Evaluate on them once per decision.

- **OWASP**: `scripts/bench/compare/splits/owasp-heldout.json`, 547 case ids (20% of every (category, real or not) group, chosen by ranking `sha256("0security-bench-compare-v1:" + name)`). Regenerate or verify with `node scripts/bench/compare/make-splits.mjs [--check]`. The model-tier sample (`splits/owasp-model-sample.json`, 306 ids, 14 real and 14 not-real per category, 12 real for XPath injection) is drawn from the other 80%: it is what a hill-climb may tune on. A test fails if the two overlap.
- **Hard fixtures**: `variants-tenant` is held out. `java-ledger` and `ts-workspace` are development.
- **Apps**: NodeGoat and Juice Shop are held out; DVNA and VAmPI are development.
- The sample and the held-out list are chosen by hash, not by looking at any scanner's result.

Caveat: the earlier benchmark work in this repository (`docs/design/benchmark.md`, `hard-benchmark.md`) already looked at DVNA, NodeGoat, VAmPI and the hard fixtures, and 0's scan prompts were adjusted while looking at some of them. So "held out" for those means "from now on", not "never seen". The OWASP split is clean in that sense for 0's model layer (no OWASP-driven tuning of the scan prompt is recorded), but not for Foxguard's rules (below).

## Methodology

- One command per scanner and dataset: `node scripts/bench/compare/run.mjs --scanner <foxguard|semgrep|codeql|spotbugs|zero-model|import> --dataset <owasp|hard|apps>`. Each unit (the whole benchmark, one fixture, one app, one model repeat) writes one JSON file and is skipped next time (resume); `--force` redoes it. `--dry-run` lists what is available and planned without touching the network or a scanner.
- The scorer (`score.mjs`) reads normalised findings (`normalize.mjs`: SARIF, 0's JSON report, or CSV), so one code path scores every tool. The runner stores the findings; `report.mjs` scores them again, so a scorer fix rescores old runs.
- Model tier: every run is pinned to provider `chatgpt-codex` and model `gpt-6-luna` and the run **fails** if the saved threads show any other model or provider (`model-mismatch`; the series stops, nothing falls back). The provider, model, observed models, observed providers and reasoning effort are in every result file. Fresh `HOME` per run; the login file's location is passed to the CLI and its contents are never read by the harness. Hard caps: `--max-runs` (default 3), `--max-minutes` (default 240), `--budget` per run, `--timeout`; the series stops on a rate limit. A subscription run has no per-token price, so the "cost" column is the CLI's own estimate of API-equivalent spend.
- The model tier scans the staged sample folder as a repository would be scanned: `0 scan <folder>` with the product defaults (batches auto, pre-pass on). It sees only the sampled files; the source tools read the whole `src/main/java` tree (helpers included). That is a difference in input, not an advantage for one side: the helper files hold the shared sources and sinks, and the model tier gets none of them.
- Variance: scanner-only tools are deterministic, so one run each. The model tier has 3 repeats; the table shows mean ± sample standard deviation (n = 3 is too few for confidence intervals; read the ± as a rough spread).

### Runtime

Times are wall clock on one shared MacBook Pro that was also running other sessions' builds and scans (load average above 100 during these runs). Foxguard and the model tier are the numbers to compare in order of magnitude, not to the second. CodeQL's time includes building the database (and for Java, compiling the cases); SpotBugs' time is analysis only and the Maven compile (about a minute) is separate. The model tier's token total is what the CLI reports for the run, including cached input, so it is far larger than the text the model produced.

## Commercial tools

Checkmarx and similar tools were **not run** and no result for them is guessed or quoted from memory.

**Ingesting an export.** Run the tool yourself under your license on the same ground truth and score the export with the same code:

```bash
# OWASP Benchmark: scan the pinned checkout (node scripts/bench/compare/run.mjs prints its location with any run), export SARIF or CSV
node scripts/bench/compare/run.mjs --scanner import --dataset owasp --file export.sarif --label <tool-and-version>
# hard fixtures and apps: one export per fixture or app, paths relative to the scanned folder
node scripts/bench/compare/run.mjs --scanner import --dataset hard --units java-ledger --file export.sarif --label <tool-and-version>
node scripts/bench/compare/report.mjs
```

SARIF 2.1.0 (CWE read from rule tags or taxonomy relationships), 0's own JSON report and CSV (columns: a path or file column, line, rule or title, CWE, optional severity and description) are accepted. For a customer repository without ground truth, `0 findings import <file.sarif>` loads the export into the findings store for triage next to 0's own findings; scoring needs a labelled set, which a customer repository does not have unless someone labels it.

**Published OWASP Benchmark results for commercial vendors.** None found that name a vendor. Checked: the OWASP Benchmark project page (`https://owasp.org/www-project-benchmark/`, which lists no vendor scores) and the scorecard in the pinned checkout itself (`scorecard/Benchmark_v1.1,1.2beta_Scorecard_for_Commercial_Tools.html`, generated for Benchmark v1.1 and 1.2beta), which reports only the lowest, average and highest score per category over an unnamed set of commercial tools (for example command injection 0, 16, 25 and cross-site scripting 9, 22, 39 percent) and no vendor names. Vendor sites were not searched exhaustively; if you find a vendor's own page, add it here with its URL and date only after reading it.

**Do not publish numbers for these tools without checking the license.** Many commercial EULAs restrict publishing benchmark or comparison results, which is also why OWASP's own scorecard anonymises them. Get written permission or legal review before any number for a named commercial tool leaves the company.

## Known biases

- **OWASP Benchmark is synthetic.** Each case is a small servlet built from one template with one source, one sink and a possible sanitiser; real code does not look like this. A high score says a tool handles these templates, not that it finds bugs in a real service. Not-real cases are safe by construction (a constant, a safe API), which rewards flow-insensitive tools differently from flow-sensitive ones.
- **Scanner rules were written against it.** The Benchmark is the most-used SAST test. Foxguard carries an OWASP Benchmark precision harness (`packages/foxguard/benchmarks/precision/owasp_java.py` and its test), so its rules were measured against this benchmark while they were written, and it has rules for the Benchmark's classes (trust boundary, LDAP, XPath, secure cookie); its 73-point score is a score on a test its rules were developed with, not a measure of how it does on other Java. Semgrep's and CodeQL's rule authors have also looked at it. Their results are less likely to be tuned, but "not tuned" is not known either.
- **Models may have memorised it.** The Benchmark is public since 2015, in many training sets, and its file names and shapes are recognisable. The model tier's number could be inflated by recall. The result here is low anyway, so the bias did not help it much, but it means a later rise on OWASP alone must not be taken as progress; use the held-out fixtures and apps and a repository that is not public.
- **Hard fixtures are ours.** They were written for our scan, in the shape of bugs we wanted to measure, and early work on 0's scan looked at them. Precision on them is bracketed, not measured (see above).
- **Apps' keys are partial** (see above), and the tools' match is by line and class.
- **Input difference**: source tools read the helper files; the model tier gets the sampled files only. CodeQL and SpotBugs read compiled code; Foxguard and Semgrep read text.
- **Cost and time are not comparable across rows.** A pattern scanner costs seconds and no money; the model tier costs minutes and tokens; CodeQL's time includes a build. The machine was shared.
- **Model tier is the product default, not a best case.** `0 scan` reviews a folder as a repository: it groups files into batches by entry point and reports the findings it judges worth reporting, not one verdict per file. On the OWASP sample the engine found 10 entry points and 13 groups of other files for 306 servlets, so most cases were reviewed in bulk and reported only when they stood out. That is a property of the product, and also the reason its recall here is low; a protocol that asks for a verdict per file (small chunks, or a per-file prompt) would likely score higher and has not been run.
- **The category match for `0 scan`** reads its labels (`sql-injection`, `command-injection`, ...) with the word lists above. A few findings in case files named another category (counted in the result file, not scored).

## Open items

- A per-file or small-chunk protocol for the model tier on OWASP, so recall is not limited by how the scan batches files.
- The held-out OWASP cases under the model tier (547 cases, one run each) once a change is ready to be judged.
- Java build for `java-ledger` so SpotBugs and CodeQL can run on it.
- OpenGrep, if installed.
- A repository that is not public to check the memorisation bias.
