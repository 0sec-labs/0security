# Flowise labeler B notes

Inputs only: tree 4114b3b5 (flowise-ui@3.1.2), diff to 09f099db (3.1.3), 30 advisories with published_at 2026-07-29 from the API list (30 matched, GHSA ids not CVE range). All old-side lines and anchors verified with `git show 4114b3b5:path` (script checks anchor inside the primary range). alsoAt lines spot-checked.

Counts: 27 items (22 located, 5 inferred). All 30 advisories map to at least one item (advisoryCoverage in the JSON). 0 notCovered strictly. 6 items have a primary file outside flowise.scope.txt:
ssrf-ipv4-mapped-ipv6 (httpSecurity.ts), oauth2-whitelist-unauth (utils/constants.ts), files-route-no-permission (routes/files/index.ts; alsoAt routes/index.ts is in scope), upsert-history-global (controllers/upsert-history; services not in scope either), stripe-subscription-idor (enterprise/controllers/organization.controller.ts; IdentityManager.ts alsoAt is in scope), executions-update-no-permission (routes/executions). Also pythonCodeValidator.ts is in scope but its CSV/Airtable callers are in scope too. Items whose primary is in scope: 21.

Inferred (absence-type): oauth2-whitelist-unauth, chatflow-delete-type-authz, files-route-no-permission, upsert-history-global, stripe-subscription-idor. Executions PUT is "located" because the fix diff adds the missing middleware on exactly that line and the advisory names line 11.

## Advisory -> item
- 9gvv: nodevm-builtin-deps-puppeteer (utils.ts 54-123; ALLOW_BUILTIN_DEP gate, fix drops puppeteer/playwright/typeorm/pg/...)
- rqh4: nodevm-moment-default-dep (utils.ts 124); wg86: tool-baseurl-js-injection (AgentAsTool 348, alsoAt ChatflowTool 356, ExecuteFlow 249, validator isValidURL) and moment
- 3769: nodevm-options-override (utils.ts 1785-1786)
- vmv7, 4j8x: csv-base64-interp (CSVAgent 156-171); 4878, x6vm: csv-customreadcsv (146-167)
- 5xvg: csv-llm-code-exec (195-209); c5hr: airtable-llm-code-exec (183-197); w7x8: both plus validator
- x58f, 52fh: python-validator-denylist (pythonCodeValidator.ts 20-71). Fix deletes CSVAgent, AirtableAgent and the validator wholesale, so every old-side range is a "removed code" site.
- x3hf: sqlite-recordmanager-db-override; g32j: typeorm-additionalconfig-spread (MySQL RM primary, 6 alsoAt)
- xc48: mcp-env-denylist (core.ts 269-275); g98q: mcp-env-denylist + mcp-stdio-default
- 88pr: s3-key-path-traversal (S3Directory 191, S3File 756)
- c6xh: ssrf-ipv4-mapped-ipv6 (httpSecurity.ts isDeniedIP 57-82)
- 8r8h: custom-function-vars-authz (getVars 990, controller 97)
- 6vh2: overrideconfig-flowconfig-spread (buildChatflow 557-564; utils/index.ts 567-572; buildAgentflow 1096-1103)
- qgvm: oauth2-whitelist-unauth + oauth2-refresh-token-leak; r745: oauth2-refresh-ssrf (+ whitelist); wch5: oauth2-credential-idor (+ whitelist)
- p5w8: chatflow-delete-type-authz; wp74: files-route-no-permission; chm3: openai-vs-credential-idor; fr6g: upsert-history-global; gmmw: stripe-subscription-idor; fm2f: executions-update-no-permission

## Judgement calls
- Shared sinks are merged (typeorm spread across 7 files; OpenAI vector store service across 7 functions; flowConfig spread in 3 files; baseURL template in 3 tools). Each advisory still has its own item where the root cause differs (csv base64 vs customReadCSV vs LLM output vs validator).
- Validator item (pythonCodeValidator.ts) is separate from the executor sinks: the advisories (x58f, 52fh) name the validator, 5xvg/c5hr/w7x8 name both.
- The OAuth2 refresh advisories (qgvm, r745, wch5) overlap; I split into whitelist (authn), IDOR (authz), SSRF, token reflection (info disclosure) because the fix changes each differently. A matcher may credit fewer than 4 of them for one finding.
- The fix for the unauthenticated whitelist is unclear in the diff: constants.ts adds new whitelist entries but keeps /oauth2-credential/refresh. Item is inferred; protection moved to workspace scoping, URL validation and field filtering. Treat the authn framing as soft.
- 9gvv is operator-gated (ALLOW_BUILTIN_DEP=true) in 3.0.8+; kept because the fix removes the dependency list entries. vm2 sandbox itself (rqh4/wg86 root) is not fixed, only the moment dependency and the URL injection.
- Category families used: code-injection/command-injection (RCE, sandbox escapes), path-traversal, ssrf, broken-access-control, broken-authentication, information-disclosure, mass-assignment. Gaps noted in the plan: sandbox-escape has no own family; I listed command-injection+code-injection.
- Range choices: smallest statement/block; large ranges only where a whole function is the defect (validator 20-71, isDeniedIP 57-82).

## Unreported security fixes (not in the key)
See unreportedSecurityFixes in the JSON: record manager table/namespace sanitize, SQLite path validation in SqlDatabaseChain/AgentMemory, enterprise cross-tenant IDOR guards (login-method, org-user, role, user, workspace-user, workspace), duplicate /account/login removed, sanitizeUser, credential GET redaction and reveal route, evaluation/dataset/documentstore/stats workspace scoping, evaluations baseURL from Host header, CORS hardening, OAuth2 authorize URL allowlist, webhookSecret protected fields. These are candidates for "unmatched but real" in adjudication, not golden items.

## Noise in the diff
~500 files; most are features (schedule, webhook, MCP server endpoints, Stripe/tracing, i18n, UI, tests, lockfile). Only components/src, server/src routes/controllers/services/utils and the agent/tool/recordmanager/memory nodes were examined for security relevance.
