---
title: Central policy for runners
description: Apply one signed policy to every CI runner and managed machine, verified offline against a key you pin, with a clear status command and an audit trail.
---

One signed policy for many runs, applied before a scan or fix starts and verified offline against a key you pin. Needs the `policy-distribution` entitlement ([0.security/enterprise](https://0.security/enterprise/)). Format and HTTP contract: [design note](https://github.com/0sec-labs/0security/blob/main/docs/design/central-policy.md).

## Set it up on a runner

```bash
export ZERO_POLICY_URL=https://policy.example.com/v1/policy
export ZERO_POLICY_TOKEN=...                          # from your CI secrets
export ZERO_POLICY_KEY_FILE=/etc/0/policy-signer.pub  # absolute path, outside every repository
export ZERO_POLICY_REPOSITORY=example/api             # optional in CI
export ZERO_POLICY_BUSINESS_UNIT=payments
0security policy refresh
0security scan . --diff origin/main --fail-on high    # the policy is applied first
```

- `ZERO_POLICY_KEY` takes the key itself (PEM, or 32 raw bytes in base64 or hex). A key file inside a repository is refused ([key rules](/policy-bundles/#keys)). With no key the run stops.
- Offline machines: `ZERO_POLICY_FILE` points at a bundle file instead of a URL.
- Unset the variables to run without a policy.

## What is bound

`0security scan`, `0security findings fix` and each fix of `0security findings burndown`. Not bound: `redteam`, `probe`, `eval`, `threads`, `sentinels`, `sbom`, `threat-model` and the interactive agent.

Anyone running the CLI without `ZERO_POLICY_URL` is not bound, so set the variables where users cannot unset them (CI secrets, runner image, managed profile). A bound run needs a current license; a missing or expired one stops the run.

## What the policy sets

Allowed models and a default, key sources, skills and packs, budgets and time limits, agent limits (network scope, exploitation, approval step, kill switch), the least strict `--fail-on`, whether repository ignore files and out-of-scope suppression are allowed, and a fix policy. `defaults` applies to every run; `scopes` narrow by repository pattern or business unit.

The repository is taken from `ZERO_POLICY_REPOSITORY`, then the CI platform's variables, then the scanned folder's git remote (which the repository's own git config controls). Outside CI, set `ZERO_POLICY_REPOSITORY`. An unknown repository gets only `defaults`; `unknownRepository: "deny"` stops it.

## Local settings can only tighten

A looser request is refused: the central value is used and a `policy.override_refused` event is written. A disallowed model or skill, forbidden action or kill switch stops the run and names the rule.

| You pass | Policy says | Result |
|---|---|---|
| `--budget 50` | `maxScanUsd: 5` | Refused, budget 5 |
| `--budget 2` | `maxScanUsd: 5` | Kept |
| `--fail-on critical` | `failOn: high` | Refused, `high` |
| `--poc-image ...` | `exploitationAllowed: false` | Run stops |

- `exploitationAllowed: false` and `network: "none"` check flags and settings (`--poc-image`, `--target-url`, `--sandbox-network`), not what a command run by a model may do.
- Fix policy: central rules and forbidden patterns add to yours; a central approved-library list replaces a local one.

## When the endpoint is unreachable

`ZERO_POLICY_OFFLINE=fail-closed` (default) stops the run. `last-known-good` uses the re-verified cache until its expiry, or until `ZERO_POLICY_MAX_STALE_HOURS` after the last contact.

Never uses the cache: a bad signature, a different key, an expired bundle, an older version than one already applied, or a 401, 403 or 404. `ZERO_POLICY_PIN_VERSION=N` accepts only that version.

The last applied version is stored in `~/.0/policy-bundle-state.json`, so a replayed older bundle is refused even offline. A same-user process can delete it and an ephemeral CI runner starts without it; then the run warns, logs `policy.floor_missing`, and only the bundle's expiry bounds a replay. For a floor independent of local state, set `ZERO_POLICY_MIN_VERSION` (or `--min-version`).

Rotate the signing key: pin both keys, continue version numbers with the new key, and remove the old key once every runner has the new bundle.

## Status and audit

```bash
0security policy status [--json]   # offline: source, version, signature, expiry, floor, scopes, last run
0security policy refresh           # fetch now, same checks
0security config get audit         # policy.* events
```

`policy status` exits 1 when a configured policy cannot be used. Audit events: `policy.applied`, `policy.override_refused`, `policy.run_blocked`, `policy.fetch_failed`, `policy.floor_missing`. The token is never written. A fetch is one GET with your token and nothing about your repository or its contents ([Data flow](/data-flow/)).
