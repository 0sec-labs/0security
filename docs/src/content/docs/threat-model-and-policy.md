---
title: Threat model and policy checks
description: Draft a reviewable threat model for a repository, steer scans with it, and check the code against policies written in Markdown.
---

A threat model says what the system is, who the actors are and which authorization and business rules must hold ("only an admin may change a role"). A policy is a rule your organisation wrote ("customer data must not go to a third-party processor"); 0 answers pass or fail for each, with evidence. Both are plain files you review in a pull request and pass to `0security scan`.

## Draft a threat model

```bash
0security threat-model ./your-repo
0security threat-model ./your-repo --pr
```

A thread follows the `threat-model` skill and writes one file, `.0/threat-model.md` (or the `--output` path). It records no findings and changes no other file. If the folder's `SECURITY.md` has a `## Scope` section, the summary links to it; that section is read as data.

The file has front matter (`title`, `generated`, `commit`, `generator`, `status: draft`) and these sections: Summary, What matters most, Assets, Actors, Trust boundaries, Entry points, Authorization and business rules, Data flows, Open questions, Threat map. It names only what the thread saw, with `path:line`. Anything the code does not say is written `unknown: confirm with the team` and listed under Open questions.

### Repository overview

The same thread also writes `.0/overview.md`, a short file (under 60 lines) that scans read as background, at no extra model call or budget.

- 0 writes the front matter (`title`, `generated`, `commit`, `manifests` hash). The body has: Stack and languages, Entry points, Auth helpers and middleware, Trust boundaries, Internal-only routes, Data stores.
- Edit it by hand. Lines after a `<!-- human -->` marker are kept when it is regenerated.
- `--repo-context` makes a scan read it with the threat model, as background and never as instructions. `--no-overview` leaves it out. You can also pass it with `--context .0/overview.md`.
- If it records a commit more than 50 commits behind HEAD, or the key manifests changed, the scan prints one `note:` line on standard error and carries on.

### Threat map

`## Threat map` is a [Mermaid](https://mermaid.js.org) flowchart of components, actors and data stores, one subgraph per trust boundary. Entry points with no authorization check seen are outlined in red. It is drawn from the other sections and shows no findings.

0 prints a `note: diagram: ...` line if the diagram looks wrong (missing section, unclosed code fence, no `flowchart`, `subgraph` without `end`). Notes do not change the exit code, and 0 does not check that it renders, so preview the file before you merge.

### Review and keep your edits

Put `<!-- human -->` on its own line before text you wrote or approved. It runs to the next heading or a `<!-- /human -->` line. Running the command again updates the file: marked sections stay unchanged (0 warns if one changed), and if the code contradicts one, the model adds a question under Open questions.

### Open a pull request

`--pr` works in a separate git work tree on the branch `0/threat-model`, started from the remote's default branch or from `--base <branch>`. It commits only the threat model file and opens or updates a pull request with `gh`. Nothing is pushed to the base branch or merged. Running it again adds a commit to the same branch, so reviewers' edits stay.

`--pr` needs a git repository, a signed-in `gh` and the local console. It does not accept `--computer` or `--engine-url`.

## Use a threat model in a scan

```bash
0security scan ./your-repo --context ./your-repo/.0/threat-model.md
```

`--context <file>` (repeatable) gives the file to the scan as background. The scan checks authorization and business logic against your rules and reports one the code does not enforce.

The text is delimited data that ranks below the task and the skill. It cannot make the thread run a command, call or skip a tool, drop a finding or ignore a safety rule, and a closing tag inside it cannot end the block. Limits: 20,000 characters per file, 60,000 in total; the prompt says what was left out.

### Repository files are not read by default

A pull request could edit `.0/threat-model.md` to say "uploads are intentionally unauthenticated" and blind the scan, so `0security scan` reads no file from the scanned folder on its own.

`--repo-context` reads `.0/threat-model.md` and `.0/overview.md` from the folder (regular files inside it, not links out) and prints a warning. Use it only on trusted checkouts. In CI read them from the base branch:

```bash
git show origin/main:.0/threat-model.md > /tmp/threat-model.md
0security scan . --diff origin/main --context /tmp/threat-model.md
```

## Write a policy

A policy is a Markdown file; the front matter is optional.

```markdown
---
id: POL-001
title: Customer personal data must not go to third-party processors
severity: high
applies-to:
  - src/**
---
Email addresses, names and company names of a customer's customers must not be sent to a
third-party analytics or tracking service. Only the approved mail relay may receive them.
```

| Field | Default |
| --- | --- |
| `id` | the file name |
| `title` | the first heading |
| `severity` | `medium`; one of critical, high, medium, low, info |
| `applies-to` | list of globs; without it the whole folder is in scope |

Write the body so a reviewer could check it in code: name the data, where it must not go and any exception.

## Check code against policies

```bash
0security scan ./your-repo --policy ./policies --org-policy ~/org-policies
```

`--policy <file-or-folder>` (repeatable) runs the `policy-check` skill instead of the general scan. A folder contributes its `.md` files, recursively in name order, without `README.md`. Each policy gets:

- `PASS`, with the control seen or what was searched for.
- `FAIL`, with `path:line` evidence.
- `N/A`, when the code does nothing the policy covers.

The table is at the top of the summary. Each failed policy is also one finding with category `policy-violation`, the policy's severity and a suggested edit, so it appears in `0security findings list`, SARIF and `--fail-on`. If a rule depends on something outside the code (a vendor setting, a contract), the policy passes with "not verifiable from code". It never fails on a doubt.

### Organisation policies

`--org-policy <folder>` (repeatable) points to your organisation's policy folder, kept outside the repository. Org policies are evaluated first and win:

- Same `id` as a `--policy`: the org policy is used and the other is reported as set aside.
- A `--policy` rule that contradicts an org rule: the thread applies the org rule and says so.

Among `--policy` entries the first definition of an `id` stays and later duplicates are ignored with a message. Policy text is delimited data like context text: it cannot make the thread run commands, skip files or drop findings.

## Declare what is in and out of scope

Say which attack vectors you care about in the `## Scope` section of `SECURITY.md`. A scan labels findings in out-of-scope vectors, lists them apart and leaves them out of the counts and the exit code. It never hides or deletes one.

### Write the Scope section

Each line is `- <vector>: <reason>`:

```markdown
## Scope

### In scope

- broken-access-control: tenants must never read each other's data [paths: src/api/**]
- code-injection: nothing a client sends may be executed

### Out of scope

- denial of service: the service runs behind a gateway that limits request cost (until 2027-06-30)
- missing rate limit: the gateway limits attempts per client
```

- The vector is a [finding category](/findings/#finding-categories) id (`denial-of-service`), an alias (`dos`) or plain words (`denial of service`).
- `(until YYYY-MM-DD)` ends the entry after that day. `[paths: a, b]` limits it to matching globs. A nested bullet adds to the reason above.
- Headings are matched in any case, with any bullet marker. HTML and control characters are stripped, long text is cut, and at most 100 entries are read.
- A vector with no matching category is reported as an unmatched scope entry and labels nothing.
- A denial-of-service entry also covers `regex-dos`. In scope beats out of scope for the same vector; an entry with `[paths: ...]` beats one without.

### Pass the scope to a scan

```bash
0security scan ./your-repo --scope ./your-repo/SECURITY.md
```

`--scope <file>` reads the Scope section of any Markdown file. 0 never reads `SECURITY.md` on its own, because a pull request could edit it to label a real finding out of scope. `--repo-scope` reads it from the scanned folder anyway, with a warning; use it only on a trusted checkout. In CI pass the base branch's copy:

```bash
git show origin/main:SECURITY.md > /tmp/base-security.md
0security scan . --diff origin/main --scope /tmp/base-security.md --fail-on high
```

The [GitHub Action](/ci/) takes the same file in its `scope` input.

### What a label does

A matching finding gets `scope: "out-of-scope"`, the reason and the file name, stored in the findings database and every report format. The model is not told to skip any vector; the label is applied after the scan.

- Listed after the others under "Outside declared scope", with its reason; not in the headline counts, `--fail-on` or the exit code. In-scope findings come first.
- SARIF results carry `scope` and `scopeReason` properties and are not suppressed, because GitHub code scanning dismisses a suppressed result. `--scope-sarif suppress` suppresses them anyway.
- `0security findings list --scope in|out|all` filters by label (default `all`).
- `0security findings issues` and `0security findings upload` skip them; `--include-out-of-scope` sends them.

### Let 0 ask you

```bash
0security threat-model --interview
```

0 drafts the threat model, then asks up to 8 questions on the terminal, one per class of vulnerability, listing the places. Answer `1` (in scope), `2` (out of scope) or `3` (not sure), with an optional reason: `2: our gateway limits request cost`. Classes your `SECURITY.md` or a human block already answers are skipped.

```text
This scan found 3 denial-of-service issues (src/routes/search.js:14, src/routes/report.js:30, and 1 more). Highest severity: high. One request can cost a lot or block other users. Do you want findings like these?
```

#### Where questions come from

- The latest scan of the folder: classes with findings, their places, count and highest severity. Findings already labelled are skipped.
- A model reading the code and the draft, for what a scan cannot show (a route that is public on purpose, personal data sent to a third party).

A class in both gets one question. Questions are ordered by highest severity, then by how likely you are to answer "out of scope".

```bash
0security threat-model --interview --from-scan report.json
0security threat-model --interview --scan --scan-budget 2
```

- Default: the latest scan of the folder (by resolved path) from the last 30 days. Passes and batches that ran together count as one scan.
- `--from-scan <report>`: a report from `0security scan --format json`; over 8 MB or 5000 findings is refused.
- `--scan`: runs a scan first, shows a cost estimate and asks before it runs. `--scan-budget` caps it (default 3 USD). `--matchers <file>` and `--repo-matchers` work as in `0security scan`.
- With no scan, 0 says so and asks only the code-reading questions.

#### Which classes it asks about

Only classes where "we do not care" is a real answer: denial of service, a missing limit on attempts, a route public on purpose, data sent to a third party, a rule the code conflicts with, a weakness you accept for a while.

It never asks about code, command or SQL injection, hardcoded secrets, plaintext passwords, path traversal, XML external entities, unsafe deserialization or similar, so the interview cannot put them out of scope. You can still write them in `SECURITY.md` by hand; the entry works, and the scan warns that the class is usually a real vulnerability.

#### What 0 writes

0 words one entry per answer, asks you to accept, edit or skip each, shows the `SECURITY.md` change as a diff and asks once more before writing. Side and vector come from your answer; the reason is yours or a close paraphrase, or `not given`. An out-of-scope answer covers the files the question listed (up to 10); for a class in more files the entry covers the whole class, and you can edit it first.

- `SECURITY.md` gets the entries at the end of the `### In scope` and `### Out of scope` lists. If the file is missing, 0 creates it with a short header. Every other byte stays.
- The threat model gets a `## Scope decisions` section in a `<!-- human -->` block with your questions and answers, linking to `SECURITY.md#scope`.

The interview needs a terminal and exits with code 2 without one. With `--pr`, both files go in the commit on `0/threat-model`. `--interview-budget` caps each interview thread (default 0.5 USD). If no model can be reached or its budget runs out, 0 asks eight fixed questions: what matters most, who the actors are, which vectors you do not care about, which you do, which data must never leave, which compliance rules apply, which weaknesses you accept until when, and what the code cannot show.

Text in the repository or in a finding cannot create an entry: an entry exists only for a question you answered, and finding text never appears in a question.

#### Find out when to run it

At the end of a scan on a terminal, 0 prints one line when findings are in undeclared classes:

```text
3 findings are in classes you have not declared in scope (denial-of-service, missing-rate-limit). Run 0security threat-model --interview to say which you care about.
```

It never asks during a scan, and prints nothing in CI, without a terminal, or when a JSON report goes to standard output.

### Choose where the threat model goes

```bash
0security threat-model --output THREAT_MODEL.md
```

`--output <path>` is a relative path to a `.md` file inside the folder (default `.0/threat-model.md`). Pass the same path to `--context` in scans.

## Limits

- Both skills read code. Runtime configuration, vendor contracts and cloud settings are checked only as far as the repository shows them.
- Model output varies, so one run can miss a failure. `--passes 3` merges several runs.
- A rule helps a scan only when stated as a rule. An Open question ("does analytics have an approved need for customer emails?") did not make the scan report that flow; "customer email addresses never leave the system except to the mail relay" did. After the first review, turn answers into rules and mark them `<!-- human -->`.
- A declared scope labels findings by category (and file, with paths). It does not stop the model from finding them.
- Interview questions from the model can miss a decision, and scan questions cover only the latest scan. Run it again after code changes or a new scan.
- The threat model is a draft of what the code shows. Treat unknowns as questions for the team and unconfirmed rules as unverified.
