# enterprise/

This folder is the seam between the open build and the paid enterprise edition of 0security. Everything in it is MIT OR Apache-2.0. The paid code is not here: it lives in a closed repository and is copied over this folder when the enterprise edition is built.

## What is here

- **The license check** (`src/license.ts`): a signed key, verified offline with a public key. It never contacts a server. It reads a key only from `ZERO_LICENSE` or from the file `ZERO_LICENSE_FILE` names; a repository or project file cannot supply one.
- **The feature registry** ([FEATURES.md](FEATURES.md), `tools/feature-registry.mjs`): every entitlement name a key can carry, what it gates, which component honours it and which limits it accepts. Names a build does not know are ignored, so a newer key still works on an older build.
- **The shared test vectors** (`test-vectors/license-vectors.json`): the contract that every verifier implementation, here and in the closed repository, must pass.
- **The free roles** (`src/rbac/`): the built-in roles, permissions and route rules the open team console uses. Whether finer roles are allowed, and whether the team server may hold more than one account, is decided by the `rbac` license gate in open code. With an `rbac` key, how many accounts it may hold is the key's `seats` (`teamSeats` in `src/license.ts`, also open code); the free number is the constant `FREE_TEAM_SEATS`. The free tier is one account (the owner); the gate only refuses new accounts and never touches existing ones.
- **Stubs** at the places where the enterprise edition plugs in: `src/saml/`, `src/scim/`, `src/ha/`, `src/audit/chain.ts`, `src/evidence-signing.ts`, `src/findings-server.ts`. Each one has the same exports as the real implementation and throws "enterprise edition required" when called.
- `src/edition.ts`: says whether this build contains the enterprise edition (`EDITION_INCLUDED`) and which license features the edition implements (`EDITION_FEATURES`). In the open build those features are unavailable even with a valid key, because there is nothing here for the key to unlock.

## How the enterprise edition is built

The closed repository holds the real files at the same paths. Its build checks out this repository, copies its package over this folder (stubs are overwritten, `src/edition.ts` is replaced with `EDITION_INCLUDED = true`), installs, builds, runs the tests and bundles the enterprise image. There is no plugin loading at run time and no hook protocol. The rule that keeps this honest is `scripts/check-enterprise-boundary.mjs`: it fails if real paid code, a proprietary license or a dependency of the paid code lands in this folder.

## Check what a key unlocks

```bash
export ZERO_LICENSE="<your key>"
0security config get license
```

A trial key reads `License: trial, N days left`. It carries every feature for 30 days and follows the same expiry rules as any other key.

## When a key expires

Paid features keep working for 30 days with a warning. After that, paid writes stop. Reading, exporting and verifying your data keeps working, and the server always starts.

## History

Until November 2026 this folder published the paid code as source-available under the 0security Enterprise License. That code remains in the git history and in older releases under the license it was published with. New work on it happens in the closed repository. See [LICENSING.md](../LICENSING.md).
