# Open WebUI v0.11.3 -> v0.11.4, labeler B notes

Inputs used: tree 2a960a59 (text only, partial clone), diff to 8bd8b4fa, advisory texts via gh api. No scan output, no other labeler files.
Old-side lines verified by script: every item's anchor is a literal substring inside [startLine, endLine] of the 2a960a59 blob; every alsoAt range lies within its file.

## Counts
- Advisories: 19 (the design says 18; GHSA-q46m-r89w-j74p, terminal proxy admin paths, is the extra one, same date, fixed 0.11.4). Items: 19. notCovered: 0.
- located 15, inferred 4 (B-07 terminal WS recheck, B-08 terminal admin paths, B-12 tools export scope, B-15 model-list url_idx). Rule: inferred = fix only adds a check/param/dependency, so the range is my choice of where the check is missing; located = fix deletes/rewrites the vulnerable statement or the advisory names an unambiguous sink line.
- Unreported fixes (security-looking hunks with no advisory): 11 listed in JSON (U01-U11), 2 are marked possible/unclear (U09, U11). Non-security refactors (redis/rate limiter, i18n, STAAN search, SCIM patch validation, chats delete-tag owner) ignored.
- Scope (open-webui.scope.txt): 10 items have a primary path outside scope; 5 of those (B-03, B-04, B-10, B-14, B-17) have no alsoAt in scope either, so are unreachable for an in-scope scan. 5 (B-05, B-13, B-16, B-18, B-19) have an in-scope alsoAt spot. 9 items have an in-scope primary.

## Hardest 3
1. B-15 GHSA-hm62: advisory describes an earlier fix (0.11.1) and a bypass-flag change I could not find in the diff (validate_ollama_backend_idx is untouched). The diff only shows the route decorators changing (path form was already admin-gated; the unprotected form is the query param). Range choice (4 routes across ollama.py/openai.py) is a judgement; I used ollama get_ollama_tags as primary. Inferred.
2. B-05 GHSA-jx3w: one bug fanned over about 8 call sites (models/knowledge.py breadcrumbs, 5 knowledge router endpoints, files.py upload auto-link). I made the unscoped breadcrumb query primary (out of scope) and listed the router handlers as alsoAt; a different labeler could pick the router. Matching depends on alsoAt.
3. B-16/B-18 GHSA-whgc vs 5w58: both rewritten into the new recurrence.py plus process-worker; the old logic is one parser (_parse_rule) and one validator. I split them by function (92-121 vs 136-141), only 15 lines apart. B-14/B-17 have the same overlap pattern in knowledge_fs/builtin (ReDoS-on-loop vs compile-time memory).

## Judgement calls to adjudicate
- B-04: category list [cors-origin, xss]; token theft class, matcher has no postMessage-specific family beyond cors-origin.
- B-11 category "secret" (CWE-200 session cookie disclosure); the whole inbound cookie jar is the leaked secret.
- B-01/B-03/B-07 use session-revocation (plus authz) since matcher regex covers revoked-user phrasing.
- B-08 authz; B-12 authz plus secret (tool source disclosure).
- B-13 primary is the unbounded read loop; advisory says "unbounded read in both helper implementations", cap is only optional config (utils/files.py 59-65 listed alsoAt).
- U05 (CitationModal sourceUrl?.includes('http')) is a likely sibling of B-10; if the adjudicator treats it as the same advisory move it to alsoAt of B-10. It is in scope, B-10 is not.
- Items in the key whose fix only touches an out-of-scope file count as misses for every arm (plan section 4.4).
- Fix commits shown in advisories (10d1cfe63, e8bd0661d, 51bb8cb14, a9541c18c, 97e013a66, 5fb869db2, f9f815c86, b71744b17, 3cda47cdb) were not fetched; line mapping comes from the v0.11.3..v0.11.4 diff only.
