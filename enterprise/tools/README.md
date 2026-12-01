# tools/

`feature-registry.mjs` exports the feature registry as plain data for scripts. `test-vectors/generate.mjs` uses it to write `test-vectors/license-vectors.json`.

The tools that issue and revoke licenses are not in this repository. They hold no secrets, but they only make sense with the private signing key, so they live in the closed repository next to it.

## Trial keys

A trial key is a normal v2 token with every feature and three optional marker fields. The issuing tool that mints it lives in the closed repository with the signing key; this repository holds the verifier, the status output and the test vectors that tool must satisfy. Issuing is vendor only. Never put a private key, a key path or an issued customer token in this repository, and keep the ledger outside it.

Payload of a trial key (v2, every other field as for any v2 token):

- `trial: true` marks it as a trial. `plan` is `trial`, `entitlements` lists every name in the registry with no limits, and `aud` lists every audience.
- `expires` is `issuedAt` plus 30 days.
- `org` (optional) names the organisation the key is for. The offline verifier only displays it; it is the ledger key for the rules below.
- `trialExtension` (`{ "reason": "<text>", "at": "<iso time>" }`) is present on the one extended key and records why.

Rules the issuing tool enforces from the ledger:

1. A second trial key for the same `org` while an earlier one is still inside its term is refused.
2. `--extend --reason "<text>"` issues a replacement for that org with `expires` 30 days after the previous `expires` and a `trialExtension`. A reason is required.
3. One extension per trial. A trial that already carries `trialExtension` is never extended again.
4. The tool refuses a `--key` path that is inside a Git working copy of this repository, and reads the key only from that file.

Procedure: follow the signing ceremony above with the trial command in place of `issue-license.mjs`, append the `id`, `rid`, `org`, term and any extension reason to the ledger, then check the token with `ZERO_LICENSE_FILE=<token file> 0security config get license`. A fresh key reads `License: trial, 30 days left`.

Compatibility: the verifier ignores payload fields it does not know, the same rule as for unknown entitlement names (see [FEATURES.md](../FEATURES.md)). A build from before trial keys verifies the token and grants its features; it just does not show the trial banner. The vectors file has trial cases (valid, last day, grace, past grace, extended, unknown trial fields) that regenerate with `node enterprise/test-vectors/generate.mjs`.
