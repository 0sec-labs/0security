---
title: Import and export findings
description: Bring existing results into the console or share a reviewed report.
tableOfContents:
  maxHeadingLevel: 2
---

## Import findings from another scanner

Stop any console using the same database before importing SARIF 2.1.0 or GitHub alerts.

```bash
0security findings import ./other-scanner.sarif --tool "Other scanner"
0security findings import --github acme/app --types code-scanning,dependabot
```

- **SARIF.** Import reads the file without executing its contents. Importing the same file again changes nothing.
- **GitHub.** Use `--github` to run `gh api` with your `gh auth login` session. Filter with `--state` and `--ref`. Secret alerts retain only type and validity.

Findings start discovered and unverified. They retain the scanner name, rule, severity, CWE, file and line. See [findings import](/commands/#findings-import) or [Use Nuclei, ZAP or Strix](/use-dynamic-scanners/).

### Migrate from SonarQube

Import SARIF directly from Developer Edition or above. For saved JSON, use `scripts/sonar-to-sarif.mjs` from the 0 repository. The converter runs locally with Node.

```bash
curl -s -u "$SONAR_TOKEN:" "https://sonar.example.com/api/issues/search?componentKeys=my-project&ps=500&p=1" -o sonar-issues-1.json
curl -s -u "$SONAR_TOKEN:" "https://sonar.example.com/api/hotspots/search?projectKey=my-project&ps=500&p=1" -o sonar-hotspots-1.json
node scripts/sonar-to-sarif.mjs sonar-issues-1.json sonar-hotspots-1.json -o sonar.sarif
0security findings import sonar.sarif --tool SonarQube --root .
0security scan . --known sonar.sarif
```

Repeat with `p=2` and onward until you reach `paging.total`. Run the converter from the scanned folder or pass `--root`.

- **Severity.** `BLOCKER` and `CRITICAL` map to error, `MAJOR` to warning, and `MINOR` and `INFO` to note.
- **Status.** Keep `RESOLVED`, `CLOSED` and `REVIEWED` items with `--keep-resolved`. Accepted and false-positive issues import as ordinary findings.
- **Scope.** Import omits quality gates, comments and assignees. It rejects absolute paths and paths containing `..`. `--known` cannot match project-level issues without a file.

## Export and share

```bash
0security findings list 3f2a 91bc --format sarif -o findings.sarif
0security findings export --scan <scan id> --format md -o report.md
```

- **Output.** Omit `-o` to print the report to stdout.
- **Formats.** Export JSON, Markdown, SARIF, HTML or PDF from the CLI or app. With `findings export`, you can also export DefectDojo (`--format defectdojo`) or a review folder (`--format sheet`).
- **Import.** Bring a report back with `0security findings list --import ./report.json --db-path <db>`. Imported findings are discovered and unverified.

:::caution[Check reports before sharing]
A full report includes evidence, proof-of-concept steps and descriptions that can quote source code or secrets.
:::

## Sync with GitHub

Mirror findings into GitHub issues or the **Security** tab.

```bash
0security findings issues --repo acme/app --dry-run
0security findings issues --repo acme/app
0security findings upload scan.sarif --repo acme/app
```

Sign in to `gh` before running `issues`. A hidden marker matches each finding to one issue so reruns update it. Accepting, suppressing or fixing a finding closes its issue with a comment. If it returns, the issue reopens.

- Use `--min-severity` (default `medium`), `--max` (default 25 changes per run) and `--delay` to stay within rate limits.
- Issues contain the title, severity, category, location, attacker-impact sentence and status. They omit evidence, requests, responses and PoC steps.
- Add `--include-out-of-scope` to include out-of-scope findings in `issues` or `upload`.

For release evidence and disclosure drafts, follow [Collect evidence and draft vulnerability reports](/ci/#collect-evidence-and-draft-vulnerability-reports).

## Read the JSON report

`0security findings export --scan <scan or thread id>` merges batches. `--resume` and `--coverage` also accept batch thread IDs.

Check `status` and `coverage.stoppedBy` first. Review `warnings` even on a complete scan. If `costUsd` is null, use `costLowerBoundUsd` as a lower bound. The `triage` object tracks scoring costs separately.

Counts exclude dismissed, merged and out-of-scope findings.

| Excluded findings | Where to find them |
| --- | --- |
| False positives, accepted or suppressed findings | `dismissed: true` in `findings` and a SARIF suppression. These never trigger `--fail-on`. |
| Merged duplicates | `alsoReportedAs` and `mergedFindingIds` on the remaining finding |
| Outside declared scope | `outOfScopeCounts` |

The dedupe merges findings only for the same file, overlapping lines, the same category and alike titles, and never across different routes or "via" targets. The survivor keeps the highest severity.

**SARIF.** Locations are repository-relative with forward slashes and `uriBaseId` `%SRCROOT%`. A finding that cites no file is left out (GitHub code scanning needs a location) and counted in `runs[0].properties.unlocatedFindings`; `--sarif-unlocated repo-root` anchors it at `README.md` line 1 with `syntheticLocation: true`.

## Judge findings by hand

[Compare tools](/compare-tools/) with an evaluation sheet. Keep it outside the repository and protect it like source code.

```bash
0security scan ./repo --evaluation-sheet ./sheet
0security findings export --scan <scan-id> --format sheet -o ./sheet --source ./repo
```

Check the `findings.json` hash before comparing reviews. Exported sheets lack original cost, scanner version and coverage data.

## See what runs cost

```bash
0security findings metrics --since 7d
```

Group [metrics](/commands/#findings-metrics) by week, repository or model. Set [workflow budgets](/configuration/#set-a-budget-and-model-per-workflow) separately.

[Export fix outcomes](/commands/#findings-export-fixes) or [compare repositories](/commands/#findings-rollup).
