---
title: Threat model and policy checks
description: Review a repository against a threat model and Markdown policies.
---

Review threat models and Markdown policies in pull requests. Pass approved files to `0security scan`.

## Draft a threat model

```bash
0security threat-model ./your-repo
0security threat-model ./your-repo --pr
```

Review `.0/threat-model.md` or a relative `.md` path from `--output`. Verify `path:line` citations and resolve open questions.

Preview the Mermaid map in `.0/overview.md`. `--no-overview` skips it during scans.

Pi drafts from committed source. Ineligible requests use the console. Invalid responses leave files intact. `--interview` shares its budget across calls. You approve scope changes.

### Keep your edits

Wrap edits in `<!-- human -->` and `<!-- /human -->` on separate lines. Without a closing marker, protection ends at the next heading. Conflicts become open questions.

### Open a pull request

Sign in with `gh`. `--pr` uses `0/threat-model` in a separate worktree. Set `--base <branch>` if needed. Omit `--computer` and `--engine-url`.

## Use a threat model in a scan

```bash
0security scan ./your-repo --context ./your-repo/.0/threat-model.md
```

Repeat `--context <file>` for reference data. Limit each file to 20,000 characters and all files to 60,000.

Use `--repo-context` only on trusted checkouts. In CI, read both files from the base branch to prevent PR tampering.

```bash
git show origin/main:.0/threat-model.md > /tmp/threat-model.md
0security scan . --diff origin/main --context /tmp/threat-model.md
```

Mark confirmed rules with `<!-- human -->`.

## Check against policies

A policy is a Markdown file; the front matter is optional.

```markdown
---
id: POL-001
title: Customer personal data must not go to third-party processors
severity: high
applies-to:
  - src/**
---
Email addresses and names of a customer's customers must not be sent to a
third-party analytics service. Only the approved mail relay may receive them.
```

Defaults: `id` is the file name, `title` the first heading, `severity` `medium` (critical, high, medium, low, info), `applies-to` the whole folder.

```bash
0security scan ./your-repo --policy ./policies --org-policy ~/org-policies
```

Repeat `--policy <file-or-folder>` for `policy-check`. Folders include nested Markdown except `README.md`.

| Result | Meaning |
| --- | --- |
| `PASS` | The rule passes. This includes external conditions marked “not verifiable from code”. |
| `FAIL` | A violation at `path:line` creates a `policy-violation` finding in `findings list` and SARIF and counts toward `--fail-on`. |
| `N/A` | The policy doesn’t apply. |

External `--org-policy <folder>` rules override conflicting or duplicate local IDs. Repeat for multiple folders.

## Declare what is in and out of scope

Write the `## Scope` section of `SECURITY.md`, one `- <vector>: <reason>` per line:

```markdown
## Scope

### In scope

- broken-access-control: tenants must never read each other's data [paths: src/api/**]

### Out of scope

- denial of service: the service runs behind a gateway that limits request cost (until 2027-06-30)
```

- The vector is a [finding category](/finding-triage/#finding-categories) id, an alias (`dos`) or plain words.
- `(until YYYY-MM-DD)` ends the entry; `[paths: a, b]` limits it to globs. At most 100 entries are read.
- An unmatched vector labels nothing and is reported. Denial of service also covers `regex-dos`. In scope beats out of scope; an entry with `[paths: ...]` beats one without.

```bash
0security scan ./your-repo --scope ./your-repo/SECURITY.md
```

Only use `--repo-scope` on trusted checkouts. In CI, pass base-branch Markdown via `--scope <file>` or [GitHub Action](/ci/) `scope`.

```bash
git show origin/main:SECURITY.md > /tmp/base-security.md
0security scan . --diff origin/main --scope /tmp/base-security.md --fail-on high
```

### What a label does

Post-scan labels preserve findings. Out-of-scope results include `scope` and a reason.

- It is listed under "Outside declared scope" and left out of the counts, `--fail-on` and the exit code.
- SARIF preserves `scope` and `scopeReason`. `--scope-sarif suppress` lets GitHub dismiss those results.
- `0security findings list --scope in|out|all` filters. `findings issues` and `findings upload` skip them unless `--include-out-of-scope`.

### Let 0 ask you

```bash
0security threat-model --interview
```

Use a terminal (otherwise exit 2). Answer up to eight questions with `1` (in), `2` (out) or `3` (unsure). Reasons are optional.

Questions come from the latest scan of the folder (last 30 days) and from a model reading the code:

```bash
0security threat-model --interview --from-scan report.json
0security threat-model --interview --scan --scan-budget 2
```

- `--from-scan` reads a `--format json` report up to 8 MB and 5,000 findings.
- `--scan` estimates cost and asks before scanning. `--scan-budget` caps that scan at 3 USD by default.
- `--interview-budget` caps each interview thread at 0.5 USD by default.

Questions cover context-dependent risks. Manually excluding common vulnerabilities like injection triggers a warning.

Review each entry and approve the `SECURITY.md` diff. Only your answers update scope and threat-model decisions. `--pr` commits both.

After a scan on a terminal, 0 hints at this command when findings are in undeclared classes.

## Limits

- Both skills check runtime configuration, contracts and cloud settings only as far as the repository shows them.
- A declared scope labels findings by category (and file, with paths). It does not stop the model from finding them.
- The threat model is a draft. Treat unknowns as questions for the team.
