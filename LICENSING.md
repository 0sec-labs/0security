# Licensing

Everything in this repository is available under MIT OR Apache-2.0, at your option.

The paid enterprise features are not in this repository. They live in a separate, closed-source package that is built into the enterprise edition of 0security (a separate image and build) and unlocked by a license key. Customers of the enterprise edition get it under a commercial agreement. To get it, see https://0.security/enterprise/.

## What is open and what is not

| Part | License | What you can do |
| --- | --- | --- |
| Core: CLI, engine, Foxguard static analyzer (`crates/foxguard`), web console, GitHub Action, SBOM, evidence, the verifiers `audit-verify` and `evidence verify`, OIDC | MIT OR Apache-2.0 | Use, change and redistribute, in production too. |
| The `enterprise/` folder: the offline license check, the free roles, the feature registry and the shared license test vectors, plus stub files at the places where the enterprise edition plugs in | MIT OR Apache-2.0 | Use, change and redistribute. The stubs say "enterprise edition required" when called. |
| The enterprise edition: shared findings server, SCIM, SAML, signed evidence, audit chain export and retention, high availability, and the hosted services | Commercial license (closed source) | Needs a license key and an agreement. |

The license check itself is open on purpose: a buyer can read exactly what a key unlocks. The paid code it unlocks is not in this repository.

An earlier version of this repository published the enterprise code as source-available in `enterprise/`. That code remains visible in the git history and in older releases under the license it was published with; this repository no longer contains it or accepts changes to it.

Features already in the open core will not move into the enterprise edition. The features that have shipped free in a release are listed in [scripts/released-free-features.json](scripts/released-free-features.json). A check in CI (`scripts/check-enterprise-boundary.mjs`) fails the build if the code of any listed feature calls a license gate.

- [LICENSE-MIT](LICENSE-MIT)
- [LICENSE-APACHE](LICENSE-APACHE)
- [crates/foxguard/LICENSE-MIT](crates/foxguard/LICENSE-MIT) and [crates/foxguard/LICENSE-APACHE](crates/foxguard/LICENSE-APACHE) (the imported Foxguard engine, same MIT OR Apache-2.0 terms, original copyright notice kept)

To get a key, see https://0.security/enterprise/.
