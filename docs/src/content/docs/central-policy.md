---
title: Central policy for runners
description: Apply one signed policy to every CI runner and managed machine, verified offline against a key you pin, with a clear status command and an audit trail.
---

A central policy lets one owner set the rules for many runs: which models and skills are allowed, how much a run may spend, what an agent may do, how findings are judged and which fix policy applies. The runner fetches a signed bundle, checks the signature offline against a public key you pin, and applies it before a scan or a fix does anything.

It needs the `policy-distribution` entitlement (a license from [0.security/enterprise](https://0.security/enterprise/)). The server that signs and serves the bundle is part of the enterprise edition; the format and the HTTP contract are in the [design note](https://github.com/0sec-labs/0security/blob/main/docs/design/central-policy.md).

## What it does and does not bind

It is enforced for runs that fetch the policy with credentials: CI runners and managed machines that you configure. A person running the free CLI without `ZERO_POLICY_URL` is not bound, and this client cannot change that. Set the variables where the user cannot unset them (CI secrets, a runner image, a managed profile), and check `0security policy status --json` or the audit log in your pipeline when you need proof that a run was bound.

## Set it up on a runner

```bash
export ZERO_POLICY_URL=https://policy.example.com/v1/policy
export ZERO_POLICY_TOKEN=...                          # from your CI secrets
export ZERO_POLICY_KEY_FILE=/etc/0/policy-signer.pub  # absolute path, outside every repository
export ZERO_POLICY_REPOSITORY=example/api             # for per-repository rules; optional in CI, see below
export ZERO_POLICY_BUSINESS_UNIT=payments
0security policy refresh
0security scan . --diff origin/main --fail-on high    # the policy is applied first
```

`ZERO_POLICY_KEY` takes the key itself (PEM, or 32 raw bytes in base64 or hex); `ZERO_POLICY_KEY_FILE` takes a file. They follow the same rules as the [fix policy bundle keys](/policy-bundles/#keys): a key file inside a repository is refused. With no key, nothing is applied and the run stops. For a machine with no network, `ZERO_POLICY_FILE` points at a bundle file instead of a URL.

The Bitbucket pipe, the Jenkins library and the CI recipes run `0security scan`, so setting these variables on the runner is all they need.

## Which commands are bound

`0security scan`, `0security findings fix` and each fix of `0security findings burndown`. Nothing else is: `redteam`, `probe`, `eval`, `threads`, `sentinels`, `sbom`, `threat-model` and the interactive agent run without the policy, even on a configured runner. A bound run also needs a current license. If the license is missing, or expired past its grace period (read-only), the run stops with the license message (fail closed); unset the variables to run without a central policy.

## Which repository a run belongs to

Per-repository rules use the repository name. It comes from `ZERO_POLICY_REPOSITORY`, then from the CI platform's own variables (GitHub, GitLab, Bitbucket, Azure Pipelines, CircleCI, Jenkins), and only last from the git remote of the scanned folder, which the repository's own git configuration controls. The identity is only as trustworthy as the runner's environment: outside CI, set `ZERO_POLICY_REPOSITORY`. On GitLab the full path is used, so `group/**` matches `group/sub/name`. A run whose repository is unknown gets the policy's `defaults` only; a policy can set `unknownRepository: "deny"` to stop such runs instead, which is the setting to use when scoped rules must always apply.

## What the policy can set

Models allowed and a default, provider and key sources, skills and packs, budgets and time limits, agent limits (network scope, exploitation allowed, an approval step, a kill switch), the least strict `--fail-on`, whether repository scanner ignore files and out-of-scope suppression are allowed, and a fix policy. A policy can cover everything (`defaults`) and be narrowed by repository pattern or business unit (`scopes`).

## Local settings can only tighten

For every key the policy sets, a run may ask for something stricter and keeps it. A looser request is refused: the central value is used and an audit event is written. A model or skill that is not allowed, a forbidden action or a kill switch stops the run with a message that names the rule.

| You pass | Policy says | Result |
|---|---|---|
| `--budget 50` | `maxScanUsd: 5` | Refused, budget 5 |
| `--budget 2` | `maxScanUsd: 5` | Kept (tightened) |
| `--fail-on critical` | `failOn: high` | Refused, `high` |
| `--model gpt-6` | `allowed: ["claude-*"]`, default set | Refused, the default is used |
| `--poc-image ...` | `exploitationAllowed: false` | Run stops |

A scan tier map cannot raise a restricted value either. `exploitationAllowed: false` and `network: "none"` check the flags and settings listed above (`--poc-image`, `--target-url`, `--sandbox-network` and the like); they do not limit what a command that a model runs may do. The time limit cap applies to `scan` and `findings fix`. For the fix policy, central rules and forbidden patterns apply in addition to your own, and a central list of approved libraries replaces a local one.

## When the endpoint is unreachable

`ZERO_POLICY_OFFLINE=fail-closed` (the default) stops the run. `last-known-good` uses the cached bundle until the bundle's own expiry, and optionally until `ZERO_POLICY_MAX_STALE_HOURS` after the last contact. The cache is verified again every time. A bad signature, a different key, an expired bundle, a version older than one already applied, or a refusal from the server (401, 403, 404) always stops the run and never uses the cache. `ZERO_POLICY_PIN_VERSION=N` accepts only that exact version.

The version floor (the last version applied, one number across all signing keys) is kept in `~/.0/policy-bundle-state.json`, so a replayed older bundle is refused even offline. It is local state: a process running as the same user can delete the file, and an ephemeral CI runner starts without it. A run that finds the file missing after a policy was applied says so (audit event `policy.floor_missing`, a warning, and `policy status` shows the floor as missing). Without more, a replayed bundle is then bounded only by its own expiry. Set `ZERO_POLICY_MIN_VERSION` (or `--min-version`) in the runner configuration to hold a floor that does not depend on local state.

To rotate the signing key, pin both keys, have the server continue the version numbers with the new key, and remove the old key once every runner has the new bundle. Because the floor is shared, a bundle from the old key cannot be replayed afterwards.

## Status

```bash
0security policy status          # offline
0security policy status --json
0security policy refresh         # fetch now, same checks
```

Status shows the source, the version, the signature check, issue and expiry times, the rollback floor, the matched scopes, and what the last run applied, tightened, refused or was blocked by. It exits 1 when a configured policy cannot be used.

## Audit events

The local audit log (`0security config get audit`) records `policy.applied`, `policy.override_refused` (key, central value, local value), `policy.run_blocked` and `policy.fetch_failed`. The token is never written. [Data flow](/data-flow/) lists the single request a fetch makes: one GET with your token, nothing about the code or the repository.
