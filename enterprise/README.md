# enterprise/

This folder holds the paid features of 0security. The source is public so you can read it. Running it in production needs a license key.

The rest of the repository is open source under MIT OR Apache-2.0 and needs no key. See [LICENSE-MIT](../LICENSE-MIT) and [LICENSE-APACHE](../LICENSE-APACHE).

The features that have shipped free in a release and are listed in [scripts/released-free-features.json](../scripts/released-free-features.json), stay free: a check in CI (`scripts/check-enterprise-boundary.mjs`) fails the build if the code of any listed feature calls a license gate. That list is the contract: what is on it stays free, and a feature leaves it only in a change that says so in the [changelog](../docs/CHANGELOG.md). Two moves are recorded there. Audit export and the SIEM push (free since v0.43) are not on the list and are now paid. The Bitbucket pull request review trigger and Bitbucket fix pull requests (free since v0.45.0 and v0.46.0, through v0.47.0) are now the paid `bitbucket-native` feature. Releases already published keep the license they were published under. The Bitbucket Pipelines template, `0 scan` in Bitbucket Pipelines and Code Insights upload from CI are still on the list and stay free.

## What is here

- The license check: a signed key, verified offline with a public key. It never contacts a server.
- The list of paid features, with what each gates, which component honours it and which limits it accepts: [FEATURES.md](FEATURES.md). Names a build does not know are ignored, so a newer key still works on an older build.
- Shared-database storage for running several server replicas (`ha`), in `src/ha/`. It needs a PostgreSQL database that you run. See [High availability design](../docs/design/ha-server.md).
- The license gate for the native Bitbucket integration (`bitbucket-native`), in `src/bitbucket/`: the pull request review trigger and fix pull requests on Bitbucket. Unlicensed, they refuse with a message that names the feature and the enterprise page. The Bitbucket Pipe, `0 scan` and Code Insights upload from CI never call it.
- The license gates for audit export with chain proof (`audit-chain`) and audit retention (`retention`), in `src/audit/`. The hash chain, the proof file format and the offline `audit-verify` stay free in the open engine and never need a key. Export with proof is a read and keeps working after a license expires; pruning stops.
- The license gates for the plain audit export (`audit-export`: NDJSON, CEF, syslog) and the SIEM push (`siem-push`: `ZERO_AUDIT_SINK_URL`), also in `src/audit/`. Without a key the export command refuses with a message and the server starts without the push; the local audit log and `audit-verify` stay free. The export keeps working after a license expires; the push stops after the 30 days of grace.
- The durable SIEM push (`siem-push`, `ZERO_SIEM_CONFIG`) in `src/siem/`: an on-disk queue fed from the audit log, a worker per sink (Splunk HEC, Microsoft Sentinel, Datadog, Elastic, webhook) with backoff and at-least-once delivery, a chain-proof header per batch, health and backfill. The queue table and the audit log reads are open engine code that the CLI passes in; the license is checked here before every poll.
- SAML 2.0 sign-in for the team workspace (`saml`), in `src/saml/`. It uses the node-saml library for XML signatures and adds the SAML profile checks. See [SAML sign-in](../docs/src/content/docs/server-mode.md).
- Tools to create a signing keypair and to issue a key.
- **The free roles** (`src/rbac/`): the built-in roles, permissions and route rules the open team console uses. Whether finer roles are allowed, and whether the team server may hold more than the free 5 accounts, is decided by the `rbac` license gate in open code. With an `rbac` key, how many accounts it may hold is the key's `seats` (`teamSeats` in `src/license.ts`, also open code); the free number is the constant `FREE_TEAM_SEATS`. The free tier is up to 5 accounts; the gate only refuses new accounts and never touches existing ones.

## Use it

Set one of these in the environment of the process that runs 0security:

```bash
export ZERO_LICENSE="<your key>"
export ZERO_LICENSE_FILE=/path/to/license.txt
```

Check what the key unlocks:

```bash
0security config get license
```

A key is read only from the environment or from the file that ZERO_LICENSE_FILE names. A repository or project file cannot supply one.

A trial key reads `License: trial, N days left`. It carries every feature for 30 days and follows the same expiry rules as any other key.

## When a key expires

Paid features keep working for 30 days with a warning. After that, paid writes stop. Reading, exporting and verifying your data keeps working, and the server always starts.

## Rules

Read [LICENSE](LICENSE). You can view and modify the code, and use it freely for development and testing. Production use needs a valid key. You cannot redistribute it, offer it as a service or remove the key check.

We do not accept outside pull requests for this folder.

## Develop

```bash
cd enterprise
npx vitest run
```

Every source file starts with a one-line header that points to `enterprise/LICENSE`. `node scripts/check-enterprise-boundary.mjs` enforces that, and keeps code outside this folder from importing it.
