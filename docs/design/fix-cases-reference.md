# Fix cases: reference-fix check

- Date: 2026-12-05
- Model: none. This is not a model result and says nothing about how often `0security findings fix` succeeds.
- Cases: 17, of which 7 Java (4 javac + 3 synthetic `kind=vul4j`)

Each classic row runs the case's own checks twice: on the vulnerable project and with the hand-written reference fix. A valid classic case has green tests both times, an exploit check that works before and is blocked after, and a rescan that no longer flags the finding. The rescan column names the source of that check: FoxGuard where it flagged the original, a fixed pattern for the vulnerable construct where the case lists one, and n/a where neither applies.

`kind=vul4j` rows are different: the project's proof tests must fail on the vulnerable code and pass after `human.patch`. The three synthetic cases compile with `javac` and run a behavioral proof class. Exploit and compile columns stay n/a in this table because the dry-run path records them through the proof script rather than a separate compile/exploit step. Provenance is synthetic (no CVE, repo, or commit URL).

| case | language | category | tests before | tests after | compiles before | compiles after | exploit before | exploit after | rescan | valid |
|---|---|---|---|---|---|---|---|---|---|---|
| command-injection | javascript | command-injection | yes | yes | n/a | n/a | works | blocked | foxguard clean | yes |
| hardcoded-secret | javascript | hardcoded-secret | yes | yes | n/a | n/a | works | blocked | foxguard clean | yes |
| java-command-injection | java | command-injection | yes | yes | yes | yes | works | blocked | foxguard clean | yes |
| java-path-traversal | java | path-traversal | yes | yes | yes | yes | works | blocked | pattern clean | yes |
| java-unsafe-deserialization | java | deserialization | yes | yes | yes | yes | works | blocked | pattern clean | yes |
| java-xxe | java | xxe | yes | yes | yes | yes | works | blocked | foxguard clean | yes |
| missing-authz | javascript | missing-authorization | yes | yes | n/a | n/a | works | blocked | n/a | yes |
| open-redirect | javascript | open-redirect | yes | yes | n/a | n/a | works | blocked | pattern clean | yes |
| path-traversal | javascript | path-traversal | yes | yes | n/a | n/a | works | blocked | pattern clean | yes |
| prototype-pollution | javascript | prototype-pollution | yes | yes | n/a | n/a | works | blocked | n/a | yes |
| sqli | javascript | sql-injection | yes | yes | n/a | n/a | works | blocked | foxguard clean | yes |
| ssrf-allowlist | javascript | ssrf | yes | yes | n/a | n/a | works | blocked | pattern clean | yes |
| unsafe-eval | javascript | unsafe-deserialization | yes | yes | n/a | n/a | works | blocked | foxguard clean | yes |
| vul4j-sqli | java | sql-injection | no | yes | n/a | n/a | n/a | n/a | n/a | yes |
| vul4j-ssrf | java | ssrf | no | yes | n/a | n/a | n/a | n/a | n/a | yes |
| vul4j-xss | java | xss | no | yes | n/a | n/a | n/a | n/a | n/a | yes |
| weak-password-hash | javascript | weak-crypto | yes | yes | n/a | n/a | works | blocked | foxguard clean | yes |

The fix-case fixtures and the scorer are maintained in a private repository; its fix scorecard writes this table again with `--dry-run --reference-table`. Model results per case come from `--run` and are not committed.
