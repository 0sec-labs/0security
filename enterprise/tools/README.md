# License tools

Offline tools for issuing and revoking 0security enterprise licenses. They open no network connection. The private key is read only from a file path given on the command line, never from the environment, and is never printed.

| Tool | Purpose |
|---|---|
| `generate-keypair.mjs <private-key-file>` | Create an Ed25519 signing keypair (private PEM, mode 0600, and a base64 public key). |
| `issue-license.mjs` | Sign a v2 token from a customer file, or a trial key with `--trial`. Every new token is bound to an organisation or hub tenant; v1 tokens are no longer issued. |
| `sign-revocations.mjs` | Sign a revocation list, or check one against a public key. |
| `sign-framework-pack.mjs` | Sign a framework pack (regulatory red-team presets), or check one against a public key. |

## Token formats

`payload.signature`, both base64url. The signature is Ed25519 over the exact payload bytes. The verifier is `enterprise/src/license.ts`; the contract is `enterprise/test-vectors/license-vectors.json`.

v2 payload: `v, id, customer, plan, seats, aud, entitlements, issuedAt, nbf, expires, kid, rid, tenant`.

- `aud` lists the components that may honour the token: `cli`, `hub`, `brain`, `runner`.
- `entitlements` maps a name to its limits, for example `{"saml": {}, "bb-managed": {"repos": 200}}`. Limits are whole numbers. Builds ignore names they do not know. The names and limit keys are listed in [FEATURES.md](../FEATURES.md).
- `rid` is the revocation id; it defaults to `id`.
- `tenant` binds the token to one organisation or hub tenant (the hub organisation id). The hub, and any component that knows its tenant, refuses a token bound to another one with `tenant-mismatch`, so one customer's key cannot be installed in another organisation. Every token issued since 2026-12-16 carries it and the tool refuses a customer file or trial without it. A token issued before then has no `tenant`: it stays valid until it expires, and the CLI, the hub and the runner show a warning (`binding: unbound`) until it is renewed with a bound token. Old verifiers ignore the field.
- v1 tokens (`features` instead of `entitlements`, no audience) are no longer issued, because they cannot carry the binding. Existing v1 tokens keep working in the CLI until they expire.
- Terms: monthly customers get 35 days, annual customers 400 days. Give `term` in the customer file, or an explicit `expires`.

Customer file:

```json
{ "customer": "Acme", "tenant": "<hub organisation id>", "plan": "team", "seats": 25, "aud": ["cli", "hub"],
  "entitlements": { "saml": {}, "bb-managed": { "repos": 200 } }, "term": "annual" }
```

`issue-license.mjs` checks every entitlement name and limit key against the registry (`feature-registry.mjs`) and stops with a clear error on anything else. Pass `--allow-unknown` to issue a name or key the registry does not list on purpose, for example one that a newer component will honour; older builds ignore it and list it in `unknownFeatures`.

Tokens carry no secrets. Anyone holding one can use it until it expires or is revoked, so send it over a private channel.

## Signing ceremony

The signing key lives on an offline machine (or in a hardware token), never on a laptop that browses, never in CI, never in this repository.

1. On the offline machine, check out a clean copy of this repository at a reviewed commit.
2. Write the customer file. A second person reads it against the order: customer, tenant (the organisation id from the order or the hub), plan, seats, audiences, entitlements, limits, term.
3. Run `issue-license.mjs --key <private-key-file> --customer-file acme.json`. Keep the token. Do not paste the key path or key anywhere else.
4. Check the token with `0security config get license` using `ZERO_LICENSE_FILE`.
5. Append `id`, `rid`, customer, plan, issuedAt, expires and the operator to the ledger kept outside this repository. The ledger is the only way to find a `rid` to revoke.
6. Carry the token (not the key) off the machine and send it to the customer.

Rotation: run `generate-keypair.mjs`, add the new public key under a new `kid` in `PRODUCTION_PUBLIC_KEYS`, ship a release, then issue under the new `kid`. A leaked token family is retired by removing its `kid` in a release.

### What the path guard does not cover

The tools run on an offline vendor machine. The attacker model is a bystander who can plant a file or link in a directory, not a process of the same user that races the filesystem while the tool runs. The guard checks the path, opens with `O_NOFOLLOW`, and verifies the opened file against the path. It does not close a window where a same-user process swaps a parent directory for a link between those steps, and `generate-keypair.mjs` and the ledger append share that limit. Do not run the tools while untrusted processes run as the same user, and keep the key directory mode 0700.

## Revocation

A token is valid until it expires. Online components (hub, brain, runner heartbeat) also fetch a signed revocation list and refuse a token whose `rid` is listed once the entry's `effective` time has passed, within 15 minutes of publication. The offline CLI cannot be revoked before expiry. That is why terms are short and why a leaked key is handled by `kid` rotation. Say this plainly to customers.

List payload: `{ "v": 1, "kind": "revocations", "kid", "seq", "issuedAt", "entries": [ { "rid", "effective" } ] }`, signed like a token. Rules for readers:

- Accept a list only when its signature verifies under a trusted `kid` and its `seq` is higher than the last one seen. Keep the last good list when a newer one fails to verify.
- Each list is complete: it replaces the previous one, so keep earlier entries when you publish the next list.
- A token is revoked when `now >= effective` for its `rid`. Set `effective` in the past to cut a token off at once.

```bash
node enterprise/tools/sign-revocations.mjs --key <private-key-file> --kid k2 --seq 3 \
  --entries revocations.json --revoke lic_ab12@2027-03-01T00:00:00Z > revocations.txt
node enterprise/tools/sign-revocations.mjs --verify revocations.txt --pub k2.pub.b64
```

## Trial keys

A trial key is a normal v2 token with every feature and three optional marker fields. Issuing is vendor only: run it on the signing machine, next to the private key. Never put a private key, a key path, a ledger or an issued customer token in this repository.

```bash
# New trial: 30 days, every feature in the registry
node enterprise/tools/issue-license.mjs --key <private-key-file> --trial --tenant <org id> --org "Example Org" > trial.token
# The one extension: +30 days, reason required
node enterprise/tools/issue-license.mjs --key <private-key-file> --trial --tenant <org id> --extend --org "Example Org" --reason "security review slipped" > trial.token
# Exception: a second trial or a second extension; the reason is written to the ledger
node enterprise/tools/issue-license.mjs --key <private-key-file> --trial --tenant <org id> --org "Example Org" --force --reason "<why>" > trial.token
```

`--tenant` is required: the organisation or hub tenant id the trial is bound to. The token goes to stdout; a one-screen summary (org, tenant, issued, expires, seats, features, ledger path) goes to stderr. The private key is never printed. Optional flags: `--seats <n>` (default 10), `--kid`, `--id`, `--issued`, `--operator <name>` (recorded in the ledger), `--ledger <file>`.

Payload of a trial key (v2, every other field as for any v2 token):

- `trial: true` marks it as a trial. `plan` is `trial` and `aud` lists every audience.
- `entitlements` lists every name in the registry. Names that take limits get explicit, modest ones (`ha.nodes` 2, `repos` 25, `runsPerMonth` 200, `ticketSyncsPerMonth` 100, `seats` 10, brain call and body limits); see `TRIAL_LIMITS` in `trial-lib.mjs`.
- `expires` is `issuedAt` plus 30 days.
- `org` (optional) names the organisation the key is for. The offline verifier only displays it; it is the ledger key for the rules below (case and extra spaces are ignored).
- `trialExtension` (`{ "reason": "<text>", "at": "<iso time>" }`) is present on the one extended key and records why.

The ledger: `trial-ledger.jsonl` next to the private key, or the path in `--ledger` or `ZERO_TRIAL_LEDGER`. It is append-only JSON Lines, mode 0600, one line per issued trial token (kind, id, rid, org, tenant, issuedAt, expires, extension reason, force reason, operator). Back it up with the key. The tool refuses any ledger or `--key` path (and the keypair path of `generate-keypair.mjs`) inside this repository or any Git working copy of it, however it is spelled: links, dangling links, linked parent directories, `..` and case differences are resolved first. A key or ledger whose final component is a symbolic link is refused outright, and any path with a Windows drive prefix (`C:foo`, `C:\foo`), a UNC prefix or a backslash is refused on every platform: use an absolute POSIX path outside any working copy. The ledger and the new private key are opened without following links, then checked again: the opened file must be the one the path names (same device and inode) and the path must still be outside every working copy, or nothing is written. A line it cannot read stops issuing and leaves the file untouched; repair it by hand or restore the backup. An entry is written before the token is printed, so a token that is not in the ledger does not exist. A trial without `--org` is recorded but cannot be rate limited; always pass `--org`.

Rules the tool enforces from the ledger:

1. One trial per `org`, ever. A second `--trial --org` for the same org is refused.
2. `--extend --reason "<text>"` issues a replacement key for that org with `expires` 30 days after the latest `expires` in the ledger and a `trialExtension`. The reason and `--org` are required, and the org must have a trial in the ledger.
3. One extension per org. A second is refused. An extension whose new end would already be in the past is refused; issue a new trial with `--force` instead.
4. `--force` with `--reason` overrides rules 1 and 3. Without a reason it is refused. The reason is written to the ledger.
5. The tool reads the key only from the `--key` file.

Procedure: follow the signing ceremony above with the trial command in place of the customer-file command, then check the token with `ZERO_LICENSE_FILE=<token file> 0security config get license`. A fresh key reads `License: trial, 30 days left`.

Compatibility: the verifier ignores payload fields it does not know, the same rule as for unknown entitlement names (see [FEATURES.md](../FEATURES.md)). A build from before trial keys verifies the token and grants its features; it just does not show the trial banner. The vectors file has trial cases (valid, last day, grace, past grace, extended, unknown trial fields) that regenerate with `node enterprise/test-vectors/generate.mjs`.

## Framework packs

A framework pack carries extra red-team framework presets, such as an organisation's own control lists, that are not in the open catalog. The FINMA, DORA and Swiss FADP presets are built in. This tool signs it with a license key, offline:

```bash
node enterprise/tools/sign-framework-pack.mjs regulatory-body.json --key <private-key-file> --kid k2 -o regulatory.0pack.json
node enterprise/tools/sign-framework-pack.mjs --verify regulatory.0pack.json --pub k2.pub.b64
```

Body: `{ "id", "version", "issued", "frameworks": [Framework, ...] }`, where Framework is `packages/engine/src/redteam/frameworks/types.ts`. Signed file: `{ "type": "0security.framework-pack", "v": 1, "payload": base64(body JSON), "keyid", "sig": base64(Ed25519 over the payload bytes) }`. A customer names the file in `ZERO_FRAMEWORK_PACKS`; the CLI loads it only when the license grants `framework-packs`, checks the signature against the compiled-in public keys and refuses a pack that redefines a built-in framework id. A pack is data, not code: it can only add control lists that map to the open catalog.

