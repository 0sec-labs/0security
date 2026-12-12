# foxguard

Fast local security scanning for code, secrets, dependencies, and crypto risk.

foxguard is the static analysis engine of [0security](https://github.com/0sec-labs/0security). It lives here as `packages/foxguard`; `0 scan` runs it first and uses its findings as leads. It also works standalone as a CLI and an MCP server. Issues and PRs are handled in this repository; the archived [0sec-labs/foxguard](https://github.com/0sec-labs/foxguard) only points here.

## Why

- <img height="14" src="https://raw.githubusercontent.com/0sec-labs/.github/main/profile/assets/icons/checklist.png" alt="">&nbsp; 200+ built-in rules across 13 source languages, plus FreeMarker and JSP template, config and manifest checks
- <img height="14" src="https://raw.githubusercontent.com/0sec-labs/.github/main/profile/assets/icons/git-branch.png" alt="">&nbsp; Taint tracking for 14 languages, with cross-file analysis for Python, JavaScript, Go, Java, Ruby, PHP, C#, and Kotlin
- <img height="14" src="https://raw.githubusercontent.com/0sec-labs/.github/main/profile/assets/icons/zap.png" alt="">&nbsp; Fast local and CI scans, with diff mode for “what did this branch add?”
- <img height="14" src="https://raw.githubusercontent.com/0sec-labs/.github/main/profile/assets/icons/key.png" alt="">&nbsp; Secrets scanning, OSV-backed dependency scanning, and post-quantum crypto audit
- <img height="14" src="https://raw.githubusercontent.com/0sec-labs/.github/main/profile/assets/icons/plug.png" alt="">&nbsp; Semgrep/OpenGrep-compatible YAML bridge that loads ~98% of the public registry ([coverage report](docs/parity/registry-coverage.md))
- <img height="14" src="https://raw.githubusercontent.com/0sec-labs/.github/main/profile/assets/icons/file-code.png" alt="">&nbsp; Terminal, JSON, SARIF, CycloneDX 1.6 CBOM, and Semgrep-compatible JSON output

## Install

`0security`'s installer puts `foxguard` next to `0`, verified against the release `checksums.txt`
(set `INSTALL_FOXGUARD=0` to skip it):

```sh
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

From a checkout (the Rust toolchain is pinned in `rust-toolchain.toml` next to this README):

```sh
cd packages/foxguard
cargo build --release --bin foxguard   # target/release/foxguard
```

Set `ZERO_FOXGUARD_PATH` to make `0 scan` use a specific binary. The MCP server is
`foxguard-mcp` ([docs](docs/mcp-server.md)). `foxguard lsp` runs a language server
for editor diagnostics, hover explanations and suppression quick fixes
([docs](docs/agent-editor-integration.md#language-server)).

## Quick Start

```sh
foxguard .                              # scan everything
foxguard diff main .                    # only new findings vs main
foxguard diff main . --staged           # pre-commit: new findings in staged files only
git diff --name-only -z main | foxguard diff main . --changed-files-from -   # only those files
foxguard tui .                          # interactive terminal review
foxguard secrets .                      # leaked credentials and keys
foxguard sca .                          # dependency vulnerabilities from OSV
foxguard pqc .                          # post-quantum crypto audit
foxguard --format sarif . > results.sarif
foxguard --format semgrep-json .        # Semgrep CLI-compatible JSON
```

`foxguard --fix src/` applies supported taint fixes in place (review them before committing). Read or traversal failures exit `2`; unsupported, binary or oversized files are skipped with a notice.

## Terminal Review

`foxguard tui .` opens an interactive review of scan, diff, secrets or PQC findings, with persistent triage marks, saved filters, baseline comparison and export. Keys, storage and baseline details are in [docs/terminal-review.md](docs/terminal-review.md).

## Language Coverage

| Language | Built-in rules | Taint tracking | Framework-aware rules |
|----------|:-:|:-:|---|
| JavaScript / TypeScript | Yes | Yes | Express, Next.js |
| Python | Yes | Yes | Django, Flask, FastAPI |
| Go | Yes | Yes | Gin |
| Kotlin | Yes | Yes | Spring |
| Java | Yes | Yes | Spring |
| Ruby | Yes | Yes | Rails |
| PHP | Yes | Yes | Laravel |
| Rust | Yes | -- | -- |
| C# | Yes | Yes | .NET |
| Swift | Yes | Yes | iOS |
| Haskell | Yes | -- | Cardano seed rules |
| Groovy (Gradle, Jenkinsfile, Grails) | Yes | -- | Jenkins pipelines |
| FreeMarker (`.ftl`, `.ftlh`), JSP (`.jsp`, `.jspf`, `.tag`) | Yes (text-based) | -- | Template XSS, injection, inclusion |

Taint tracking also covers C, Bash, and Solidity. Config, manifest, and external-rule scans cover Dockerfile, Nginx, Apache, HAProxy, HCL/Terraform, YAML/JSON/XML/HTML, C via Semgrep YAML/Coccinelle, and more.

## Security Modes

SCA reads `Cargo.lock`, `package-lock.json`, `pnpm-lock.yaml`, `requirements.txt`, `poetry.lock` and `Pipfile.lock`. The PQC audit flags quantum-vulnerable primitives (RSA, ECDSA/DSA, ECDH/DH) with CNSA 2.0 deadlines and inventories post-quantum algorithms already in use (ML-KEM, ML-DSA, SLH-DSA, hybrids), exporting both to a CycloneDX 1.6 CBOM. Use `--rules ./semgrep-rules` to load external Semgrep/OpenGrep rules.

## Configuration

foxguard auto-discovers `.foxguard.yml` from the scan path upward.

```yaml
scan:
  baseline: .foxguard/baseline.json
  disable_rules: [py/no-eval]
  test_code: low   # low (default) | keep | skip

secrets:
  exclude_paths: [fixtures, testdata]
```

Findings in test sources (`src/test/`, `src/it/`, `test/`, `tests/`, `__tests__/`, `FooTest.java`, `foo_test.go`, `test_foo.py`, `foo.spec.ts`, ...) are reported at `low` and tagged `test-code` by default. Use `test_code: keep` to report them at the rule's severity, or `skip` to drop them.

Suppress an accepted finding inline with `// foxguard: ignore[rule-id]`.

## Documentation

Start with the [documentation index](./docs/README.md). Key references: [architecture](./docs/architecture.md) and [Semgrep/OpenGrep compatibility](./docs/compatibility.md).

## Benchmarks

| Repo | LoC | foxguard | Semgrep | Speedup |
|------|-----|----------|---------|---------|
| express | 15K JS | 0.28s | 6.09s | **22x** |
| flask | 14K Py | 0.33s | 6.51s | **20x** |
| gin | 18K Go | 0.50s | 4.95s | **10x** |
| sentry | 1.3M Py | 35s | 194s | **5x** |

Reproduce with `./benchmarks/run.sh`; results vary by machine. See [`benchmarks/README.md`](./benchmarks/README.md).

## Contributing

Rules live in `rules/` and native rules in `src/rules/`. Run `cargo test` in `packages/foxguard` (a targeted `--test <name>` subset is fine locally; CI runs the full suite) and `cargo clippy --all-targets -- -D warnings`.

## License

MIT OR Apache-2.0, see `LICENSE` and `LICENSE-APACHE` in this folder and the repository `docs/legal/NOTICE`.
