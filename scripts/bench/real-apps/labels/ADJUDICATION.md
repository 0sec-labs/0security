# Adjudication sheet for the #822 benchmark labels

**Status 2026-12-04: every recommendation of this sheet was applied by the assistant on the maintainer's delegation (not by a second human); the result is in the frozen keys and `../FROZEN.md`. The checkboxes below were not ticked by a person. The scope numbers in this sheet are those of rule v1.**

**This sheet is a decision aid, not a decision.** It lays the two independent draft label sets side by side and shows where
they differ, with a recommendation for each. Every recommendation is a suggestion for the human adjudicator; nothing here
changes a label, a range or a scope list. The files `open-webui.answer.json`, `flowise.answer.json`, the four label files
and both `*.scope.txt` lists are untouched, and the answer keys still have empty `items`. No model call and no scan was made to
produce it.

Sources: `labels/{open-webui,flowise}-{A,B}.json`, the labelers' notes in `labels/*.notes.md` (open-webui A has none),
`compare-labels.mjs`, `open-webui.scope.txt` (60 files), `flowise.scope.txt` (80 files),
`docs/design/benchmark-pre-fix-commits.md` (sections 4, 5, 6, 12). Advisory facts were re-read with `gh api`.

## How to read this sheet

- **Disagreement** means a group of items (one A item, one B item, or a few, linked because they share a GHSA id or have
  main ranges within the matcher's 5-line tolerance) that differ in at least one of: primary site, split versus merge,
  category family, evidence basis (located or inferred), existing on one side only, or whether any of their locations lies in
  the scope list. Pairs that differ only in how wide the range is are not counted (they are in the "agreed" appendix).
- Item ids are the labelers' own. Open WebUI A uses `OW-nn`, B uses `owui-B-nn` (the task text says "B-14", that is `owui-B-14`).
- "In scope" is recomputed here from the scope list for every range (primary and every alsoAt), and agrees with each
  labeler's own `inScope` flags. The matcher credits a finding that lands within 5 lines of the item's range or of any alsoAt
  range (`match.mjs`), so an item is reachable by an in-scope scan when at least one of its locations is in scope.
- Old-side line ranges are the labelers' claims. They were machine-checked by the labelers against the pre-fix blobs and
  were not re-verified here, except `builtin.py` in D2, which was re-read at `2a960a59`.
- Checkbox lines are for the adjudicator. Tick "accept" to take the recommendation, or tick A, B or write another choice.

### Two rules used throughout (proposed, to be confirmed in section "Freeze checklist")

- **Granularity rule G (applied to both labelers).** One item per distinct defect. An advisory whose defect appears at several
  statements gets one item (primary at the most direct sink, the other sites in `alsoAt`). Two defects become one item only
  when their main ranges are within 5 lines of each other (the matcher tolerance, so one finding could not tell them apart
  anyway); otherwise they stay separate items, even when one advisory or one fix commit covers both. A different file
  with a different root-cause statement is always a separate item, never only an `alsoAt`. Why this rule: the matcher is
  one-to-one, so merging defects that sit more than 5 lines apart makes a perfect scan miss credit, and splitting defects that sit
  within 5 lines makes two items compete for one finding.
- **Evidence rule E.** `located` only when the fix deletes or rewrites the vulnerable statement, or the advisory names the
  sink line. `inferred` when the fix only adds a check, parameter or dependency. This is the definition labeler B wrote
  down for Open WebUI; B did not apply it the same way for Flowise (see F11), and A applied it more strictly.

## Summary

| repo | items A / B | agree (main range) | agree incl. alsoAt | disagreement groups | GHSA covered A / B |
|---|---|---|---|---|---|
| Open WebUI | 18 / 19 | 17 | 18 | **7** (D1-D7) | 18 / 19 |
| Flowise | 24 / 27 | 21 | 23 | **13** (F1-F13) | 30 / 30 |

(agreement counts from `compare-labels.mjs`; the group count is this sheet's, because `compare-labels.mjs` does not see
split or merge, GHSA, family or basis differences.)

---

## Open WebUI v0.11.3 (pre-fix of v0.11.4)

Labeler A: 18 items (18 GHSA ids). Labeler B: 19 items (19 GHSA ids). Both cover all advisories they know; B knows one more.

### Disagreements

| id | A item | B item | what differs | recommendation |
|---|---|---|---|---|
| D1 | none | `owui-B-08` | one-sided: GHSA-q46m-r89w-j74p | include |
| D2 | `OW-13` | `owui-B-14` | primary site (chat vs knowledge grep call) | one item, primary 2730, other call site alsoAt |
| D3 | `OW-04` | `owui-B-04` | category (B adds xss) | cors-origin only |
| D4 | `OW-07` | `owui-B-07` | category (B adds authz); B range 406-413 vs A anchor line | session-revocation only |
| D5 | `OW-08` | `owui-B-09` | evidence basis (inferred vs located) | located |
| D6 | `OW-06` | `owui-B-06`, `owui-B-U06` | A has WebSearchResults.svelte as alsoAt, B lists it as an unreported fix | decide against the advisory text |
| D7 | `OW-15` | `owui-B-16` | alsoAt: B has three in-scope router ranges, A none; changes scope reachability | decide on technical merit |

#### D1. 19th advisory GHSA-q46m-r89w-j74p (B only)

| | Labeler A | Labeler B |
|---|---|---|
| item | none | `owui-B-08` |
| primary (old side) | none | `backend/open_webui/routers/terminals.py:127-134` |
| also at | none | 1 range(s), 1 in scope |
| category | none | authz |
| located / inferred | none | inferred |
| in scope (primary / any location) | none | yes / yes |
| GHSA covered | none | q46m |

**What differs.** B only. A has no item for it and A's notes were not kept, so it is not known whether A missed it or dropped it. B's notes
count 19 advisories and call this one the extra over the design's first listing. Verified with `gh api
repos/open-webui/open-webui/security-advisories/GHSA-q46m-r89w-j74p`: state `published`, published 2026-09-28T16:36:41Z,
severity high, package pip `open-webui`, vulnerable range `>= 0.8.6, < 0.11.4`, patched 0.11.4, title "Terminal users can manage
Terminals policies and other users' terminals via the terminal proxy". The advisory names `backend/open_webui/routers/terminals.py`,
the `/api/v1/terminals/{server_id}/{path}` proxy, and the fix commit `51bb8cb14`, matching B's `fix 51bb8cb14`. It was published one day after
the other 18 (2026-09-27), which is probably how the first listing missed it. `docs/design/benchmark-pre-fix-commits.md`
12.1 already states 19. B marks it `inferred` (the fix adds a path denylist), primary `terminals.py:127-134` is in scope.

**Recommendation.** Include it as an item (inferred, in scope), and correct the key's `docSource` text, which still says 18 advisories. *Reason:* it is a real published advisory fixed in the same release, the design already counts 19, and it is reachable by an in-scope scan. Leaving it out would silently shrink the denominator.

- [ ] D1: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### D2. OW-13 vs owui-B-14: primary site of GHSA-gfjp-5hc9-852r

| | Labeler A | Labeler B |
|---|---|---|
| item | `OW-13` | `owui-B-14` |
| primary (old side) | `backend/open_webui/tools/builtin.py:2730-2730` | `backend/open_webui/tools/builtin.py:2492-2492` |
| also at | 2 range(s), 0 in scope | 3 range(s), 0 in scope |
| category | redos, resource-exhaustion | redos, resource-exhaustion |
| located / inferred | located | located |
| in scope (primary / any location) | no / no | no / no |
| GHSA covered | gfjp | gfjp |

**What differs.** Same advisory, same defect (the synchronous `_grep_file_models` search called directly from async tools), two call
sites in `builtin.py`. A takes `grep_knowledge_files` (line 2730) as primary and `grep_chat_files` (2492) as alsoAt; B does the
reverse. Each puts the other site and `knowledge_fs.py` in alsoAt, so the two items cover the same locations. Re-read at 2a960a59:
2492 is the return in `grep_chat_files` (def at 2443), 2730 is the return in `grep_knowledge_files` (def at 2617), and the helper is at 2353.
The advisory states that `grep_knowledge_files` is the tool offered by default and that `grep_chat_files` is only offered when File
Context is off. The advisory also names `knowledge_fs.py` `build_matcher`, which is the site of GHSA-gww9-mhgj-pfqh (`OW-16` / `owui-B-17`),
so one finding on `build_matcher` can only credit one of them (one-to-one). Neither `builtin.py` nor `knowledge_fs.py` is in the scope list, so
this choice has no scoring effect unless the scope grows (see "Scope risk").

**Recommendation.** One item (rule G), primary `builtin.py:2730` (knowledge), alsoAt 2492 (chat) as A has it. Keep the `knowledge_fs.py` range out of this item's alsoAt so it cannot compete with the gww9 item. *Reason:* the advisory's default-exposed path is the knowledge tool; the two call sites are one defect and are 238 lines apart, so they cannot be told apart by range anyway.

- [ ] D2: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### D3. OW-04 vs owui-B-04: category of GHSA-vpq8-f445-hcq7

| | Labeler A | Labeler B |
|---|---|---|
| item | `OW-04` | `owui-B-04` |
| primary (old side) | `src/lib/components/chat/Settings/SyncStatsModal.svelte:21-36` | `src/lib/components/chat/Settings/SyncStatsModal.svelte:21-53` |
| also at | 3 range(s), 0 in scope | 3 range(s), 0 in scope |
| category | cors-origin | cors-origin, xss |
| located / inferred | located | located |
| in scope (primary / any location) | no / no | no / no |
| GHSA covered | vpq8 | vpq8 |

**What differs.** Both agree on file and primary start (21). A: `cors-origin`, range 21-36. B: `cors-origin` and `xss`, range 21-53. The advisory title is
"Any website can steal a signed-in user's session token via the community stats message handler" (a missing `event.origin` check
plus `'*'` reply, with an unencoded id feeding a fetch). It is not an HTML-injection bug. Both files are outside the scope list.

**Recommendation.** `cors-origin` only, range 21-36 (the handler head and the check). *Reason:* extra categories widen what a scanner can be credited for; the advisory is an origin-validation defect, and an xss label would credit unrelated xss findings in the same file.

- [ ] D3: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### D4. OW-07 vs owui-B-07: category and anchor of GHSA-6g45-8g27-fh8q

| | Labeler A | Labeler B |
|---|---|---|
| item | `OW-07` | `owui-B-07` |
| primary (old side) | `backend/open_webui/routers/terminals.py:409-413` | `backend/open_webui/routers/terminals.py:406-413` |
| also at | 2 range(s), 2 in scope | 1 range(s), 1 in scope |
| category | session-revocation | session-revocation, authz |
| located / inferred | inferred | inferred |
| in scope (primary / any location) | yes / yes | yes / yes |
| GHSA covered | 6g45 | 6g45 |

**What differs.** Same defect (terminal WebSocket authorizes once and relays forever). A anchors at `asyncio.create_task(_client_to_upstream())` and
labels `session-revocation`; B anchors at the `asyncio.wait` line, range 406-413 (A 409-413), and labels `session-revocation, authz`. Both inferred and in scope.
The advisory title is "Deactivated users keep terminal command execution via an already open terminal WebSocket".

**Recommendation.** `session-revocation` only, range 406-413 (the wider one, it contains both anchors). *Reason:* the advisory is a revocation defect; adding authz would credit generic missing-authz findings on the neighbouring routes of the same file.

- [ ] D4: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### D5. OW-08 vs owui-B-09: located or inferred (GHSA-f9xp-mfmq-x6cg)

| | Labeler A | Labeler B |
|---|---|---|
| item | `OW-08` | `owui-B-09` |
| primary (old side) | `src/lib/components/common/DocxPreview.svelte:114-124` | `src/lib/components/common/DocxPreview.svelte:114-124` |
| also at | none | none |
| category | xss | xss |
| located / inferred | inferred | located |
| in scope (primary / any location) | yes / yes | yes / yes |
| GHSA covered | f9xp | f9xp |

**What differs.** Same range (`DocxPreview.svelte:114-124`) and anchor. A calls it inferred, B located. Under rule E it is located when the fix rewrites the
`renderAsync` options (B's description names `renderAltChunks` and preserved link targets as the defect) and inferred if the fix only adds sanitising elsewhere.

**Recommendation.** `located`, after checking in the fix hunk (PR #29699) that it edits the `renderAsync` call. *Reason:* B's description ties the defect to the `renderAsync` options; the label only matters for the located/inferred recall split.

- [ ] D5: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### D6. OW-06: WebSearchResults.svelte as alsoAt (A) or unreported fix (B)

| | Labeler A | Labeler B |
|---|---|---|
| item | `OW-06` | `owui-B-06` |
| primary (old side) | `src/lib/components/chat/Messages/Markdown/MarkdownInlineTokens.svelte:81-81` | `src/lib/components/chat/Messages/Markdown/MarkdownInlineTokens.svelte:79-97` |
| also at | 3 range(s), 1 in scope | none |
| category | xss | xss |
| located / inferred | located | located |
| in scope (primary / any location) | yes / yes | yes / yes |
| GHSA covered | wf9m | wf9m |

**What differs.** Primary agrees. A puts `WebSearchResults.svelte:62` and `:102` (out of scope) in the GHSA-wf9m-46cp-c6h6 item's alsoAt together with
`MarkdownInlineTokens.svelte:91`. B has the same link-handling fix as unreported fix `owui-B-U06` (`href={item.link}` unvalidated; fix adds `safeLinkUrl`)
and no alsoAt. The advisory text names `MarkdownInlineTokens.svelte` and "the `marked.parse` rendering in the response message view", not WebSearchResults.

**Recommendation.** Not alsoAt. Keep `WebSearchResults.svelte` as an unreported fix (B), and keep `MarkdownInlineTokens.svelte:91` as alsoAt. *Reason:* alsoAt should hold sites the advisory describes; an undescribed sibling that a scanner finds is exactly what the "unreported" list is for, and it stays out of the denominator.

- [ ] D6: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### D7. OW-15 vs owui-B-16: alsoAt decides reachability (GHSA-whgc-vpjx-m3qh)

| | Labeler A | Labeler B |
|---|---|---|
| item | `OW-15` | `owui-B-16` |
| primary (old side) | `backend/open_webui/utils/automations.py:92-99` | `backend/open_webui/utils/automations.py:92-121` |
| also at | 2 range(s), 0 in scope | 3 range(s), 3 in scope |
| category | resource-exhaustion | resource-exhaustion |
| located / inferred | located | located |
| in scope (primary / any location) | no / no | no / yes |
| GHSA covered | whgc | whgc |

**What differs.** Same primary (`utils/automations.py:92`, out of scope). B adds three alsoAt ranges in `routers/automations.py` (218-219, 228-229, 278-279), which are in scope; A's alsoAt are
all in `utils/automations.py` (110-112, 188-194), out of scope. So the same defect is unreachable in A and reachable in B, purely from labeling choice. B's primary range is 92-121, A's 92-99.

**Recommendation.** Decide the router ranges on technical merit (does the fix hunk touch them, or does the advisory describe them as the entry point?). If yes keep them as alsoAt; if no drop them. Narrow the primary to 92-99. *Reason:* the in-scope ceiling must not depend on which labeler happened to list a caller; whichever way it goes, record the reason in the key.

- [ ] D7: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______

### Agreed items (no decision needed)

Same file, same GHSA set, same category family, same basis and same scope status. B's ranges are often wider (for example `owui-B-16` 92-121 vs `OW-15` 92-99,
`owui-B-06` 79-97 vs 81). When the key is written, use the smaller statement range (design section 5, step 1b), so a wide range cannot absorb unrelated findings.

| A item | B item | primary A | primary B | category (A / B) | basis (A / B) | in scope any (A / B) |
|---|---|---|---|---|---|---|
| `OW-01` | `owui-B-01` | `utils/oauth.py:1532-1540` | `1531-1561` | session-revocation+authz / session-revocation+authz | located | yes |
| `OW-02` | `owui-B-02` | `routers/chats.py:1738-1738` | `1735-1741` | authz / authz | located | yes |
| `OW-03` | `owui-B-03` | `access_control/files.py:66-86` | `66-86` | authz+session-revocation / authz+session-revocation | located | no |
| `OW-05` | `owui-B-05` | `models/knowledge.py:923-926` | `923-926` | authz / authz | located | yes |
| `OW-06` | `owui-B-06` | `Markdown/MarkdownInlineTokens.svelte:81-81` | `79-97` | xss / xss | located | yes |
| `OW-09` | `owui-B-10` | `Messages/Citations.svelte:44-49` | `44-50` | xss / xss | located | no |
| `OW-10` | `owui-B-11` | `routers/openai.py:192-195` | `191-196` | secret / secret | located | yes |
| `OW-11` | `owui-B-12` | `routers/tools.py:338-342` | `338-342` | authz+secret / authz+secret | inferred | yes |
| `OW-12` | `owui-B-13` | `utils/files.py:76-86` | `75-89` | resource-exhaustion / resource-exhaustion | located | yes |
| `OW-13` | `owui-B-14` | `tools/builtin.py:2730-2730` | `2492-2492` | redos+resource-exhaustion / redos+resource-exhaustion | located | no |
| `OW-14` | `owui-B-15` | `routers/ollama.py:480-486` | `480-496` | authz / authz | inferred | yes |
| `OW-16` | `owui-B-17` | `tools/knowledge_fs.py:112-121` | `112-121` | resource-exhaustion+redos / resource-exhaustion+redos | located | no |
| `OW-17` | `owui-B-18` | `utils/automations.py:136-141` | `136-141` | resource-exhaustion / resource-exhaustion | located | yes |
| `OW-18` | `owui-B-19` | `common/ToolCallDisplay.svelte:176-184` | `175-193` | xss / xss | located | yes |

### Unreported fixes (Open WebUI)

Security-looking hunks in the v0.11.3..v0.11.4 diff with no advisory. A listed none. B listed 11 (`owui-B-U01`..`U11`; U09 and U11 are marked possible or unclear).
Recommendation: **report them separately, do not score them, and do not put them in the key.** They are real or probably real, so a scan
finding there should not count as a false positive either; list them as "unmatched but real" candidates for the blinded review of
unmatched findings (design section 6). Two are siblings of scored items: `U05` (`CitationModal.svelte`, probable sibling of GHSA-qpqv) and `U06` (see D6).
Reason: no advisory describes them, so the key cannot defend a range for them, and scoring them would let a late label move with the scan.
- [ ] U-OW: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______

---

## Flowise flowise-ui@3.1.2 (pre-fix of 3.1.3)

Labeler A: 24 items covering 30 GHSA ids. Labeler B: 27 items covering 30 GHSA ids. Neither has an uncovered advisory.

### Disagreements

| id | A item(s) | B item(s) | what differs | recommendation |
|---|---|---|---|---|
| F1 | `vm2-dependency-bump` | none | one-sided, dependency-only | drop from the key, put in notCovered |
| F2 | `nodevm-url-injection-moment` (merged) | `flowise-nodevm-moment-default-dep`, `flowise-tool-baseurl-js-injection` | split vs merge (sandbox escape) | split (rule G) |
| F3 | `nodevm-puppeteer-allowlist` 115-116 | `flowise-nodevm-builtin-deps-puppeteer` 54-123 | range extent, overlaps the moment item | narrow to 115-116 |
| F4 | `custom-function-vars-disclosure` | `flowise-custom-function-vars-authz` | primary site swap, category, basis | primary utils.ts:990 |
| F5 | `csvagent-customreadcsv-injection` 167, `csvagent-base64-injection` 161 | `flowise-csv-customreadcsv` 146-167, `flowise-csv-base64-interp` 156-171 | both split; B ranges overlap each other | split, A's narrow ranges |
| F6 | validator only in alsoAt | `flowise-python-validator-denylist` | one-sided item (different file) | separate item |
| F7 | `csvagent-llm-code-exec`, `airtableagent-llm-code-exec` | `flowise-csv-llm-code-exec`, `flowise-airtable-llm-code-exec` | same split, different GHSA mapping | keep split, fix mapping |
| F8 | `oauth2-refresh-unauth-ssrf-token-leak` (merged) | `flowise-oauth2-refresh-ssrf`, `flowise-oauth2-refresh-token-leak` | split vs merge (OAuth2) | split (rule G) |
| F9 | none | `flowise-oauth2-whitelist-unauth` | one-sided; fix does not remove it | not a scored item |
| F10 | `stripe-endpoints-cross-tenant` | `flowise-stripe-subscription-idor` | primary site, alsoAt decides reachability | decide on technical merit |
| F11 | inferred | located | evidence basis on 3 pairs | rule E |
| F12 | typeorm, sqlite items | same | category lists, B alsoAt overlap | trim |
| F13 | MCP items | MCP items | GHSA mapping and range only | none needed |

#### F1. vm2-dependency-bump (A only)

| | Labeler A | Labeler B |
|---|---|---|
| item | `vm2-dependency-bump` | none |
| primary (old side) | `packages/components/package.json:184-184` | none |
| also at | none | none |
| category | known-vulnerable-package | none |
| located / inferred | inferred | none |
| in scope (primary / any location) | no / no | none |
| GHSA covered | rqh4 | none |

**What differs.** A only. `packages/components/package.json:184`, category `known-vulnerable-package`, inferred, GHSA-rqh4-rxw3-93rp, out of scope. A's own notes call it the weakest item: per A's notes the advisory's
proof of concept targets a 3.9.25 fork and the fix is a version bump. A scanner (or an SCA tool) would flag a package version, not a code path, so it belongs to another family
(`vuln-dependency`) than every other Flowise item. B has no such item and covers GHSA-rqh4 with the moment allowlist entry at `utils.ts:124` (F2), which is the line the advisory itself links.

**Recommendation.** Drop it from the key and record it in `notCovered` ("dependency bump, no code path"). *Reason:* design section 5 step 5 sends dependency bumps to `notCovered`; GHSA-rqh4 stays covered by the `utils.ts:124` item, so no advisory is lost.

- [ ] F1: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F2. Sandbox escape: moment allowlist vs baseURL injection, merged (A) or split (B)

| | Labeler A | Labeler B |
|---|---|---|
| item | `nodevm-url-injection-moment` | `flowise-nodevm-moment-default-dep`<br>`flowise-tool-baseurl-js-injection` |
| primary (old side) | `packages/components/nodes/tools/AgentAsTool/AgentAsTool.ts:348-348` | `packages/components/src/utils.ts:124-124`<br>`packages/components/nodes/tools/AgentAsTool/AgentAsTool.ts:348-348` |
| also at | 5 range(s), 4 in scope | none<br>3 range(s), 2 in scope |
| category | command-injection | code-injection, command-injection<br>code-injection, command-injection |
| located / inferred | located | located<br>located |
| in scope (primary / any location) | yes / yes | yes / yes<br>yes / yes |
| GHSA covered | rqh4, wg86 | rqh4, wg86<br>wg86 |

**What differs.** A merges GHSA-wg86 and GHSA-rqh4 into one item with primary `AgentAsTool.ts:348` and `utils.ts:124` (moment) as alsoAt. B keeps the defects apart: `utils.ts:124` (moment in the default NodeVM dependency list; covers rqh4 and, partly, wg86)
and `AgentAsTool.ts:348` (baseURL interpolated into sandboxed JS, covers wg86; alsoAt ChatflowTool 356, ExecuteFlow 249, validator.ts). The two defects are in different files, so under rule G they are two items. Both advisories link `utils.ts#L124`.
Under A's merge, a finding on `utils.ts:124` can only credit the item through alsoAt and competes with a finding at 348.
Also relevant: the item categories are `command-injection` for both labelers. The matcher has a `sandbox-escape` family (`match.mjs`, added for this benchmark) that matches titles such as "vm2 sandbox escape", but no item lists it, so a finding titled that way would only be credited through its other family.

**Recommendation.** Split as B has it: one item at `utils.ts:124` (GHSA-rqh4 and wg86), one at `AgentAsTool.ts:348` (GHSA-wg86). Decide separately whether to add `sandbox-escape` as an accepted family on the NodeVM items (`utils.ts:124`, puppeteer, options override, baseURL); suggested yes for the moment item and puppeteer, because those advisories are titled sandbox escape. *Reason:* rule G (different files, different statements, more than 5 lines apart); the same rule applied to A's items would also have split them.

- [ ] F2: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F3. Puppeteer allowlist range (GHSA-9gvv-qjj3-2p6g)

| | Labeler A | Labeler B |
|---|---|---|
| item | `nodevm-puppeteer-allowlist` | `flowise-nodevm-builtin-deps-puppeteer` |
| primary (old side) | `packages/components/src/utils.ts:115-116` | `packages/components/src/utils.ts:54-123` |
| also at | 1 range(s), 1 in scope | 2 range(s), 2 in scope |
| category | command-injection | code-injection, command-injection |
| located / inferred | located | located |
| in scope (primary / any location) | yes / yes | yes / yes |
| GHSA covered | 9gvv | 9gvv |

**What differs.** Same defect (host-capable modules in `availableDependencies`). A: `utils.ts:115-116` (the puppeteer entries) with alsoAt 1741-1742. B: `utils.ts:54-123` (the whole list) with alsoAt 115-116 and 1741.
B's range ends at 123 and the moment item starts at 124, so with the 5-line tolerance one finding at 124 can match both items (but one-to-one lets it credit only one). B's range is also much larger than "the smallest range holding the sink" (design 5.1b).

**Recommendation.** Use A's 115-116 as the primary range and keep 54-123 out of the key. *Reason:* the defect is the presence of those entries; a 70-line list range makes this item and the moment item compete.

- [ ] F3: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F4. Custom function $vars (GHSA-8r8h-6vcc-xhrv): which site is primary

| | Labeler A | Labeler B |
|---|---|---|
| item | `custom-function-vars-disclosure` | `flowise-custom-function-vars-authz` |
| primary (old side) | `packages/server/src/controllers/nodes/index.ts:97-97` | `packages/components/src/utils.ts:990-990` |
| also at | 1 range(s), 1 in scope | 1 range(s), 1 in scope |
| category | authz | broken-access-control, information-disclosure |
| located / inferred | inferred | located |
| in scope (primary / any location) | yes / yes | yes / yes |
| GHSA covered | 8r8h | 8r8h |

**What differs.** Same two sites, swapped. A: primary `controllers/nodes/index.ts:97`, alsoAt `utils.ts:990-993`, inferred, category authz. B: primary `utils.ts:990`, alsoAt controller 97, located, categories broken-access-control and information-disclosure.
Both locations are in scope in both versions. The advisory names `utils.ts:932`, `:976`, `:1782` and `index.ts:11`, so neither labeler's primary is a line the advisory names.

**Recommendation.** Primary `utils.ts:990-993`, controller line 97 as alsoAt, family authz plus secret, basis located if the fix rewrites those lines (check the hunk, rule E). *Reason:* the fix lands in `getVars`; the matcher credits either site anyway, so the choice only affects how the key reads.

- [ ] F4: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F5. CSV agent: base64 interpolation vs customReadCSV (both split, different ranges)

| | Labeler A | Labeler B |
|---|---|---|
| item | `csvagent-base64-injection`<br>`csvagent-customreadcsv-injection` | `flowise-csv-base64-interp`<br>`flowise-csv-customreadcsv` |
| primary (old side) | `packages/components/nodes/agents/CSVAgent/CSVAgent.ts:161-161`<br>`packages/components/nodes/agents/CSVAgent/CSVAgent.ts:167-167` | `packages/components/nodes/agents/CSVAgent/CSVAgent.ts:156-171`<br>`packages/components/nodes/agents/CSVAgent/CSVAgent.ts:146-167` |
| also at | 2 range(s), 2 in scope<br>1 range(s), 1 in scope | 1 range(s), 1 in scope<br>1 range(s), 1 in scope |
| category | command-injection<br>command-injection | code-injection, command-injection<br>code-injection, command-injection |
| located / inferred | located<br>located | located<br>located |
| in scope (primary / any location) | yes / yes<br>yes / yes | yes / yes<br>yes / yes |
| GHSA covered | 4j8x, vmv7<br>4878, x6vm | 4j8x, vmv7<br>4878, x6vm |

**What differs.** Both labelers split the same two defects (GHSA-vmv7 and 4j8x versus GHSA-4878 and x6vm) and agree on the two GHSA groupings. They differ in range: A uses single lines (161 and 167, with validation 146-147 as alsoAt of customReadCSV), chosen
on purpose to be 6 lines apart so one finding cannot cover both. B uses 156-171 (base64) and 146-167 (customReadCSV), and each range contains the other defect's line (161 is inside 146-167, 167 is inside 156-171). With B's ranges any finding on 161-167 matches both items, and one finding
then credits only one while the other needs a second finding.

**Recommendation.** Split (rule G), with A's narrow ranges (161 and 167+146-147). Do not use B's wide ranges. *Reason:* both defects are real separate statements; 161 and 167 are exactly 6 apart, so the 5-line tolerance does not merge them, while B's ranges make them compete.

- [ ] F5: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F6. Python validator denylist: own item (B) or alsoAt of the CSV item (A)

| | Labeler A | Labeler B |
|---|---|---|
| item | `csvagent-llm-code-exec` | `flowise-python-validator-denylist` |
| primary (old side) | `packages/components/nodes/agents/CSVAgent/CSVAgent.ts:198-209` | `packages/components/src/pythonCodeValidator.ts:20-71` |
| also at | 2 range(s), 2 in scope | 2 range(s), 2 in scope |
| category | command-injection, prompt-injection | code-injection, command-injection |
| located / inferred | located | located |
| in scope (primary / any location) | yes / yes | yes / yes |
| GHSA covered | 52fh, 5xvg, w7x8, x58f | 52fh, w7x8, x58f, x6vm |

**What differs.** B has a separate item `pythonCodeValidator.ts:20-71` (denylist bypass, GHSA-x58f, 52fh, and also w7x8 and x6vm). A has no item for the file: it lists `pythonCodeValidator.ts:17-59` and `65-74` as alsoAt of the CSV LLM-code item and attaches x58f and 52fh to that item.
The advisories x58f and 52fh name the validator, not the CSV agent. The validator file is in scope; the CSV and Airtable callers are also in scope. The fix deletes the validator, the CSV agent and the Airtable agent wholesale, so on the post-fix tree these items vanish (no decoy for arm D).

**Recommendation.** Separate item (rule G: a different file with a different root-cause statement is never only alsoAt), range 20-71 kept (the defect is the denylist as a whole), GHSA-x58f and 52fh primary. *Reason:* the two advisories are about the validator itself; as alsoAt only, a finding in the validator could be credited just to a CSV item, and scoring by GHSA would show them as not found.

- [ ] F6: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F7. CSV and Airtable LLM-generated code: same split, different GHSA mapping and range

| | Labeler A | Labeler B |
|---|---|---|
| item | `csvagent-llm-code-exec`<br>`airtableagent-llm-code-exec` | `flowise-csv-llm-code-exec`<br>`flowise-airtable-llm-code-exec` |
| primary (old side) | `packages/components/nodes/agents/CSVAgent/CSVAgent.ts:198-209`<br>`packages/components/nodes/agents/AirtableAgent/AirtableAgent.ts:186-197` | `packages/components/nodes/agents/CSVAgent/CSVAgent.ts:195-209`<br>`packages/components/nodes/agents/AirtableAgent/AirtableAgent.ts:183-197` |
| also at | 2 range(s), 2 in scope<br>1 range(s), 1 in scope | 1 range(s), 1 in scope<br>1 range(s), 1 in scope |
| category | command-injection, prompt-injection<br>command-injection, prompt-injection | code-injection, command-injection<br>code-injection, command-injection |
| located / inferred | located<br>located | located<br>located |
| in scope (primary / any location) | yes / yes<br>yes / yes | yes / yes<br>yes / yes |
| GHSA covered | 52fh, 5xvg, w7x8, x58f<br>c5hr | 5xvg, w7x8<br>c5hr, w7x8 |

**What differs.** Both split CSV from Airtable (different files), which satisfies rule G, and both agree on the main range within 3 lines (A 198-209 and 186-197; B 195-209 and 183-197).
They differ in GHSA coverage. A: CSV item = 5xvg, w7x8, 52fh, x58f; Airtable = c5hr. B: CSV = 5xvg, w7x8; Airtable = c5hr, w7x8; x58f and 52fh on the validator item (F6). B's `w7x8` on both and the validator is the more accurate
because w7x8 names both executors. A also marks both items `prompt-injection` in addition to `command-injection`; B uses code-injection and command-injection (the same family in `match.mjs`).

**Recommendation.** Keep the split. Map GHSA ids as B does (w7x8 on CSV, Airtable and validator; x58f and 52fh on the validator only). Drop `prompt-injection` from the categories unless the advisory text says so. *Reason:* mapping follows what each advisory names; an extra `prompt-injection` family would credit generic LLM-agent findings.

- [ ] F7: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F8. OAuth2 refresh: SSRF and token echo, merged (A) or split (B)

| | Labeler A | Labeler B |
|---|---|---|
| item | `oauth2-refresh-unauth-ssrf-token-leak` | `flowise-oauth2-refresh-ssrf`<br>`flowise-oauth2-refresh-token-leak` |
| primary (old side) | `packages/server/src/routes/oauth2/index.ts:355-355` | `packages/server/src/routes/oauth2/index.ts:355-355`<br>`packages/server/src/routes/oauth2/index.ts:393-402` |
| also at | 3 range(s), 2 in scope | 1 range(s), 1 in scope<br>1 range(s), 1 in scope |
| category | ssrf, authz, secret | ssrf<br>information-disclosure |
| located / inferred | located | located<br>located |
| in scope (primary / any location) | yes / yes | yes / yes<br>yes / yes |
| GHSA covered | qgvm, r745 | r745<br>qgvm |

**What differs.** A merges GHSA-r745-8hwv-h473 (unauthenticated refresh with SSRF) and GHSA-qgvm-j2hm-6m38 (refresh returns access tokens) into one item at `routes/oauth2/index.ts:355`, with the response echo `393-402` as alsoAt. B keeps two items: `:355` (SSRF) and `:393-402` (token leak).
The two statements are 38 lines apart and the fix changes them separately (A's own notes: the fix removes the SSRF and the token echo while the endpoint stays unauthenticated). The advisory for qgvm itself names `index.ts:393-402`,.
A third GHSA, wch5 (cross-workspace credential metadata), is a separate item in both: A `:80-82`, B `:80-82`; the advisory names 80-82, 183-185, 314-316, and both labelers carry all three (both labelers agree on this one).

**Recommendation.** Split into SSRF (`:355`, r745) and token leak (`:393-402`, qgvm), plus the workspace-filter item (`:80-82`, wch5). Three items for the three advisories. *Reason:* rule G: different statements, more than 5 lines apart, different fixes; merged, one finding at 355 would hide the other advisory.

- [ ] F8: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F9. OAuth2 whitelist entry (B only): `utils/constants.ts:40-41`

| | Labeler A | Labeler B |
|---|---|---|
| item | none | `flowise-oauth2-whitelist-unauth` |
| primary (old side) | none | `packages/server/src/utils/constants.ts:40-41` |
| also at | none | none |
| category | none | broken-authentication |
| located / inferred | none | inferred |
| in scope (primary / any location) | none | no / no |
| GHSA covered | none | qgvm, r745, wch5 |

**What differs.** B only, inferred, broken-authentication, out of scope, covering qgvm, wch5 and r745. A has the line only as alsoAt of the refresh item (`constants.ts:41`, out of scope). The qgvm advisory does name `constants.ts:40` ("remove from WHITELIST_URLS").
But B's own notes say the fix does not remove it: 3.1.3 adds more whitelist entries and keeps `/oauth2-credential/refresh`, and A confirmed callback and refresh are still whitelisted post-fix. So there is no fixed side for this site, and B marks the authn framing soft.

**Recommendation.** Do not score it as its own item. Record it in `notCovered` or the notes as "advisory-named, unfixed in 3.1.3". *Reason:* the key is built from advisory plus fix diff; a site the fix does not change has no fix evidence, cannot be a decoy or a located item, and it adds one more out-of-scope miss for every arm. If you keep it, keep it as inferred and expect it to be a miss.

- [ ] F9: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F10. Stripe subscription endpoints (GHSA-gmmw-qg98-6j6p): primary and reachability

| | Labeler A | Labeler B |
|---|---|---|
| item | `stripe-endpoints-cross-tenant` | `flowise-stripe-subscription-idor` |
| primary (old side) | `packages/server/src/enterprise/controllers/organization.controller.ts:161-162` | `packages/server/src/enterprise/controllers/organization.controller.ts:141-141` |
| also at | 5 range(s), 0 in scope | 4 range(s), 2 in scope |
| category | authz | broken-access-control |
| located / inferred | inferred | inferred |
| in scope (primary / any location) | no / no | no / yes |
| GHSA covered | gmmw | gmmw |

**What differs.** Both in `organization.controller.ts`, inferred, authz. A primary 161-162 with five more controller ranges as alsoAt (all in the same out-of-scope file). B primary 141 with alsoAt 162, `organization.route.ts:19-23` and `IdentityManager.ts:328-334, 378-380`.
`IdentityManager.ts` is in scope, so the item is reachable in B and not in A. The advisory names `organization.route.ts` and `organization.controller.ts`, not `IdentityManager.ts`: that alsoAt is B's inference.

**Recommendation.** Primary in `organization.controller.ts` (either range, they are 20 lines apart; list both). Keep the `IdentityManager.ts` alsoAt only if the fix hunk edits those lines. Do not let the scope result decide. *Reason:* adding an alsoAt that happens to be in scope raises the ceiling by one item, which is the kind of choice that should be justified by the fix diff, not by the scope list.

- [ ] F10: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F11. Located vs inferred: executions, vector store, vars

| | Labeler A | Labeler B |
|---|---|---|
| item | `execution-update-missing-authz`<br>`openai-vectorstore-credential-idor`<br>`custom-function-vars-disclosure` | `flowise-executions-update-no-permission`<br>`flowise-openai-vs-credential-idor`<br>`flowise-custom-function-vars-authz` |
| primary (old side) | `packages/server/src/routes/executions/index.ts:11-11`<br>`packages/server/src/services/openai-assistants-vector-store/index.ts:13-15`<br>`packages/server/src/controllers/nodes/index.ts:97-97` | `packages/server/src/routes/executions/index.ts:11-11`<br>`packages/server/src/services/openai-assistants-vector-store/index.ts:13-15`<br>`packages/components/src/utils.ts:990-990` |
| also at | none<br>5 range(s), 5 in scope<br>1 range(s), 1 in scope | none<br>7 range(s), 7 in scope<br>1 range(s), 1 in scope |
| category | authz<br>authz<br>authz | broken-access-control<br>broken-access-control<br>broken-access-control, information-disclosure |
| located / inferred | inferred<br>inferred<br>inferred | located<br>located<br>located |
| in scope (primary / any location) | no / no<br>yes / yes<br>yes / yes | no / no<br>yes / yes<br>yes / yes |
| GHSA covered | fm2f<br>chm3<br>8r8h | fm2f<br>chm3<br>8r8h |

**What differs.** Three pairs share file and range and differ only in basis: A says inferred in all three, B says located. B's notes justify only executions ("the fix diff adds the missing middleware on exactly that line and the advisory names line 11"). The advisory GHSA-fm2f
does name `routes/executions/index.ts:11`, so rule E's second clause makes it located. For the vector store (GHSA-chm3) and vars (8r8h, F4) the fix adds a workspace filter or check, which rule E calls inferred unless the advisory names the sink line.
The table above shows the three pairs concatenated: row order is executions, vector store, vars.

**Recommendation.** executions: located. Vector store: inferred. Vars: see F4. Apply rule E uniformly to every Flowise and Open WebUI item before freezing, because the located/inferred recall split is reported. *Reason:* B used a looser definition for Flowise than the one it wrote for Open WebUI; the split is published, so it has to be one rule.

- [ ] F11: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F12. TypeORM, SQLite record manager and nodeVM options: category lists and alsoAt overlap

| | Labeler A | Labeler B |
|---|---|---|
| item | `typeorm-additionalconfig-datasource`<br>`sqlite-recordmanager-database-override`<br>`nodevm-options-override` | `flowise-typeorm-additionalconfig-spread`<br>`flowise-sqlite-recordmanager-db-override`<br>`flowise-nodevm-options-override` |
| primary (old side) | `packages/components/nodes/recordmanager/MySQLRecordManager/MySQLrecordManager.ts:138-146`<br>`packages/components/nodes/recordmanager/SQLiteRecordManager/SQLiteRecordManager.ts:120-124`<br>`packages/components/src/utils.ts:1785-1786` | `packages/components/nodes/recordmanager/MySQLRecordManager/MySQLrecordManager.ts:138-139`<br>`packages/components/nodes/recordmanager/SQLiteRecordManager/SQLiteRecordManager.ts:118-123`<br>`packages/components/src/utils.ts:1785-1786` |
| also at | 6 range(s), 2 in scope<br>1 range(s), 1 in scope<br>none | 6 range(s), 4 in scope<br>1 range(s), 1 in scope<br>1 range(s), 0 in scope |
| category | command-injection, path-traversal<br>path-traversal, command-injection<br>command-injection | code-injection, command-injection, mass-assignment<br>path-traversal, code-injection, mass-assignment<br>code-injection, command-injection, mass-assignment |
| located / inferred | located<br>located<br>located | located<br>located<br>located |
| in scope (primary / any location) | yes / yes<br>yes / yes<br>yes / yes | yes / yes<br>yes / yes<br>yes / yes |
| GHSA covered | g32j<br>x3hf<br>3769 | g32j<br>x3hf<br>3769 |

**What differs.** Both split GHSA-g32j (TypeORM DataSource) from GHSA-x3hf (SQLite record manager), which agrees with rule G. Differences: (a) categories: A typeorm = command-injection + path-traversal, B = command-injection + mass-assignment (+ code-injection);
A sqlite = path-traversal + command-injection, B adds mass-assignment; options override: B adds mass-assignment. Both advisories are titled "RCE", and x3hf is an arbitrary SQLite file path write. (b) ranges: A typeorm 138-146, B 138-139; A sqlite 120-124, B 118-123.
(c) B lists `SQLiteRecordManager.ts:120-122` and `SQLiteAgentMemory.ts:69-71` in the alsoAt of its TypeORM item, which are also the primary and the alsoAt of its own SQLite item, so one finding there matches two items; A's TypeORM item does not list them.
Table rows for the three pairs are concatenated: typeorm, sqlite, options override.

**Recommendation.** Categories: typeorm = command-injection; sqlite = command-injection + path-traversal; options override = command-injection (see F2 for sandbox-escape). Remove the SQLite ranges from the TypeORM item's alsoAt (A's layout). Use narrow ranges (138-139, 120-124). *Reason:* mass-assignment and path-traversal on the TypeORM item would credit unrelated findings; the overlap between two items' ranges breaks one-to-one crediting.

- [ ] F12: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
#### F13. MCP: stdio default and env denylist

| | Labeler A | Labeler B |
|---|---|---|
| item | `custom-mcp-stdio-rce`<br>`mcp-env-denylist-bypass` | `flowise-mcp-stdio-default`<br>`flowise-mcp-env-denylist` |
| primary (old side) | `packages/components/nodes/tools/MCP/CustomMCP/CustomMCP.ts:186-192`<br>`packages/components/nodes/tools/MCP/core.ts:269-281` | `packages/components/nodes/tools/MCP/CustomMCP/CustomMCP.ts:186-192`<br>`packages/components/nodes/tools/MCP/core.ts:269-275` |
| also at | 2 range(s), 2 in scope<br>none | 1 range(s), 1 in scope<br>1 range(s), 1 in scope |
| category | command-injection<br>command-injection | command-injection<br>command-injection, code-injection |
| located / inferred | located<br>located | located<br>located |
| in scope (primary / any location) | yes / yes<br>yes / yes | yes / yes<br>yes / yes |
| GHSA covered | g98q<br>xc48 | g98q<br>g98q, xc48 |

**What differs.** Both split into the same two items at the same sites (CustomMCP 186-192; core.ts 269 with A ending at 281 and B at 275). Only the GHSA mapping differs: B also maps GHSA-g98q to the env-denylist item. A puts g98q on the stdio item only. Not a real disagreement.

**Recommendation.** Keep the split, map g98q to the stdio item (primary) and xc48 to the env item, range 269-275. *Reason:* matches the advisory names; nothing to adjudicate.

- [ ] F13: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______

### Agreed items (no decision needed)

| A item | B item | primary A | primary B | category (A / B) | basis (A / B) | in scope any (A / B) |
|---|---|---|---|---|---|---|
| `s3-key-path-traversal` | `flowise-s3-key-path-traversal` | `S3Directory/S3Directory.ts:191-191` | `191-191` | path-traversal / path-traversal | located | yes |
| `delete-chatflow-type-confusion` | `flowise-chatflow-delete-type-authz` | `chatflows/index.ts:67-67` | `67-67` | authz / broken-access-control | inferred | yes |
| `files-route-missing-authz` | `flowise-files-route-no-permission` | `files/index.ts:6-9` | `6-10` | authz / broken-access-control | inferred | yes |
| `upsert-history-no-tenant-scope` | `flowise-upsert-history-global` | `upsert-history/index.ts:6-10` | `4-10` | authz+secret / broken-access-control+information-disclosure | inferred | no |
| `overrideconfig-ungated-spread` | `flowise-overrideconfig-flowconfig-spread` | `utils/buildChatflow.ts:564-564` | `557-564` | mass-assignment+authz / mass-assignment+broken-access-control | located | yes |
| `ssrf-ipv4-mapped-ipv6-bypass` | `flowise-ssrf-ipv4-mapped-ipv6` | `src/httpSecurity.ts:58-65` | `57-82` | ssrf / ssrf | located | no |

(The puppeteer pair is in F3 for its range; the pairs in F5, F7, F12 and F13 agree on split and site and appear there only for ranges, categories or mapping.)

### Unreported fixes (Flowise)

Fix sites with no advisory among the 30. A listed 5 (`extraFixSitesNoAdvisory`: SqlDatabaseChain sqlite path, CORS, clickjacking headers, FLOWISE-319 user sanitising, FLOWISE-186 credential masking, invited-workspace access). B listed 13 (`unreportedSecurityFixes`; one is marked "mixed refactor, n/a"):
record-manager identifier sanitising, SQLite path validation (SqlDatabaseChain, AgentMemory), enterprise cross-tenant guards, duplicate login route, `sanitizeUser`, credential redaction and reveal route, evaluation/dataset/documentstore/stats workspace scoping,
evaluations base URL from Host header, CORS hardening, OAuth2 authorize-URL allowlist, `webhookSecret` protection, chatflow change-check workspace filter. The SQLite path fix (SqlDatabaseChain, GHSA-pwfj-wh95-7mwp) is referenced by x3hf but not one of the 30. A and B overlap on the SQLite path and CORS.
Recommendation: **report separately, not scored, not in the key**, same as Open WebUI, and use them as candidates for the blinded review of unmatched findings. Reason: no advisory among the 30 describes them.
- [ ] U-FL: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______

---

## Scope risk

Method: for every item, take every range (primary and alsoAt) and test its file against the scope list. An item with no in-scope range cannot be credited by a scan that
only reads the scope (the matcher compares finding location with those ranges). "Ceiling" = items with at least one in-scope range divided by all items = the maximum recall of a perfect in-scope scan, under that labeler's key.
"Primary-only ceiling" counts only items whose main range is in scope. Computed from the draft files as they are, before any of the recommendations above.

| repo | labeler | items | with NO in-scope location | max recall (any location) | max recall (primary only) | GHSA ids reachable |
|---|---|---|---|---|---|---|
| Open WebUI | A | 18 | 6 | 66.7% (12/18) | 44.4% (8/18) | 12 of 18 |
| Open WebUI | B | 19 | 5 | 73.7% (14/19) | 47.4% (9/19) | 14 of 19 |
| Flowise | A | 24 | 5 | 79.2% (19/24) | 75.0% (18/24) | 26 of 30 |
| Flowise | B | 27 | 4 | 85.2% (23/27) | 77.8% (21/27) | 27 of 30 |

Items with no in-scope location:

- Open WebUI A: `OW-03` (access_control/files.py); `OW-04` (Settings/SyncStatsModal.svelte, chats/index.ts); `OW-09` (Messages/Citations.svelte); `OW-13` (tools/builtin.py, tools/knowledge_fs.py); `OW-15` (utils/automations.py); `OW-16` (tools/knowledge_fs.py).
- Open WebUI B: `owui-B-03` (access_control/files.py); `owui-B-04` (Settings/SyncStatsModal.svelte, chats/index.ts); `owui-B-10` (Messages/Citations.svelte); `owui-B-14` (tools/builtin.py, tools/knowledge_fs.py); `owui-B-17` (tools/knowledge_fs.py, tools/builtin.py).
- Flowise A: `vm2-dependency-bump` (components/package.json); `execution-update-missing-authz` (executions/index.ts); `upsert-history-no-tenant-scope` (upsert-history/index.ts); `stripe-endpoints-cross-tenant` (controllers/organization.controller.ts); `ssrf-ipv4-mapped-ipv6-bypass` (src/httpSecurity.ts).
- Flowise B: `flowise-ssrf-ipv4-mapped-ipv6` (src/httpSecurity.ts); `flowise-oauth2-whitelist-unauth` (utils/constants.ts); `flowise-upsert-history-global` (upsert-history/index.ts); `flowise-executions-update-no-permission` (executions/index.ts).

Both ceilings are below 90% in every case: **Open WebUI at most 66.7% (A) and 73.7% (B)**, **Flowise at most 79.2% (A) and 85.2% (B)**. Every
arm is capped by this, so the published result must report the ceiling next to every recall number (design section 4, rule 4). The numbers move with the adjudication: if D7 or F10 go the other way, one item changes reachability; if F1 and F9 are dropped as recommended, the Flowise denominators fall to 23 (A) and 26 (B) and the ceilings become 82.6% and 88.5%.

### Files that would have to be added to get the ceiling above 90% (recommendation only)

Smallest sets (found by exhaustive search over the out-of-scope files of the items) that put each labeler's ceiling strictly above 90%:

| repo | files to add | ceiling after (A / B) |
|---|---|---|
| Open WebUI | `backend/open_webui/utils/access_control/files.py`, `src/lib/components/chat/Settings/SyncStatsModal.svelte`, `src/lib/components/chat/Messages/Citations.svelte`, `backend/open_webui/tools/knowledge_fs.py` | 94.4% (17/18) / 100% (19/19) |
| Flowise | `packages/components/src/httpSecurity.ts`, `packages/server/src/routes/executions/index.ts`, `packages/server/src/controllers/upsert-history/index.ts`, `packages/server/src/enterprise/controllers/organization.controller.ts` | 95.8% (23/24) / 96.3% (26/27) |

Per labeler minimum: Open WebUI needs 4 files for A (17 of 18 items) and 3 for B (`access_control/files.py`, `SyncStatsModal.svelte`, and `tools/builtin.py` or `tools/knowledge_fs.py`, 18 of 19); the 4-file set above works for both.
Flowise: B alone needs `httpSecurity.ts` and `utils/constants.ts` (25 of 27), but `constants.ts` is the F9 site, which this sheet recommends not scoring; A alone needs 3 files (22 of 24, for example `package.json`, `routes/executions`, `controllers/upsert-history`), but `package.json` is the F1 item, recommended dropped.
The 4-file Flowise set above is the one that stays valid under the recommended adjudication: with F1 and F9 dropped it reaches 23 of 23 (A) and 26 of 26 (B). The only item left uncovered by the Open WebUI 4-file set is `OW-15` (A), which D7 may resolve through the router ranges; adding `backend/open_webui/tools/builtin.py` and `backend/open_webui/utils/automations.py` as well (6 files) takes both Open WebUI keys to 100%.

Cautions for the person deciding:

1. **This is a rule change, not a label change.** Design section 4, rule 4, says fix-site files must not be selected because they are fix sites. These files were found by looking at the draft key, so adding them by name would be selection by fix site. The change has to be a rule that is
   stated in terms that do not mention the key (for example, a higher cap N in `select-open-webui.mjs` or `select-flowise.mjs`, or a looser eligibility threshold) and that is checked to include these files by running the selector, not by hand-adding them. This sheet did not run the selectors.
2. **Make and publish the rule change before any scan result exists.** Section 12.2 says not to change the caps or keywords after the labelers have seen the fix diffs, and they have. The honest options are: (a) keep the scope and report the ceiling and the out-of-scope misses, or (b) change the rule now, record that it was changed after the draft labels existed and why, and publish that. Do not do it after a scored run.
3. The scope cap was 40 backend and 20 frontend files for Open WebUI and 50 server and 30 components for Flowise (section 12.2); adding 4 files to either goes beyond the 60 and 80 targets and raises scan cost. Check the budget before choosing.
4. The harness currently scans the whole scrubbed copy (section 12.2, last paragraph), so the scope affects scoring (what counts as a miss) but not yet what is scanned. Decide whether the scope is a scan boundary or only a scoring boundary before freezing.

- [ ] SCOPE: accept recommendation   - [ ] A   - [ ] B   - [ ] other: ______
- [ ] keep scope as is, report the ceiling   - [ ] widen by rule (cap or threshold, stated before any scan): ______

---

## Freeze checklist

Do these in order. Nothing here is done by this sheet.

- [ ] Adjudication decisions made and recorded: D1-D7 (Open WebUI), F1-F13 (Flowise), U-OW, U-FL, SCOPE.
- [ ] Granularity rule G and evidence rule E confirmed (or replaced) and applied to both repos and both labelers' items; ranges narrowed to the smallest statement.
- [ ] Merge decisions written into the keys: `scripts/bench/real-apps/open-webui.answer.json` and `scripts/bench/real-apps/flowise.answer.json` (`items` filled, `draft` removed, `notCovered` updated with the dropped dependency-bump and unfixed-whitelist items, `docSource` corrected to 19 Open WebUI advisories).
- [ ] `sandbox-escape` family decision (F2) applied to the NodeVM items, and any matcher change made before the first scored run.
- [ ] Scope decision (SCOPE) final; if the rule changed, the selectors rerun, `*.scope.txt` regenerated and committed, and the change published with its reason.
- [ ] Final key file names recorded: `open-webui.answer.json`, `flowise.answer.json`, `open-webui.scope.txt`, `flowise.scope.txt`.
- [ ] SHA-256 of each frozen key (and each scope list) computed with `shasum -a 256` and committed in a note (in git, signed note preferred) **before the first scored run**. Corrections afterwards go to `mismatches` with a reason, never silent (design section 5, step 3).
- [ ] Model: `gpt-6-luna`, the same id and date for every arm.
- [ ] Budget cap: **$60 total approved**. Design section 8 estimated about $20-60 for 18 scans plus 6 verify passes; re-check the estimate against the chosen scope before `--run`.
- [ ] Runs per arm: **3** per arm per repo (median F2 and min-max, union-of-3 recall), fresh HOME, same timeout, timing arms at concurrency 1.
- [ ] Arms: **A** plain scan (`--configs default`); **B** scan plus `findings verify`; **C** prepass-only (no model, one run); **D** optional negative control on the post-fix commit (needs decoys from the key). Confirm which of A-D are in the approved $60 (D adds scans).
- [ ] Inter-labeler agreement (Cohen's kappa on item existence and range overlap) computed from the drafts and published; design target is at least 0.8 on file plus family before freezing. This sheet did not compute kappa.
- [ ] Unreported fixes published as a separate unscored list; blinded review sample of up to 40 unmatched findings per arm planned.
