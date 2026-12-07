---
title: Central policy for runners
description: Apply one signed policy to every CI runner and managed machine, verified offline against a key you pin, with a clear status command and an audit trail.
---

Set one signed policy for many runs. The runner fetches a signed bundle, verifies it offline against a key you pin, and applies it before a scan or fix starts. Needs the `policy-distribution` entitlement ([0.security/enterprise](https://0.security/enterprise/)). Format and HTTP contract: [design note](https://github.com/0sec-labs/0security/blob/main/docs/design/central-policy.md).

## Set it up on a runner

```bash
export ZERO_POLICY_URL=https://policy.example.com/v1/policy
export ZERO_POLICY_TOKEN=...                          # from your CI secrets
export ZERO_POLICY_KEY_FILE=/etc/0/policy-signer.pub  # absolute path, outside every repository
export ZERO_POLICY_REPOSITORY=example/api             # per-repository rules; optional in CI
export ZERO_POLICY_BUSINESS_UNIT=payments
0security policy refresh
0security scan . --diff origin/main --fail-on high    # the policy is applied first
```

- `ZERO_POLICY_KEY` takes the key itself (PEM, or 32 raw bytes in base64 or hex). Same rules as [fix policy bundle keys](/policy-bundles/#keys): a key file inside a repository is refused. With no key the run stops.
- Offline machines: `ZERO_POLICY_FILE` points at a bundle file instead of a URL.
- The Bitbucket pipe, Jenkins library and CI recipes run `0security scan`, so these variables are enough.

## What is bound

Only runs that load the policy: `0security scan`, `0security findings fix` and each fix of `0security findings burndown`. Not bound, even on a configured runner: `redteam`, `probe`, `eval`, `threads`, `sentinels`, `sbom`, `threat-model` and the interactive agent. A person running the CLI without `ZERO_POLICY_URL` is not bound, so set the variables where users cannot unset them (CI secrets, runner image, managed profile). Prove a run was bound with `0security policy status --json` or the audit log.

A bound run also needs a current license. Missing, or expired past its grace period (read-only): the run stops (fail closed). Unset the variables to run without a policy.

## What the policy can set

Allowed models and a default, provider and key sources, skills and packs, budgets and time limits, agent limits (network scope, exploitation allowed, approval step, kill switch), the least strict `--fail-on`, whether repository scanner ignore files and out-of-scope suppression are allowed, and a fix policy. `defaults` covers everything; `scopes` narrow by repository pattern or business unit.

## Which repository a run belongs to

In order: `ZERO_POLICY_REPOSITORY`, the CI platform's variables (GitHub, GitLab, Bitbucket, Azure Pipelines, CircleCI, Jenkins), the git remote of the scanned folder (which the repository's own git config controls). Outside CI, set `ZERO_POLICY_REPOSITORY`. On GitLab the full path is used, so `group/**` matches `group/sub/name`.

An unknown repository gets only `defaults`. Set `unknownRepository: "deny"` to stop such runs instead.

## Local settings can only tighten

A stricter local request is kept. A looser one is refused: the central value is used and an audit event is written. A disallowed model or skill, a forbidden action or a kill switch stops the run and names the rule.

| You pass | Policy says | Result |
|---|---|---|
| `--budget 50` | `maxScanUsd: 5` | Refused, budget 5 |
| `--budget 2` | `maxScanUsd: 5` | Kept |
| `--fail-on critical` | `failOn: high` | Refused, `high` |
| `--model gpt-6` | `allowed: ["claude-*"]`, default set | Refused, default used |
| `--poc-image ...` | `exploitationAllowed: false` | Run stops |

- A scan tier map cannot raise a restricted value.
- `exploitationAllowed: false` and `network: "none"` check flags and settings (`--poc-image`, `--target-url`, `--sandbox-network` and the like), not what a command run by a model may do.
- The time limit cap applies to `scan` and `findings fix`.
- Fix policy: central rules and forbidden patterns add to yours; a central approved-library list replaces a local one.

## When the endpoint is unreachable

`ZERO_POLICY_OFFLINE=fail-closed` (default) stops the run. `last-known-good` uses the cached bundle until its expiry, and optionally until `ZERO_POLICY_MAX_STALE_HOURS` after the last contact. The cache is re-verified every time.

Always stops, never uses the cache: a bad signature, a different key, an expired bundle, a version older than one already applied, or a 401, 403 or 404. `ZERO_POLICY_PIN_VERSION=N` accepts only that version.

### Rollback floor

The last applied version (one number across all signing keys) is stored in `~/.0/policy-bundle-state.json`, so a replayed older bundle is refused even offline. It is local: a same-user process can delete it, and an ephemeral CI runner starts without it. If it is missing after a policy was applied, the run warns, logs `policy.floor_missing`, and `policy status` shows the floor as missing; a replayed bundle is then bounded only by its expiry. For a floor independent of local state, set `ZERO_POLICY_MIN_VERSION` (or `--min-version`) in the runner configuration.

### Rotate the signing key

Pin both keys, have the server continue version numbers with the new key, and remove the old key once every runner has the new bundle. The shared floor blocks replay of old-key bundles.

## Status

```bash
0security policy status          # offline
0security policy status --json
0security policy refresh         # fetch now, same checks
```

Shows source, version, signature check, issue and expiry, rollback floor, matched scopes, and what the last run applied, tightened, refused or was blocked by. Exits 1 when a configured policy cannot be used.

## Audit events

`0security config get audit` shows `policy.applied`, `policy.override_refused` (key, central value, local value), `policy.run_blocked`, `policy.fetch_failed` and `policy.floor_missing`. The token is never written. A fetch is one GET with your token and nothing about the code or repository ([Data flow](/data-flow/)).
