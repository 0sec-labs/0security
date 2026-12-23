---
title: Central policy for runners
description: Verify and apply a signed policy across CI runners and managed machines.
---

Pin a public key for offline verification. Requires `policy-distribution` ([0.security/enterprise](https://0.security/enterprise/)). See the [design note](https://github.com/0sec-labs/0security/blob/main/docs/design/central-policy.md).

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

- Supply `ZERO_POLICY_KEY` as PEM, base64 or hex (32 bytes). Missing keys and repository key files fail ([key rules](/policy-bundles/#keys)).
- Offline machines: `ZERO_POLICY_FILE` points at a bundle file instead of a URL.
- Unset the variables to run without a policy.

## What is bound

The policy applies to `0security scan`, `0security findings fix` and each fix in `0security findings burndown`.

It doesn’t cover `redteam`, `probe`, `eval`, `threads`, `sentinels`, `sbom`, `threat-model` or the interactive agent.

Protect runner variables against removal. Bound runs require a valid license.

## What the policy sets

Use `defaults` for all runs and `scopes` for repository or business-unit restrictions. Set models, keys, skills, budgets, agent permissions, approval rules, `--fail-on`, suppression and fix policies.

Set `ZERO_POLICY_REPOSITORY` outside CI. Otherwise 0 uses CI variables, then the repository-controlled git remote. Unknown repositories use `defaults` unless `unknownRepository: "deny"`.

## Local settings can only tighten

Looser settings log `policy.override_refused`. Forbidden actions, disallowed models or skills and kill switches block runs.

| You pass | Policy says | Result |
|---|---|---|
| `--budget 50` | `maxScanUsd: 5` | Refused, budget 5 |
| `--budget 2` | `maxScanUsd: 5` | Kept |
| `--fail-on critical` | `failOn: high` | Refused, `high` |
| `--poc-image ...` | `exploitationAllowed: false` | Run stops |

- `exploitationAllowed: false` and `network: "none"` check flags and settings (`--poc-image`, `--target-url`, `--sandbox-network`), not what a command run by a model may do.
- Fix policy: central rules and forbidden patterns add to yours; a central approved-library list replaces a local one.

## When the endpoint is unreachable

`ZERO_POLICY_OFFLINE=fail-closed` stops runs. `last-known-good` rechecks cached policy until expiry or `ZERO_POLICY_MAX_STALE_HOURS`.

Invalid signatures, key changes, expired or older bundles and HTTP 401/403/404 block fallback. Pin with `ZERO_POLICY_PIN_VERSION=N`.

`~/.0/policy-bundle-state.json` prevents rollback. Missing state logs `policy.floor_missing`. Set `ZERO_POLICY_MIN_VERSION` or `--min-version` on ephemeral runners.

During rotation, pin both keys and continue versioning. Retire the old key after rollout.

## Status and audit

```bash
0security policy status [--json]   # offline: source, version, signature, expiry, floor, scopes, last run
0security policy refresh           # fetch now, same checks
0security config get audit         # policy.* events
```

Unusable policies return exit 1. Fetches send only the token, which logs omit ([Data flow](/data-flow/)).
