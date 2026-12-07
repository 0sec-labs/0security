---
title: Dependency audit
description: Check the packages your project uses for known advisories, malicious packages, license problems and newer versions, with an SBOM.
---

Build a software bill of materials (SBOM) from your lockfiles, then run checks on it. No check needs a model key.

## Generate an SBOM

```bash
0security sbom generate . -o sbom.cdx.json
```

The default generator reads lockfiles as text (npm, pnpm, yarn, Cargo, Go, Python, Ruby, PHP, .NET, Maven, Gradle, Dart, Elixir). It runs nothing and makes no network request. The output is sorted CycloneDX 1.6, so the same lockfiles give the same file.

- `--format spdx` writes SPDX 2.3 JSON (built-in generator only).
- `--generator syft` or `trivy` with `--image <reference-or-archive>` describes a container image.
- `--ai` also lists model files, datasets, hosted model ids and MCP servers as an ML-BOM.

See [sbom generate](/commands/#sbom-generate) for every option. The SBOM lists what it could not resolve, such as a version range or a parent POM outside the repository, and `sbom check` prints that count.

### Resolve Maven and Gradle dependencies

From a report you already made (no build, no network):

```bash
0security sbom generate . --resolve-from tree.txt -o sbom.cdx.json
```

Or run your own `mvn` or `gradle`:

```bash
0security sbom generate . --resolve --allow-build-tools -o sbom.cdx.json
```

`--resolve` runs the project's build scripts and downloads from the repositories the build names, so it asks first. `--resolve-offline` uses cached artifacts only; `--maven-settings` and `--gradle-init-script` pass your mirror and proxy.

## Check for advisories and malicious packages

```bash
0security sbom check sbom.cdx.json
```

Components are looked up by package URL in the public OSV database (`api.osv.dev`). Each advisory shows its severity and lowest fixing version. A record with an id starting `MAL-` is shown as critical; 0 does not analyze package contents.

Exit code 1 means an advisory was found, 2 a usage error. Add `--format sarif -o deps.sarif` for a file that [findings import](/findings/#import-findings-from-another-scanner) accepts, or `--format json` for scripts.

`--registry` also checks npm and PyPI packages on their public registries for invented or planted names, and sends package names there (see Network use). With it:

- `--new-days <days>`: a package first published fewer days ago is new (default 30).
- `--private <name>`: skip a name or `@scope/*`; repeat or separate with commas.
- `--fail-on <severity>`: exit 1 at or above this registry severity.

## Check an SBOM from another tool

```bash
0security sbom check other-tool.cdx.json
```

`sbom check` reads any CycloneDX JSON file with a `components` array. Each component needs a `purl` that includes the version, such as `pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1`. Components without one are skipped silently, and the command errors if none has one, so check that the `resolved` count matches. SPDX files are not read.

## List packages with a newer version

```bash
0security sbom check sbom.cdx.json --outdated
```

Covers npm, PyPI, Cargo, Go, NuGet, Maven and RubyGems, at most 200 components, runtime dependencies first. A newer version never changes the exit code.

## Check licenses

```bash
0security sbom licenses . --preset no-copyleft
0security sbom licenses sbom.cdx.json --deny 'GPL-*,AGPL-*' --format sarif > licenses.sarif
```

The argument is an SBOM or a folder.

| Option | Effect |
| --- | --- |
| `--preset <name>` | Start from a preset. |
| `--policy <file>` | JSON or YAML with allow and deny lists and per-package exceptions. |
| `--allow` / `--deny <ids>` | Comma lists of SPDX ids; a trailing `*` matches a family. With `--allow`, a license not listed is not allowed. |
| `--unknown warn\|fail\|allow` | What to do with a component with no license (default `warn`). |
| `--exclude-dev` | Skip development-only components. |
| `--resolve` | Look up missing licenses at `api.deps.dev`. This sends package names and versions. |
| `--resolve-limit <n>` | With `--resolve`, look up at most this many components (default 2000, 1 to 20000). |

The output is not legal advice.

## Is the vulnerable library used?

```bash
0security sbom check sbom.cdx.json --usage .
```

`--usage <folder>` reads your Java, Kotlin, Scala and Groovy source as text and labels each Maven advisory:

| Label | Meaning |
| --- | --- |
| `imported` | Application code imports a package of the component. |
| `symbol-imported` | Application code imports, or writes out in full, a class the advisory lists as vulnerable. |
| `test-only` | Only test code imports the component. |
| `not-imported` | No import found. Transitive or reflection use is not ruled out. |
| `unknown` | The scan did not cover all source, so 0 makes no statement. |

Each label lists up to 10 files and lines in JSON and SARIF (text output shows 3). JSON output has a `usage` field per advisory and SARIF results a `usage` property. Advisories for other ecosystems get no label.

A label is evidence, not a verdict: an import does not show that a vulnerable method runs, and no label changes a severity. Most OSV Maven records list no vulnerable classes, so `symbol-imported` is rare; wildcard imports and reflection are missed.

To leave `not-imported` advisories out of the exit code (they are still listed), add `--ignore-not-imported`. Malicious packages and `unknown` advisories always count.

The scan has limits on depth, files, bytes and folder entries. It skips oversize files, unreadable folders and symbolic links, and does not read build output, vendored and tool folders (`build`, `target`, `out`, `dist`, `vendor`, `node_modules`, `.git` and similar); one that holds a source file counts as not scanned. Hidden folders are read. A line over 4000 characters is not searched when the advisory lists vulnerable classes, and counts as a limit. When a limit is reached or anything is skipped, the output says so (for example `Scan limit reached: 20 files not scanned.`) and every would-be `not-imported` advisory becomes `unknown`, as does one listing more vulnerable symbols than 0 searches.

The scan runs nothing and sends nothing; only the OSV lookup goes out.

To list every import without checking advisories:

```bash
0security sbom java-usage sbom.cdx.json .
```

For a model-based estimate, see the experimental `dependency-reachability` skill under [Dependencies](/findings/#dependencies).

## Fix and track results

```bash
0security findings import deps.sarif
0security findings fix 3f2a --test "npm test"
```

The fix raises the package to the lowest fixed version. See [Fix a finding](/findings/#fix-a-finding).

## Run it on a schedule

Use the Action's `sbom` mode ([SBOM mode](/ci/#sbom-mode)), or run the commands above in any scheduled job ([example](/ci/#keep-an-sbom-and-check-it-for-advisories)).

## Network use

| Command | Destination | What is sent |
| --- | --- | --- |
| `sbom generate` | None | Nothing. |
| `sbom generate --resolve` | Repositories your build names | Whatever your `mvn` or `gradle` sends. |
| `sbom generate --image` | Set by syft or trivy | Whatever that tool sends to pull the image. |
| `sbom check` | `api.osv.dev` | Package URLs. |
| `sbom check --outdated` | `api.deps.dev` | Package names. |
| `sbom check --registry` | `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` | Package names. |
| `sbom licenses --resolve` | `api.deps.dev` | Names and versions of components with no license. |
| `findings evidence --check-advisories` | `api.osv.dev` | Package URLs. |
| `sbom check --usage`, `sbom java-usage`, `sbom licenses` without `--resolve` | None | Nothing. |

See [Data flow](/data-flow/) for every destination.

## What a dependency audit does not do

- It reads lockfiles and manifests, so it misses vendored code and system packages unless you use syft or trivy.
- It does not show that a vulnerable function is called ([details](#is-the-vulnerable-library-used)). A clean result is not proof of safety.
- It does not check private registries or advisories OSV does not list.
- Model files are a separate check. See [AI security](/ai-security/).
