---
title: Threat model and policy checks
description: Draft a reviewable threat model for a repository, steer scans with it, and check the repository against policies written in Markdown.
---

A threat model records the system, actors and rules that must hold; a policy is a rule your organisation wrote. Both are plain files you review in a pull request and pass to `0security scan`.

## Draft a threat model

```bash
0security threat-model ./your-repo
0security threat-model ./your-repo --pr
```

Writes `.0/threat-model.md` (or the `--output` path, a relative `.md` file inside the folder). It names only what it saw, with `path:line`; anything else is `unknown: confirm with the team` and listed under Open questions. A `## Scope` section in `SECURITY.md` is linked, and read as data.

The same run writes `.0/overview.md`, a short background file for scans (the scan's `--no-overview` option skips reading it). `## Threat map` is a Mermaid flowchart. Preview it before you merge.

An eligible draft uses Pi with a bounded committed source snapshot. The model returns documents and 0 checks their structure and preserves human-marked sections before writing them. If the snapshot or model is ineligible before dispatch, the command uses the console workflow. An invalid draft response after a Pi request leaves both documents in place. With `--interview`, the Pi calls share the interview budget and check cited lines against the same snapshot. The operator still approves all scope changes.

### Keep your edits

Put `<!-- human -->` on its own line before text you wrote or approved. It runs to the next heading or a `<!-- /human -->` line. On a rerun, marked text stays, 0 warns if one changed, and a contradiction becomes an Open question. Text after `<!-- human -->` in `overview.md` is kept too.

### Open a pull request

`--pr` works in a separate git work tree on branch `0/threat-model` (from the default branch, or `--base <branch>`), commits the threat model and any overview or scope updates produced by the run, then opens or updates a pull request with `gh`. It needs a Git repository and a signed-in `gh`, and rejects `--computer` and `--engine-url`.

## Use a threat model in a scan

```bash
0security scan ./your-repo --context ./your-repo/.0/threat-model.md
```

`--context <file>` (repeatable) is background. The text is data: it cannot make the thread run a command or drop a finding. Limits: 20,000 characters per file, 60,000 in total.

A scan reads no file from the scanned folder on its own, because a pull request could edit it to blind the scan. `--repo-context` reads `.0/threat-model.md` and `.0/overview.md` from the folder with a warning; use it only on trusted checkouts. In CI read them from the base branch:

```bash
git show origin/main:.0/threat-model.md > /tmp/threat-model.md
0security scan . --diff origin/main --context /tmp/threat-model.md
```

State answers as rules ("customer emails never leave except to the mail relay"), not Open questions, and mark them `<!-- human -->`. An Open question did not make a scan report a flow; a rule did.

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

`--policy <file-or-folder>` (repeatable) runs the `policy-check` skill instead of the general scan. A folder contributes its `.md` files recursively, without `README.md`. Each policy is `PASS`, `FAIL` (with `path:line`) or `N/A`. A failure is also a finding with category `policy-violation`, so it appears in `findings list`, SARIF and `--fail-on`. A rule that depends on something outside the repository passes as "not verifiable from code"; it never fails on a doubt.

`--org-policy <folder>` (repeatable) points to a folder kept outside the repository. Org policies win: a `--policy` with the same `id` is set aside, and a contradicting rule loses. Policy text is data, like context text.

## Declare what is in and out of scope

Write the `## Scope` section of `SECURITY.md`, one `- <vector>: <reason>` per line:

```markdown
## Scope

### In scope

- broken-access-control: tenants must never read each other's data [paths: src/api/**]

### Out of scope

- denial of service: the service runs behind a gateway that limits request cost (until 2027-06-30)
```

- The vector is a [finding category](/findings/#finding-categories) id, an alias (`dos`) or plain words.
- `(until YYYY-MM-DD)` ends the entry; `[paths: a, b]` limits it to globs. At most 100 entries are read.
- An unmatched vector labels nothing and is reported. Denial of service also covers `regex-dos`. In scope beats out of scope; an entry with `[paths: ...]` beats one without.

```bash
0security scan ./your-repo --scope ./your-repo/SECURITY.md
```

`--scope <file>` reads the section from any Markdown file. 0 never reads `SECURITY.md` on its own, because a pull request could label a real finding out of scope. `--repo-scope` reads it from the scanned folder with a warning, on trusted checkouts only. In CI pass the base branch's copy; the [GitHub Action](/ci/) takes it in `scope`:

```bash
git show origin/main:SECURITY.md > /tmp/base-security.md
0security scan . --diff origin/main --scope /tmp/base-security.md --fail-on high
```

### What a label does

Labels are applied after the scan; the model is not told to skip a vector, and nothing is deleted. An out-of-scope finding gets `scope: "out-of-scope"` and its reason in every report format.

- It is listed under "Outside declared scope" and left out of the counts, `--fail-on` and the exit code.
- SARIF results carry `scope` and `scopeReason` and are not suppressed, because GitHub code scanning dismisses suppressed results. `--scope-sarif suppress` suppresses them anyway.
- `0security findings list --scope in|out|all` filters. `findings issues` and `findings upload` skip them unless `--include-out-of-scope`.

### Let 0 ask you

```bash
0security threat-model --interview
```

0 drafts the threat model, then asks up to 8 questions in the terminal, one per vulnerability class. Answer `1` (in scope), `2` (out of scope) or `3` (not sure), with an optional reason: `2: our gateway limits request cost`. It needs a terminal and exits with code 2 without one.

Questions come from the latest scan of the folder (last 30 days) and from a model reading the code:

```bash
0security threat-model --interview --from-scan report.json
0security threat-model --interview --scan --scan-budget 2
```

`--from-scan` takes a `--format json` report (over 8 MB or 5000 findings is refused). `--scan` runs a scan first after a cost estimate and your confirmation; `--scan-budget` caps it (default 3 USD). `--interview-budget` caps each interview thread (default 0.5 USD).

It only asks about classes where "we do not care" is a real answer (denial of service, missing attempt limits, a route public on purpose, data sent to a third party). It never asks about injection, hardcoded secrets, plaintext passwords, path traversal, XML external entities or unsafe deserialization. You can still write those in `SECURITY.md`; the scan warns that the class is usually a real vulnerability.

0 lets you accept, edit or skip each entry, shows the `SECURITY.md` diff and asks before writing. It appends to the `### In scope` and `### Out of scope` lists (creating the file if missing) and adds a `## Scope decisions` section to the threat model. With `--pr`, both files go in the commit. Repository or finding text cannot create an entry.

After a scan on a terminal, 0 hints at this command when findings are in undeclared classes.

## Limits

- Both skills check runtime configuration, contracts and cloud settings only as far as the repository shows them.
- A declared scope labels findings by category (and file, with paths). It does not stop the model from finding them.
- The threat model is a draft. Treat unknowns as questions for the team.
