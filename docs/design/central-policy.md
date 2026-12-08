# Central policy: the runner side

A hub or policy server can push one signed policy to every CI runner and managed machine. This page specifies the client in this repository (the format, the checks and the precedence rules) and the HTTP contract the server has to meet. The server is not in this repository; it lives in the closed enterprise package.

Entitlement: `policy-distribution`, honoured by `hub` (serves) and `cli` (applies). Limit key: `repos`, counted by the server. The client checks the entitlement with the existing offline license check (`policyDistributionRefusal` in `packages/cli/src/enterprise-bridge.ts`).

## What it binds, honestly

A central policy binds runs that fetch it with credentials: CI runners and managed machines whose environment sets `ZERO_POLICY_URL` (or `ZERO_POLICY_FILE`) and a pinned key. A person running the free, MIT-licensed CLI without those variables is not bound, and nothing in this client can change that. The policy is enforcement for an environment the operator controls, not a lock on the open CLI. `0security policy status` says so every time.

Two more limits follow from the design:

- A run that is bound enforces the policy in the CLI process. A user who controls that process and its environment could unset the variables. Put the variables where the user cannot (CI secrets, a managed machine profile, a runner image) and add a CI-side check that the policy was applied (`policy.applied` in the audit log, or `0security policy status --json`).
- Scoping by repository is only as trustworthy as the runner's environment. The repository is taken from `ZERO_POLICY_REPOSITORY` (set by you), then from the CI platform's own variables (`GITHUB_REPOSITORY`, `CI_PROJECT_PATH`, `BITBUCKET_REPO_FULL_NAME`, `SYSTEM_TEAMPROJECT` with `BUILD_REPOSITORY_NAME`, `CIRCLE_PROJECT_USERNAME` with `CIRCLE_PROJECT_REPONAME`, `GIT_URL`), and only then from the git remote of the scanned folder, which the repository's own `.git/config` controls (a repository could fake a remote to reach a looser scope). Outside CI, set `ZERO_POLICY_REPOSITORY`. A run whose repository is unknown gets the `defaults` section only, so keep the safe floor in `defaults`, or set `unknownRepository: "deny"` (recommended for regulated setups) to stop such runs.

## Runner configuration

All of it comes from the operator's environment, never from the repository.

| Variable | Meaning |
|---|---|
| `ZERO_POLICY_URL` | https endpoint that serves the bundle (http only for localhost). No credentials in the URL. |
| `ZERO_POLICY_FILE` | A bundle file instead of a URL, for air-gapped machines or a file a job fetched itself. Sends nothing. |
| `ZERO_POLICY_TOKEN` | Bearer credential for the endpoint. Never printed, never written to the audit log or the cache. |
| `ZERO_POLICY_KEY`, `ZERO_POLICY_KEY_FILE` | The Ed25519 public key(s) the bundle must be signed with: PEM, or 32 raw bytes as base64 or hex. A key file must be an absolute path, not a symlink, and outside the working tree and every repository the command reads. Without a key, nothing is applied. |
| `ZERO_POLICY_OFFLINE` | `fail-closed` (default) or `last-known-good`. |
| `ZERO_POLICY_MAX_STALE_HOURS` | With `last-known-good`: also stop using the cached policy this many hours after the endpoint last confirmed it. |
| `ZERO_POLICY_PIN_VERSION` | Accept exactly this bundle version. The client asks for `?version=N` and refuses any other version. A pin below the version already applied is still refused as a rollback. |
| `ZERO_POLICY_MIN_VERSION` | Refuse any bundle below this version (also `--min-version` on `policy status` and `policy refresh`). It is a floor you hold yourself, so it still works on a runner that keeps no state. Applied in addition to the recorded floor. |
| `ZERO_POLICY_REPOSITORY` | `owner/name` of the run's repository (the full path on GitLab, such as `group/sub/name`), for scoping. Default: the CI platform's variables, then the git remote. |
| `ZERO_POLICY_BUSINESS_UNIT` | Business unit of the runner, for scoping. |

The pinned key is supplied by the operator. It is a different key from the license keys, and a repository or a policy cannot add one.

## Bundle format

A JSON envelope around the policy document:

```json
{
  "format": "0-central-policy/1",
  "version": 7,
  "issuedAt": "2026-06-01T09:00:00Z",
  "expiresAt": "2026-06-08T09:00:00Z",
  "policy": "<base64 of the policy document JSON>",
  "signature": "<base64 Ed25519 signature, 64 bytes>"
}
```

The signature covers these bytes: the text `0-central-policy/1`, a newline, the version, a newline, `issuedAt`, a newline, `expiresAt`, a newline, then the exact policy bytes. Changing the version, either time or one byte of the policy breaks it. Times are ISO 8601 UTC. `version` is a positive integer that only goes up. At most 512 KiB.

The client refuses: a format other than `0-central-policy/1`; a signature that matches none of the pinned keys; `expiresAt` not after `issuedAt`; `issuedAt` more than 24 hours ahead of the runner's clock; a document that does not fit the schema (every object is strict, so a key this client does not know is a refusal, not a silent drop). A new `schemaVersion` is how the server introduces keys an older client must not guess at.

## Policy document

Schema: `packages/cli/src/central-policy/schema.ts` (Zod). Values are validated data. Nothing in the document is shown to a model except `fixPolicy`, which goes through the same escaped fix-policy path as a local fix policy.

```json
{
  "schemaVersion": 1,
  "org": "example",
  "defaults": { "...rules": "see below" },
  "scopes": [
    { "name": "payments", "match": { "businessUnits": ["payments"], "repos": ["example/pay-*"] }, "rules": { "...": "..." } }
  ]
}
```

Rules (every key optional; a key that is absent restricts nothing):

| Section | Keys | Enforced by the client |
|---|---|---|
| `models` | `allowed` (patterns), `default` | A model outside `allowed` is replaced by `default`, or stops the run when there is none. A run that names no model uses `default`. |
| `keySources` | `providers`, `storedCredentials` | The provider must be listed. `storedCredentials: false` accepts provider keys from the environment only. |
| `skills` | `allowed` (ids and `pack/*`) | The skill a run uses must match. |
| `budgets` | `maxScanUsd`, `defaultScanUsd`, `maxFixUsd`, `maxTimeoutSeconds` | A larger value is capped (`maxTimeoutSeconds` caps the time limit of `scan` and `findings fix`, and the per-fix limit of `burndown`). A run that sets no budget gets `defaultScanUsd`. `maxFixUsd` also caps the fix variant budget. |
| `agent` | `network` (`none`, `allowlist`, `any`), `networkHosts`, `exploitationAllowed`, `approvalRequired`, `killSwitch`, `killSwitchMessage` | See below. |
| `severity` | `failOn` | The least strict `--fail-on` a run may use. |
| `suppression` | `allowRepoIgnores`, `allowScopeSuppress` | `false` drops `--repo-ignores` and `--scope-sarif suppress`. |
| `fixPolicy` | `approvedLibraries`, `forbiddenPatterns`, `rules`, `notes` | Combined with the operator's own fix policy (below). |

Agent limits in this client:

- `killSwitch: true` stops every run before it does anything, with `killSwitchMessage`.
- `exploitationAllowed: false` stops a run that would execute a proof of concept (`--poc-image`, `ZERO_POC_IMAGE`, the `executedPocImage` setting) or run a Nuclei scan of a running app. Remove those settings to run. It checks those flags and settings only; it does not limit what a command a model runs may do.
- `approvalRequired: true` makes those actions ask a person at a terminal (`Approve? [y/N]`). Without a terminal, such as CI, the answer is no and the run stops. The client cannot verify an approval made elsewhere.
- `network: "none"` refuses `--target-url` and `--sandbox-network`. `"allowlist"` allows `--target-url` only for hosts in `networkHosts` and refuses `--sandbox-network`, because a sandbox with network access cannot be limited to a host list. This checks the listed flags only (what the CLI itself starts). It does not limit what a command that a model runs may reach, on a machine with no network sandbox.

Patterns use `*` and `?` inside one path segment (`claude-*`, `example/pay-*`, `*.example.test`) and compare case-insensitively.

## Scoping

A run belongs to a repository (`owner/name`, lower case; the full path on GitLab, where subgroups are kept, so `group/**` matches `group/sub/name`) and a business unit. `defaults` apply to every run. Then each scope whose `match` fits is applied in file order: a scope with `businessUnits` needs the run's business unit to be one of them, a scope with `repos` needs the repository to match a pattern, and a scope with both needs both. For the same key a later scope replaces an earlier value, inside each section; keys a later scope leaves out are kept. The client receives the whole document and selects locally, so the server does not learn which repository a run is for. `unknownRepository` (top level, `defaults` or `deny`, default `defaults`) says what happens when the run has no repository: `defaults` skips every scope that names a repository, `deny` stops the run.

## Precedence

For every key the policy sets, local settings can only tighten:

| Outcome | Meaning | Example |
|---|---|---|
| applied | The central value is used. | The run set no budget; `defaultScanUsd` is used. |
| tightened | The run asked for something stricter and keeps it. | `--budget 2` under a cap of 5; `--fail-on low` under `high`. |
| refused | The run asked for something looser. The central value is used and an audit event is written. | `--budget 50` under a cap of 5; a model that is not allowed when a default exists. |
| blocked | The run cannot continue. | Kill switch; no allowed model; a forbidden action. |

Keys the policy does not set are not restricted and are not mentioned. The check runs again after the scan tier map (`--tiers`) has changed the options, so a tier cannot raise a budget or pick a skill the policy restricts.

Fix policy: rules and forbidden patterns from the central and the local policy both apply (central first). When the central policy lists approved libraries, that list is used, and local libraries it does not name are refused. Pull request conventions stay with the operator.

## Which commands apply it

`0security scan` (so the CI recipes, the Bitbucket template and the Jenkins library, which run it, apply it before anything starts, including `--plan`), `0security findings fix` and each fix of `0security findings burndown`. It runs before the command validates its options or contacts a model. Everything else is not bound: `redteam`, `probe`, `eval`, `threads`, `sentinels`, `sbom`, `threat-model` and the interactive agent run without the policy, even on a configured runner. A bound run also needs a current license: an expired license past its grace period (read-only), or none, makes a bound run stop (fail closed) with the license message.

## HTTP contract

The server is specified here and not implemented here.

```
GET {ZERO_POLICY_URL}[?version=N]
Authorization: Bearer <ZERO_POLICY_TOKEN>      (when a token is set)
Accept: application/json
If-None-Match: "<etag>"                        (when a verified bundle is cached)
```

| Status | Meaning | Client |
|---|---|---|
| 200 | Body is the bundle. `ETag` should identify the version. | Verify, check expiry, pin and rollback floor, cache with the ETag. |
| 304 | The cached bundle is still current. | Use the cache (it is verified again), record the contact time. |
| 401, 403, 404, other 4xx | The server refuses this runner, or the pinned version does not exist. | Stop. Never falls back to the cache: a refusal is an answer. |
| 429, 5xx, no answer, timeout | Unreachable. | `ZERO_POLICY_OFFLINE` decides. |

Server duties: return the bundle that applies to the credential's organisation; only ever issue increasing versions; sign with the key the operator pinned; set `expiresAt` far enough ahead that a runner on `last-known-good` survives an outage you accept, and short enough to bound how long a withdrawn policy keeps applying. Serve `?version=N` for pinned runners. Count repositories against the `repos` limit from the credential, not from anything the client sends. The client sends no repository name, finding or code. A request carries a 15 second timeout, follows no redirects and accepts at most 512 KiB.

Rotating the signing key: add the new public key to `ZERO_POLICY_KEY` (several are allowed, comma separated) before the server starts signing with it, and keep the version counter going: the first bundle the new key signs must have a higher version than the last one the old key signed. The rollback floor is one number across all keys, so a bundle signed by the old key cannot be replayed once a newer bundle from the new key was applied, even while both keys are pinned. When every runner has the new bundle, remove the old key from `ZERO_POLICY_KEY`.

## Unreachable endpoint

Only "the endpoint did not answer" may use the cache.

- `fail-closed` (default): the run stops.
- `last-known-good`: the run uses the cached bundle, if it verifies against the pinned key, has not expired (`expiresAt`) and is not older than `ZERO_POLICY_MAX_STALE_HOURS` since the endpoint last confirmed it. Otherwise the run stops. The run says the endpoint was unreachable, and `policy status` records it.

Never worked around with the cache: a bad signature, a different key, a malformed or schema-breaking bundle, a version below the applied floor (or the same version with different content), an expired bundle, a pin mismatch, an unlicensed runner, and a 401, 403 or 404. A cache file that is edited or swapped for an older signed bundle fails the same checks.

## Rollback floor

The last accepted version is kept in `~/.0/policy-bundle-state.json` as one entry, `central`, for every signing key (apart from the fix-policy bundle floors that share the file), under a lock and written atomically. A lower version is refused, and so is the same version with different content. The floor never goes down. If the state file is damaged the run stops.

The floor is local state and is only as durable as that file:

- A process running as the same user can delete the file. The next run then has no floor. When a policy was applied here before (a cache or a last-run record exists) the run says so: a `policy.floor_missing` audit event, a warning, and `policy status` shows `Rollback floor: MISSING`.
- On an ephemeral runner the file never survives, so each run starts with no floor. A replayed bundle is then bounded only by its own `expiresAt`. Set `ZERO_POLICY_MIN_VERSION` (or `--min-version`) in the runner configuration to the version you require; it is checked in addition to the recorded floor and does not depend on any local state. Raise it when you publish a version that must never be rolled back past.

The cache metadata (ETag and last contact time) is not signed. A last-contact time in the future makes the cache unusable, the contact time used for `ZERO_POLICY_MAX_STALE_HOURS` is the earlier of the recorded time and the file modification time, and an ETag with control characters is dropped. The bundle itself is always verified again.

## Status and audit

`0security policy status [--json]` works offline. It shows the endpoint or file, the license state, the pinned keys, the offline mode, the cached version with its signature check, issue and expiry times, the rollback floor, and what the last run applied or refused. `0security policy refresh` fetches now with the same checks and refreshes the cache. Exit 1 when a configured policy cannot be used.

Audit events (local audit log, `0security config get audit`; the token is never written):

| Action | Outcome | When |
|---|---|---|
| `policy.applied` | ok | A policy was applied to a run (version, source, scope, repository). |
| `policy.override_refused` | denied | A local value looser than the central one was refused (key, central value, local value). |
| `policy.run_blocked` | denied | A kill switch, an allow list or a forbidden action stopped the run. |
| `policy.fetch_failed` | error | The policy could not be fetched or verified, or the license is missing. |
| `policy.floor_missing` | error | A policy was applied here before, but the version floor file is missing. |

## Code

`packages/cli/src/central-policy/`: `schema.ts` (document), `bundle.ts` (signature), `resolve.ts` (fetch, ETag, floor, offline), `cache.ts`, `scope.ts`, `precedence.ts`, `fix-policy.ts`, `enforce.ts` (license, audit, approval), `apply.ts` (scan and fix), `status.ts`; the command is `packages/cli/src/commands/policy.ts`. The Ed25519 key handling and the version floor reuse `packages/cli/src/policy-bundle/`.
