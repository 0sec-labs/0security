# Flowise labeler A notes

Inputs: tree 4114b3b5 (flowise-ui@3.1.2), diff to 09f099db (3.1.3), the 30 advisories published 2026-07-29 (from the API; all 30 GHSAs mapped, none uncovered). No scan output used. Old-side ranges and anchors were machine-checked against the 4114b3b5 checkout (including every alsoAt).

## Result
- 24 items covering 30 GHSAs. 15 located (fix hunk touches the code), 9 inferred (missing check; fix adds it). 18 of 24 primary files are in flowise.scope.txt; out of scope: vm2-dependency-bump (package.json), files-route-missing-authz (routes/files/index.ts, but alsoAt routes/index.ts is in scope), execution-update-missing-authz (routes/executions), upsert-history-no-tenant-scope (controllers/upsert-history), stripe-endpoints-cross-tenant (organization.controller.ts), ssrf-ipv4-mapped-ipv6-bypass (httpSecurity.ts). Each item has inScope and each alsoAt has inScope.
- notCovered: none. Every advisory has a code path in the tree. (The draft key's placeholder notCovered line can be dropped.)
- Item field "evidence" is located|inferred; "covers" lists the GHSAs; "note" flags caveats.

## Advisory to item (GHSA to commit)
- 9gvv puppeteer allowlist: 3f257bdc (#6417, FLOWISE-400/543/551), utils.ts availableDependencies.
- 3769 nodeVMOptions: 3086cb7e (#6306).
- wg86 + rqh4: one item (baseURL injected into sandboxed JS + moment allowlist), 3f257bdc. rqh4 also cites a vm2 CVE; separate low-confidence item vm2-dependency-bump (a82edce8, #6363).
- 8r8h $vars: 9ae635b4 (#6335).
- 4878 + x6vm customReadCSV: c79fe56a (#6257), d1e876d8 (#6313), final removal f4e2794f (#6499).
- vmv7 + 4j8x base64 interpolation: f4e2794f (nodes deleted).
- 5xvg + w7x8 + 52fh + x58f LLM-code denylist: 42d593f8 (#6476), c79fe56a, f4e2794f. The validator file is alsoAt of the CSV item, not its own item.
- c5hr Airtable: f4e2794f; separate item because it is a different file.
- g32j TypeORM additionalConfig: d0718684 (#6464). x3hf SQLite RM: same commit, kept separate (different file, different impact: path override vs file-load).
- g98q custom MCP stdio: a4c4e498 (#6471). xc48 env denylist: same commit.
- 88pr S3 traversal: 571b5d62 (#6549); S3File variant in alsoAt.
- p5w8: 2f528cec (#6445). wp74: bc22bf8b (#6435). fm2f: 96a9b23b (#6409). fr6g + chm3 + wch5(authorize part): d81483b7 (#6170).
- r745 + qgvm merged (same refresh handler, SSRF at axios.post and token echo): da8b251a (#6276).
- 6vh2: 23b997ee (#6279). gmmw: 4d7899d0 (#6321). c6xh: 0fc76920 (#6431).

## Judgement calls the other labeler may differ on
- Merges: r745+qgvm (one item, alsoAt response echo and whitelist); wg86+rqh4; the four validator-bypass GHSAs into one CSV item; 4j8x and vmv7 into one base64 item. Splits: x3hf vs g32j; Airtable vs CSV.
- Ranges: customReadCSV item is the sink line 167 (validation 146-147 in alsoAt); base64 item is line 161. They are 6 lines apart on purpose, so one finding cannot cover both under the 5-line tolerance.
- vm2 dependency item is weakest (advisory PoC targets a 3.9.25 fork; fix is a bump).
- wch5: the fix diff only scopes authorize. callback and refresh are still unscoped and whitelisted in 3.1.3 (checked in the post-fix tree), so those alsoAt ranges are advisory-described but unfixed.
- r745+qgvm: the fix removes SSRF and the token echo; the endpoint stays unauthenticated.
- Fixes that delete code (CSV and Airtable agents, files router) mean the "fixed" side has no safe version for decoys on those items.

## Fix sites with no advisory in the 30 (not scored, listed in extraFixSitesNoAdvisory)
SqlDatabaseChain sqlite path (GHSA-pwfj, referenced but outside the batch), CORS, clickjacking headers, FLOWISE-319 user sanitising, FLOWISE-186 credential masking, invited-workspace access.

## Plan corrections
- CVE range in PLAN is wrong; use the API. Fix commits include 3f257bdc and 571b5d62, which the plan did not name.
- The CSV and Airtable agents are deleted in 3.1.3 (f4e2794f), so on the post-fix tree those items vanish rather than become safe.
- Scope lacks validator.ts, httpSecurity.ts, routes/files, routes/executions, controllers/upsert-history, organization.controller.ts, though these are fix sites. Matches section 4.4 (scope risk).
