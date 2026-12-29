---
title: Scan code
description: Review a folder or Git repository and check how much code the scan covered.
tableOfContents:
  maxHeadingLevel: 2
---

## Scan a folder

Choose a [model](/models/) that supports tool calls. Run the scan from your terminal.

```bash
0security scan ./your-repo
0security scan https://github.com/acme/app --budget 2 --format json -o scan.json
0security scan ./your-repo --format sarif -o scan.sarif --fail-on high
```

Scan a folder or Git URL (temporary shallow clone). For packages and images, [unpack an artifact](#scan-a-built-artifact) first. Worktree edits fail the scan and list changed files.

Check `0security findings` for results. See [scan options and defaults](/commands/#scan).

| Exit code | Meaning |
| --- | --- |
| `0` | Complete |
| `1` | Scan failed or a finding met `--fail-on` |
| `2` | Usage error |
| `3` | Partial coverage due to budget, batch ceiling, timeout or unreached entry points |

Partial reports cover only reviewed code. `--allow-partial` changes exit code `3` to `0`, or `1` if a finding meets `--fail-on`.

Use `--context` for a threat model and `--policy` or `--org-policy` for [policy checks](/threat-model-and-policy/).

## Large repositories

Above 8 entry points or 150 files, the scan tracks batches. Disabling batches also disables coverage.

Preview costs without calling a model, check progress or resume pending work.

```bash
0security scan ./your-repo --plan
0security scan ./your-repo --coverage
0security scan ./your-repo --resume latest
```

Check coverage even if the report is empty. Each resume gets a fresh budget. Keep the same commit and pass the same trusted `--codeowners` file.

[Configure batches and workers](/scan-batches/) · [Read the JSON report](/finding-reports/#read-the-json-report)

## Label findings by declared scope

```bash
0security scan . --scope SECURITY.md --fail-on high --format json
```

[Declared exclusions](/threat-model-and-policy/#declare-what-is-in-and-out-of-scope) appear last with `scope: "out-of-scope"`, `scopeReason` and `scopeSource`. They never trigger `--fail-on`.

## Plan a cryptography migration

```bash
0security scan ./your-repo --skill crypto-migration --format json -o crypto.json
```

Review each call site’s algorithm, key size, library and `suggestedFix`. The `summary` includes a migration plan. Check unverified APIs. [Fix one site per pull request](/finding-fixes/#fix-a-finding). Support both versions before changing stored or wire formats.

## Scan a built artifact

Inspect the archive first (`tar -tzf` or `unzip -l`). Reject absolute paths and `..`. Extract into an empty folder without `sudo`. Never run the contents.

```bash
mkdir /tmp/artifact && cd /tmp/artifact
npm pack acme-utils@2.3.1 && tar -xzf acme-utils-*.tgz --no-same-owner
unzip -q app.jar -d unpacked
docker save acme/app:1.0 -o image.tar && mkdir image && tar -xf image.tar -C image
0security scan /tmp/artifact/package --skill artifact-scan --budget 1
```

Extraction can strip setuid bits. Check the original permissions.

Review the summary for skipped checks. The skill inspects scripts, credentials, permissions, binaries, URLs and dependencies without running the artifact. It uses `sbom generate`, `sbom check` and available local analysis tools.

## Scan in CI

[Pin the installer](/#install-a-specific-version) and set the model key in CI secrets. Follow the [CI guide](/ci/) for SARIF uploads. Upload partial reports even when the scan exits with `3`.
