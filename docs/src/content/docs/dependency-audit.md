---
title: Dependency audit
description: Check the packages your project uses for known advisories, malicious packages, license problems and newer versions, with an SBOM.
---

No check needs a model key. Flags: [CLI reference](/commands/#sbom).

## Generate an SBOM

```bash
0security sbom generate . -o sbom.cdx.json
```

Reads lockfiles as text (npm, pnpm, yarn, Cargo, Go, Python, Ruby, PHP, .NET, Maven, Gradle, Dart, Elixir), with no network request. Writes CycloneDX 1.6.

- `--format spdx`: SPDX 2.3 JSON.
- `--generator syft|cdxgen|trivy`: run that installed tool instead of the lockfile reader (exit 2 if it is missing). With `syft` or `trivy`, `--image <ref-or-archive>` describes a container image.
- `--name <name>`: the application name in the SBOM (default: the folder name).
- `--ai`: also list model files, datasets, hosted model ids and MCP servers.

Maven and Gradle, from an existing dependency report:

```bash
0security sbom generate . --resolve-from tree.txt -o sbom.cdx.json
```

Or run your build tool. This runs the project's build scripts and downloads, so use it only on a project you trust. It asks for a yes at a terminal; in CI pass `--allow-build-tools`:

```bash
0security sbom generate . --resolve --allow-build-tools -o sbom.cdx.json
```

With `--resolve`, `--resolve-offline` runs the tool offline (cached artifacts only), `--maven-settings <settings.xml>` passes your mirror, proxy and credentials to `mvn -s`, and `--gradle-init-script <file>` passes an init script to `gradle -I`.

## Check for advisories and malicious packages

```bash
0security sbom check sbom.cdx.json
```

Shows severity and lowest fixing version from OSV. `MAL-` records show as critical: remove the package and treat any machine or pipeline that installed it as compromised. Exit 1: advisory found; 2: usage error. `--format sarif -o deps.sarif` writes a file [findings import](/findings/#import-findings-from-another-scanner) accepts.

`--registry` also checks npm and PyPI for invented or planted names and sends package names there. Tune with `--new-days` (default 30), `--private` and `--fail-on`.

## Check an SBOM from another tool

```bash
0security sbom check other-tool.cdx.json
```

Reads CycloneDX JSON whose components have a versioned `purl` (`pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1`). Others are skipped silently, so confirm the `resolved` count. SPDX is not read.

## List packages with a newer version

```bash
0security sbom check sbom.cdx.json --outdated
```

Covers npm, PyPI, Cargo, Go, NuGet, Maven and RubyGems, at most 200 components, runtime first. Never changes the exit code.

## Check licenses

```bash
0security sbom licenses . --preset no-copyleft
0security sbom licenses sbom.cdx.json --deny 'GPL-*,AGPL-*' --format sarif > licenses.sarif
```

Takes an SBOM or a folder. Set the policy with `--preset`, `--policy <file>`, or `--allow`/`--deny` SPDX ids (`*` matches a family). `--unknown warn|fail|allow` handles missing licenses (default `warn`). `--resolve` looks them up at `api.deps.dev` (`--resolve-limit`, default 2000, caps the lookups). `--exclude-dev` skips development-only components. Not legal advice.

## Is the vulnerable library used?

```bash
0security sbom check sbom.cdx.json --usage .
```

Reads Java, Kotlin, Scala and Groovy source as text and labels each Maven advisory `imported`, `symbol-imported`, `test-only`, `not-imported` or `unknown`. Other ecosystems get no label.

- A label is evidence, not reachability, and never changes a severity. Wildcard imports and reflection are missed.
- `--ignore-not-imported` keeps `not-imported` advisories out of the exit code. Malicious packages and `unknown` advisories always count.
- It skips build output, vendored and tool folders (`build`, `target`, `vendor`, `node_modules`, `.git`) and symbolic links, and has size limits. If anything is skipped, the output says so and `not-imported` becomes `unknown`.
- Only the OSV lookup goes out.
- Without a check, `0security sbom java-usage sbom.cdx.json .` lists the Maven components the source imports, and `sbom reachability sbom.cdx.json .` shows import and dependency-path evidence offline; both take `--format text|json`. Vulnerable-code reachability stays `unknown`.

## Fix and track results

```bash
0security findings import deps.sarif
0security findings fix 3f2a --test "npm test"
```

The fix raises the package to the lowest fixed version. See [Fix a finding](/findings/#fix-a-finding). Schedule it with the Action's [SBOM mode](/ci/#sbom-mode).

## Network use

| Command | Destination | Sent |
| --- | --- | --- |
| `sbom check` | `api.osv.dev` | Package URLs |
| `sbom check --outdated` | `api.deps.dev` | Package names |
| `sbom check --registry` | `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` | Package names |
| `sbom licenses --resolve` | `api.deps.dev` | Names and versions |
| `sbom generate --resolve`, `--image` | What your build tool or syft/trivy contacts | Whatever that tool sends |

Everything else sends nothing. See [Data flow](/data-flow/).

## Limits

- Misses vendored code and system packages unless you use syft or trivy.
- Skips private registries and advisories OSV lacks. A clean result is not proof of safety.
- Model files are a separate check: [AI security](/ai-security/).
