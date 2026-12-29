---
title: Dependency audit
description: Check an SBOM for advisories, malicious packages, license issues and updates.
---

Run these checks without a model key. See the [CLI reference](/commands/#sbom) for flags.

## Generate an SBOM

```bash
0security sbom generate . -o sbom.cdx.json
```

[Generate CycloneDX 1.6](/commands/#sbom-generate) offline from lockfiles. Use `--format spdx` for SPDX 2.3 JSON. Container images require installed Syft or Trivy.

For Maven or Gradle, start with an existing dependency report.

```bash
0security sbom generate . --resolve-from tree.txt -o sbom.cdx.json
```

:::caution[Use trusted builds]
`--resolve` runs project scripts and may download dependencies. Confirm interactively or pass `--allow-build-tools` in CI.
:::

```bash
0security sbom generate . --resolve --allow-build-tools -o sbom.cdx.json
```

[Resolve Maven or Gradle dependencies](/commands/#resolve-maven-and-gradle-dependencies) from the cache with `--resolve-offline`.

## Check for advisories and malicious packages

```bash
0security sbom check sbom.cdx.json
```

Check OSV severity and earliest fix. Git dependencies from Dart or Elixir lockfiles appear in the SBOM at their locked revision. The advisory check reports how many of these it skipped because a Git revision does not identify a registry release. Advisories exit 1, usage errors 2. Export with `--format sarif -o deps.sarif` for [findings import](/finding-reports/#import-findings-from-another-scanner).

:::caution[Malicious packages]
The check marks `MAL-` records as critical. Remove the package and treat any machine or pipeline that installed it as compromised.
:::

To check [invented or look-alike package names](https://arxiv.org/abs/2406.10279), use [`--registry`](/commands/#sbom-check). It sends package names to npm and PyPI.

## Check an SBOM from another tool

```bash
0security sbom check other-tool.cdx.json
```

Use CycloneDX JSON. Check `resolved` for coverage. Components without versioned `purl` values are skipped.

## List packages with a newer version

```bash
0security sbom check sbom.cdx.json --outdated
```

Check up to 200 components, runtime first. Update notices leave exit codes unchanged.

## Check licenses

```bash
0security sbom licenses . --preset no-copyleft
0security sbom licenses sbom.cdx.json --deny 'GPL-*,AGPL-*' --format sarif > licenses.sarif
```

Use [license policies](/commands/#sbom-licenses) with a folder or SBOM. Missing licenses warn by default. Seek legal advice for compliance decisions.

## Is the vulnerable library used?

```bash
0security sbom check sbom.cdx.json --usage .
```

Check Maven imports in Java, Kotlin, Scala or Groovy, and npm imports in JavaScript or TypeScript, including Vue, Svelte, Astro and MDX files. Results can miss wildcard imports, reflection and computed `require()` calls. Review coverage warnings.

npm aliases follow the importing workspace’s `package.json` and its referenced catalog. An unresolved catalog lookup makes missing import evidence inconclusive. Most npm packages in a lockfile are used through another package, so `not-imported` is common there and doesn't mean a package is unused.

`--ignore-not-imported` applies to Maven advisories only. It never excludes malicious packages or unknown usage from exit codes.

Inspect [imports](/commands/#sbom-java-usage) and [dependency paths](/commands/#sbom-reachability) offline. Neither proves vulnerable code is reachable.

## Fix and track results

```bash
0security findings import deps.sarif
0security findings fix 3f2a --test "npm test"
```

[Fixes](/finding-fixes/#fix-a-finding) use the earliest patched version. If none exists, check the advisory. No pull request opens.

[Verify Java fixes](/java-verification/) · [Schedule checks](/ci/#sbom-mode)

## Network use

| Command | Destination | Sent |
| --- | --- | --- |
| `sbom check` | `api.osv.dev` | Package URLs |
| `sbom check --outdated` | `api.deps.dev` | Package names |
| `sbom check --registry` | `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` | Package names |
| `sbom licenses --resolve` | `api.deps.dev` | Names and versions |
| `sbom generate --resolve`, `--image` | What your build tool or syft/trivy contacts | Whatever that tool sends |

See [Data flow](/data-flow/).

## Limits

- Misses vendored code and system packages unless you use syft or trivy.
- Skips private registries and advisories OSV lacks. A clean result is not proof of safety.
- Model files are a separate check: [AI Security](/ai-security/).
