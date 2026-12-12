# Feature registry

Every entitlement name a license token can carry, what it gates, which component honours it and which limit keys it accepts. The registry lives in `enterprise/src/license.ts` (`FEATURE_REGISTRY`), in `enterprise/tools/feature-registry.mjs` (used by the issuing tool and the vector generator) and in the closed entitlements package that the hosted services use. The shared vectors file (`enterprise/test-vectors/license-vectors.json`, field `registry`) carries a copy, and tests in both repositories fail when an implementation drifts from it.

Rules that do not change with the registry:

- A name that a build does not list is ignored and reported in `unknownFeatures`. The registry only decides what counts as known, so a newer token still works on an older build, minus the names that build does not know.
- Payload fields a build does not know are ignored in the same way, so a token with new fields (for example the trial markers) verifies on an older build.
- Limits are whole numbers of 0 or more. A verifier accepts any such key; the registry lists the keys a component actually reads. The issuing tool refuses other keys unless `--allow-unknown` is given.
- The `seats` field every token carries (not an entitlement limit) caps the team workspace accounts of a key that grants `rbac`; a v2 `rbac` entitlement may set its own `seats` limit, which wins. It is checked in open code by `teamSeats` and `seatDenial` in `enterprise/src/license.ts`, like the `rbac` gate. Without such a key the free number applies (`FREE_TEAM_SEATS`, 5 accounts; a key never gives fewer); a key past its 30 days of grace gives the free number again. Existing accounts are never locked out.
- v1 tokens grant their `features` with no limits. Grace (30 days) and read-only behaviour are the same for every name.
- Honoured by uses the token audiences: `cli`, `hub`, `brain`, `runner`. A v2 token must list the asking component in `aud`.

| Name | Gates | Honoured by | Limit keys |
|---|---|---|---|
| `findings-server` | Shared findings server with a team workspace. | cli | none |
| `rbac` | Roles and permissions in the findings server, and more than the free 5 team accounts (up to the key's `seats`). The free team server holds up to 5 accounts; accounts that already exist are never removed or changed when a key is absent. | cli | none |
| `scim` | SCIM user and group provisioning for the findings server. | cli | none |
| `saml` | SAML 2.0 sign-in for the findings server. | cli | none |
| `evidence-signing` | Signing of evidence bundles with the customer key. | cli | none |
| `audit-chain` | Audit export with chain proof. | cli | none |
| `retention` | Audit and findings retention pruning. | cli | none |
| `ha` | Several server replicas on one PostgreSQL database. | cli | `nodes` |
| `bb-managed` | Hosted Bitbucket Cloud integration that runs scans for connected repositories. | hub | `repos` |
| `bb-runner` | Runner that executes Bitbucket scans inside the customer network. | runner, hub | `repos`, `runsPerMonth` |
| `org-scans` | Scheduled scans across many repositories of an organisation. | hub | `repos`, `runsPerMonth` |
| `managed-runs` | Scan runs executed and metered by the hosted service. | hub, runner | `runsPerMonth` |
| `fleet` | Central dashboard over the repositories and scans of an organisation. | hub | `repos`, `seats` |
| `sso` | Single sign-on for the hosted dashboard. | hub | `seats` |
| `org-roles` | Roles and permissions across an organisation in the hosted dashboard. | hub | `seats` |
| `org-audit` | Audit log of actions across an organisation in the hosted dashboard. | hub | none |
| `policy-distribution` | Central policy set that the hub distributes to repositories and CLIs. | hub, cli | `repos` |
| `ticket-sync` | Syncing findings to the customer ticket tracker. | hub | `ticketSyncsPerMonth` |
| `evidence-countersign` | Hosted countersignature on evidence bundles. | hub | none |
| `bitbucket-native` | Native Bitbucket integration: the pull request review trigger (`0 sentinels bitbucket review` and `watch`, and the Bitbucket Sentinel trigger in the web server) and fix pull requests opened on Bitbucket (`0 fix --pr` on a Bitbucket origin). The Bitbucket Pipe, `0 scan` in Bitbucket Pipelines, Code Insights upload from CI and `findings upload` stay free. | cli | none |
| `brain` | Calls to 0security Cloud, the hosted attack-generation service. | brain | `callsPerDay`, `callsPerWindow`, `brainCallsPerMonth`, `maxBodyBytes`, `nextMoveMaxBodyBytes` |
| `audit-export` | Audit log export as NDJSON, CEF or syslog (`0security config audit-export`). Unlicensed it is refused with a message; after expiry and grace it keeps working (an export is a read). Chain verification stays free. | cli | none |
| `siem-push` | Native push of the audit log to a collector (`ZERO_AUDIT_SINK_URL`) by the findings server. Unlicensed or past grace the server still starts and the local log keeps working; the push does not run. | cli | none |
| `audit-anchor` | Requesting an RFC 3161 timestamp for the audit chain head from a time-stamp authority the operator configures (`0security config audit-anchor`). Unlicensed it is refused with a message; after expiry and grace it keeps working (it only adds evidence). Verifying a receipt (`config audit-verify --anchor`) stays free and offline. | cli | none |
| `framework-packs` | Loading signed custom framework packs (an organisation's own control lists) for red-team coverage and compliance reports, from the files named in `ZERO_FRAMEWORK_PACKS`. Unlicensed, the packs are skipped with a message and the built-in presets keep working. | cli | none |

Limit keys: `repos` repositories covered; `runsPerMonth` scan runs per calendar month; `brainCallsPerMonth`, `callsPerDay` and `callsPerWindow` calls to the hosted service per month, day and rate window; `maxBodyBytes` and `nextMoveMaxBodyBytes` request size caps; `ticketSyncsPerMonth` ticket syncs per month; `seats` named users; `nodes` server replicas.

Adding a name: edit the three registry copies, this file and the vectors generator together, run `node enterprise/test-vectors/generate.mjs`, and copy the vectors file into the closed package. Issue tokens that use a new name only after the components that honour it ship.

`policy-distribution`: the runner side (fetch, verify, cache, precedence, `0security policy status`) is open code in `packages/cli/src/central-policy/` and is specified in `docs/design/central-policy.md`. It applies only when `ZERO_POLICY_URL` or `ZERO_POLICY_FILE` is set; the policy server is part of the enterprise edition.

`bitbucket-native`: the gate is in `enterprise/src/bitbucket/`; the CLI bridge is `bitbucketNativeRefusal` in `packages/cli/src/enterprise-bridge.ts`. It has no limit key: a repository cap cannot be checked offline by one process, so the `repos` limit stays with the hosted `bb-managed`, `bb-runner` and `org-scans` names. Without a key, past the 30 days of grace, or with a key that lacks the name, the review trigger and Bitbucket fix pull requests refuse with a message that names the feature and https://0.security/enterprise/. The console and server still start, and the Bitbucket Pipe, `0 scan` in Bitbucket Pipelines and Code Insights upload from CI never call the gate. The pull request review trigger was free from v0.45.0; it moved to this name after v0.46.0 and left `scripts/released-free-features.json` (see the changelog).

`siem-push`: two delivery paths share the name. `ZERO_AUDIT_SINK_URL` is the best-effort single sink (open code in `packages/engine/src/storage/audit-sink.ts`, gated in `packages/cli/src/audit-push.ts`). `ZERO_SIEM_CONFIG` is the durable push in `enterprise/src/siem/`: an on-disk queue, several sinks (Splunk HEC, Microsoft Sentinel, Datadog, Elastic, webhook) with routing and per-sink TLS, a chain proof per batch, `GET /api/console/siem-health` and `0security config siem-backfill`. Both check the license before every poll and pause, keeping their place, past grace; the server always starts. The registry row's wording is unchanged so the shared vectors and the closed copy stay in sync.
