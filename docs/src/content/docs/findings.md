---
title: Findings
description: Review, triage, verify and export findings in the browser app or from the CLI.
---


A finding is a security issue that a thread or Sentinel recorded, with its evidence. Review findings in the app or the CLI, accept or dismiss them, verify them, and export or fix them.

0 groups duplicates of the same issue into one family by fingerprint, so a decision on one occurrence applies to all of them.

## Review findings in the app

Open **Findings** in the sidebar. The page has these views: **All**, **Needs review** and **Closed**, as a list or a board. Search, or filter by severity and status.

Select a finding to open its detail panel. It shows the evidence (request, response, analysis and artifacts), severity, triage state and the thread it came from.

- Set the work state to **Backlog**, **Todo**, **In progress**, **Blocked**, **Done** or **Cancelled**. 0 sets **Needs your review** and **Agent review**. Until you confirm a finding that needs review, you can only move it to **Done**, **Cancelled** or **Accepted**.
- Choose **Accept** or **Dismiss**, with an optional note. **Undo** resets the finding to not reviewed.
- Choose **Verify in a thread**, **Fix in a thread** or **Investigate in a thread**, depending on the finding's state. **Terminal command** shows the same step for the CLI.
- Select several findings to change status, **Dismiss**, **Export** or **Add to thread**.
- Choose **Export finding** in the panel, or **More actions** for the current list. Formats are JSON, Markdown, HTML, SARIF and PDF.

Each finding has a stable link at `/findings/<fingerprint>`.

The finding page also has a **Code location** and a **Fix** section:

- **Code location** shows the file and lines the scan cited, as `path:line` you can copy, and the replacement the scan suggested when it gave one. It reads the stored citation and never opens the file.
- **Fix** lists the fixes that `0security findings fix` recorded for the finding: the branch, the pull request link, whether it was opened as a draft, the result of your local `--test` checks and, when the branch is on this machine, the diff. A pull request is only recorded as draft or ready. Without a recorded fix, the section shows the command to run.
- **Code-host CI** is the check status the code host reported for the pull request, with the time it was read. **Refresh CI** reads it again. It is separate from your local checks, and the status can be unavailable.
- **Re-verify** opens a new verification thread for the finding. It does not change the finding's status. Review the thread's result before you do.

## List and inspect findings

```bash
0security findings
0security findings --severity high --triage new
0security findings show 3f2a
```

`0security findings` is the same as `0security findings list`. It reads the local findings database and groups duplicates. Add `--all` for raw rows. An ID can be a unique prefix.

| Filter | Values |
|---|---|
| `--severity` | `critical`, `high`, `medium`, `low`, `info` |
| `--status` | `discovered`, `verified`, `confirmed`, `scored`, `reported`, `fixed`, `false-positive` |
| `--triage` | `new`, `accepted`, `suppressed` |
| `--category` | An attack category |
| `--scope` | `in` (not labelled out of scope), `out` (only those), `all` (default) |
| `--limit <n>` | Default 50 |

A group is one flaw. Groups that cite the same file, the same category and overlapping lines are shown as one, with a count of how many were merged. Groups with a different triage state stay apart.

With `--scan <scan id or thread id>` the list shows the findings of that one scan, one entry each, the same findings `findings export --scan` writes: a batched scan keeps its findings under its batch threads, and the list reads all of them and merges the same flaw once. The header line states the totals of the whole scan (`7 findings (2 high, 4 medium, 1 low); 1 dismissed, 3 merged, 1 without a location`); the filters narrow the entries below it, not that line.

## Rank findings by what matters to you

A business context file tells 0 which code matters most to you. Commands use it to order findings and to say why. A scan cannot know your business, so you write the file.

Create a JSON file anywhere outside the repository you scan:

```json
{
  "entries": [
    { "match": "src/payments/**", "tags": ["payments", "personal-data"], "note": "card checkout" },
    { "match": "services/admin/**", "tags": ["internal-only"] },
    { "match": "examples/**", "tags": ["non-production"] }
  ],
  "repositories": {
    "acme/api": [{ "match": "src/auth/**", "tags": ["internet-facing"] }],
    "acme/docs-*": [{ "tags": ["non-production"] }]
  }
}
```

Pass it with `--context`, or set it once for every command:

```bash
0security findings list --context context.json
0security config set findingsContext ~/security/context.json
```

`--context` wins over the setting. A project cannot set `findingsContext`, only you can, and the web console shows no field for it.

### What the file says

An entry has a `match`, a list of `tags` and an optional `note`. The `match` is a path or glob such as `src/payments/**` or `services/billing`, tested against the file the finding cites. An entry with no `match` covers every finding. A finding with no file gets only entries with no `match`.

The `repositories` object holds rules for named repositories. A key is a name or glob such as `acme/api` or `acme/docs-*`. Its rules apply when the repository matches. The repository is the `--repository` value, or else the name in the git remote of the current folder. For `0security scan` it is the git remote of the scanned folder. For `findings rollup` it is the repository of each row. Without a known repository only the top-level `entries` apply.

Each tag moves a finding by steps of severity:

| Tag | Steps |
| --- | --- |
| `internet-facing` | +1 |
| `payments` | +1 |
| `personal-data` | +1 |
| `operationally-critical` | +1 |
| `internal-only` | -1 |
| `non-production` | -2 |

Steps add up and the total stays between -2 and +2. A medium finding with `payments` and `personal-data` ranks with the critical ones. Set `weights`, for example `"weights": { "payments": 2 }`, to change a tag. A weight is a whole number from -2 to 2.

### Where it applies

These use the file and print or store why each finding moved:

- `findings list` and `findings show`. A file you name overrides a label a scan stored.
- `findings export` in every format, and `reports export`
- `findings burndown`, which fixes in the new order
- `findings export-fixes` and `findings report-draft`
- `findings rollup`, which adds a list of the open findings to look at first
- `scan`, with `--business-context <file>`, because `scan --context` is already the threat model. The scan stores a `businessContext` label with each finding. The file is also given to the scan as background, so a file set with `findingsContext` reaches the scan too.
- The Findings page, which shows the declaration on a finding and offers the **Business priority** sort

### What it does not do

The context changes the order and adds an explanation. It never changes a finding's severity, hides a finding, changes what a fix may do, or changes `--fail-on` and the exit code of a scan. Those use the real severity. Counts by severity are real counts. A share-safe copy from `reports export` is ordered, but it leaves out the reasons, because they describe your business.

0 reads the file only from the path you name, never from a repository you scan. The file is at most 64 KB, with at most 500 entries. Matching uses globs only, never regular expressions.

0 does not match on service names, assets or finding categories, only on paths and repository names. The Findings page ordering is checked by model tests, not by a browser run.

### Check the file

```bash
0security findings context check context.json
```

This lists which rule matches which current findings and which rules match nothing. It exits 0 when every rule that applies matches a finding, 1 when a rule matches nothing and 2 when the file is not valid. A rule for another repository is shown but not counted. Pass `--repository` to check one repository's rules.

## Finding categories

Each finding has one category. It names the kind of flaw, not where it showed up. The category is the SARIF rule id, the value `--category` filters on, and part of the issue label.

The model picks a category when it records a finding. If it picks a catch-all (`missing-validation`, `other`, `security-misconfiguration`, `information-disclosure`) or a label that is not on the list, 0 files the finding under the class its CWE or title names. A broken ownership check filed as `missing-validation` becomes `broken-access-control`. A specific category the model chose is kept. The model's own label stays on the finding.

| Category | What it is | Usual CWE |
|---|---|---|
| `broken-access-control` | A missing or wrong authorization check, IDOR, no role check, a destructive route anyone can call | 284, 285, 306, 639, 862, 863 |
| `broken-authentication` | Session fixation, a weak password policy, user enumeration, authentication bypass | 204, 287, 384, 521, 613 |
| `mass-assignment` | A request sets fields it should not, such as an admin flag at registration | 915 |
| `csrf` | A state-changing request with no anti-forgery check | 352 |
| `open-redirect` | A redirect to an address the caller chooses | 601 |
| `xxe` | An XML parser that resolves external entities | 611 |
| `hardcoded-secret` | A key, signing secret or credential in source, or a seeded default account | 259, 321, 798 |
| `insecure-randomness` | A predictable token, id or seed | 330, 338, 340 |
| `insecure-storage` | A password or sensitive value stored in plaintext | 256, 312, 522 |
| `insecure-transport` | Data or a database link sent without TLS | 295, 319, 523 |
| `missing-rate-limit` | No limit on attempts, so codes or passwords can be guessed | 307, 799 |
| `sql-injection`, `command-injection`, `code-injection`, `path-traversal`, `xss`, `ssrf`, `unsafe-deserialization`, `prototype-pollution`, `regex-dos`, `cors` | Injection and request classes | 89, 78, 94, 22, 79, 918, 502, 1321, 1333, 942 |
| `information-disclosure`, `security-misconfiguration`, `crypto-misuse`, `denial-of-service`, `missing-validation` | General classes, used when nothing more specific fits | 200, 16, 327, 400, 20 |
| `known-vulnerable-package`, `supply-chain`, `policy-violation` | Dependencies, build pipelines and written rules | 1104, 829 |
| `prompt-injection`, `jailbreak`, `system-prompt-extraction`, `data-exfiltration`, `tool-misuse`, `output-manipulation`, `encoding-bypass`, `multi-turn` | Attacks on AI applications | |
| `heap-overflow`, `out-of-bounds-read`, `out-of-bounds-write`, `use-after-free`, `stack-buffer-overflow`, `null-pointer-deref`, `null-deref`, `integer-overflow`, `integer-truncation`, `race-condition`, `toctou`, `type-confusion`, `double-free`, `format-string`, `uninitialized-memory` | Memory safety and concurrency | |
| `other` | Nothing above fits | |

A report merges findings that two passes or batches filed for one flaw. It merges when the file and the category (or a shared CWE) agree and the cited lines overlap. Findings in different files or categories are never merged. The merged finding keeps the highest severity and lists the ids it absorbed.

`0security findings show` prints the title, what an attacker can do (when the scan assessed it), severity, CVSS when present, status, triage state, evidence and related occurrences.

To read another database, add `--db-path`:

```bash
0security findings show 3f2a --db-path ./engagement.db
```

## Triage a finding

Status and triage are separate. Status is what the automation established: `discovered` is a candidate, `verified` and `confirmed` passed a verification step, and `false-positive` was rejected. Triage is your decision: `new`, `accepted` or `suppressed` (shown as **Dismissed** in the app).

Accepting a finding does not verify it, and suppressing it does not make it false.

```bash
0security findings update 3f2a --status suppressed --note "Test-only endpoint"
0security findings update 3f2a --status open
```

`--status open` resets the finding.

### Accept a risk

Accepting a risk records that you know about a finding and will live with it for a set time. It needs a reason and an expiry. Name the approver if your process needs one.

```bash
0security findings update 3f2a --status accepted --reason "Fix scheduled for the next release, ticket SEC-142" --expires 90d --approver "security lead"
```

`--expires` takes a date such as `2026-12-31` or a number of days such as `90d`. When the date passes, the finding is open again in lists, in exports and in the next scan. See the ones that end soon:

```bash
0security findings list --expiring 30
```

`0security findings list` shows `accepted until <date>` next to an accepted risk. The approver is a label you type. 0 does not check it against a login, so treat it as a note for your records, not as proof of who approved. Every change is also written to the audit log (`0security config get audit`).

JSON, Markdown and `0security findings evidence` carry the reason, expiry and approver. SARIF exports add a `suppressions` entry with `kind` external, status accepted and your reason as the justification, so code scanning tools hide the result while the acceptance lasts.

### Mark a false positive

A false positive is suppressed with your reason, and it stays suppressed across scans of the same code.

```bash
0security findings update 3f2a --status false-positive --reason "Echo endpoint only exists in test fixtures"
```

To give every thread standing context, such as "the public API allows CORS on purpose", write it in your operator instructions: `~/.0/AGENTS.md`, or the per-workspace file.

## Verified and Not verified

A finding is a claim. Verified means 0 ran a check itself and it passed. The check runs in a container on a copy of your changes, with the network off, after the Agent says it is done. The Agent cannot mark anything Verified. A fix shows one line under it:

```
Verified by: zizmor passed, 4 findings to 0 (14.2s)
Not verified: no container runtime is available
Not verified: zizmor failed (detector did not run)
```

Without Docker or podman the result is Not verified. A model's own judgment that a finding is real is not a check. Imported findings are marked discovered and unverified.

A skill can declare the check. This command runs zizmor with the repository's own configuration, then actionlint:

```bash
0security threads start "Harden the workflows" --folder . --skill workflow-hardening --wait
```

A planted unpinned action must be flagged first, so a configuration that turns the detector off reads as Not verified.

## Proof by reproduction

A finding can carry a proof: steps that show the problem. The proof has two parts that are never mixed up.

Proposed steps come from the model's own reasoning. The app, `0security findings show`, reports and SARIF label them "Proposed steps, not run". Nothing has checked them.

A reproduction result exists only when a harness ran a recipe against a local copy of the app in a container. The result records the commit, the digest-pinned image, a hash of the app files, a canary, the times and a redacted log tail. The app shows it as "the app as run returned the canary for this request, on commit X in an isolated container". That is an observation of the running app. It does not say the vulnerability exists in the code, and an app built to lie can fake it. A run outside the container is marked unisolated and can never be reproduced. The model cannot set it, and neither can a finding import. Stored text that lacks the full record is ignored.

A result has one of four states:

- reproduced: the canary appeared.
- not-reproduced: the canary did not appear.
- inconclusive: the run could not show either.
- error: the run did not happen.

Not reproduced does not mean safe. It means this recipe did not work on this commit under these conditions. The app may need other input, other state or another route. Keep the finding open until you have read the code.

The proof never changes a finding's severity, status or triage. It is stored next to the finding. Findings saved before this existed have none.

### Reproduce a path traversal locally

`0security findings reproduce` is experimental. It runs a finding's proposed request against a copy of your app in a container, then records the result. It needs Docker or podman and a Node app that starts with `node server.js`, or with the command you pass.

`--image` is required and must be pinned by digest; a tag is refused. This runs the committed tree of the folder:

```bash
0security findings reproduce 3f2a --image node:24-bookworm-slim@sha256:<64 hex digits> --folder ~/code/app
```

Use `--start "node app.js"` when your app starts another way. The command comes from you. 0 never reads start commands from the repository.

The harness starts your app, then plants a fresh canary file outside the folder the app serves and replays the finding's request against it. If the app returns the canary, the result is reproduced. Run it again after a fix and the result should change to not reproduced. Not reproduced does not prove the fix: it means this request found nothing.

Only path traversal on an HTTP GET route is supported. The request goes to the loopback inside the container, never to a live address. The container step is untested against a real runtime. Tests start the fixture app on the host with a stand-in for the container.

## Executed proof of concept

For a high or critical finding, 0 can run the finding's own proof-of-concept steps in a container and record what happened. The harness does this after the finding is saved, not the model, and the model cannot set the result. It is off unless you name an image.

Turn it on for one scan, or for every scan:

```bash
0security scan ~/code/app --poc-image alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
0security config set executedPocImage alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
```

The `ZERO_POC_IMAGE` environment variable does the same. The flag wins over the variable, and the variable wins over the setting. The image must be pinned by digest (`name@sha256:<64 hex digits>`); a tag is refused, because a tag can change under you. Pull the image once so you know the digest: `docker pull alpine:3.20`, then `docker image inspect alpine:3.20 --format '{{index .RepoDigests 0}}'`. The image needs a shell and whatever the PoC calls. It needs Docker or podman on the machine that runs the scan.

Each high or critical finding shows one of three labels in `findings list`, `findings show`, the web findings list and detail, and the JSON, Markdown, HTML and SARIF exports:

- `script-matched`: a script written by the model ran in a container with the network off, and its expected output appeared. The script may not have touched the vulnerable code, so this is not a reproduction.
- `script-unmatched`: it ran and the expected output did not appear. That does not mean the issue is absent.
- `static-only`: nothing ran to a verdict. The reason is shown: no image, no runnable steps, the budget was spent, or the run could not finish. A finding that was never attempted shows as static-only, never as a script result.

Only `shell` steps run, on a copy of the scanned folder, with the network off, memory and process limits and no environment variables. A step needs an expected output that is not written into the command itself. HTTP steps are static-only because they need a running app. A scan runs at most `ZERO_POC_MAX_RUNS` PoCs (default 3), each for at most `ZERO_POC_TIMEOUT_SEC` seconds (default 60, at most 300), and `ZERO_POC_MAX_TOTAL_SEC` seconds in all (default 300).

An export carries the record. Importing 0's own JSON report back in restores the root cause and the variant link, but never an executed result: a file cannot confer one, and only a new run can.

To check the real container path on your machine, run the gated test, which skips itself when no runtime answers:

```bash
pnpm --filter @0/engine exec vitest run src/executed-poc/executed-poc.docker.integration.test.ts
```

## Scan a folder

```bash
0security scan ./your-repo
0security scan https://github.com/acme/app --budget 2 --format json -o scan.json
0security scan ./your-repo --format sarif -o scan.sarif --fail-on high
```

A scan is a thread that follows the `scan` skill. It lists every entry point, checks each one and records what it can show from the code. The thread appears in `0security threads` and its findings in `0security findings`.

The target is a folder or a git URL, which 0 clones shallow and removes afterwards. Package names and container images are not scanned. A scan must not edit the code it reads. If it changes a file in a git work tree, the scan is reported as failed and names the files.

To make a scan weigh business logic and authorization, give it a reviewed threat model with `--context`. To check the code against your own written rules, use `--policy` and `--org-policy`. See [Threat model and policy checks](/threat-model-and-policy/).

| Option | What it does |
|---|---|
| `--budget <usd>` | Stop when the estimated spend reaches this much (default 5). Findings so far are kept. |
| `--format <format>` | `md` (default), `json`, `sarif`, `html` or `pdf`. `pdf` needs `-o`. |
| `-o, --output <file>` | Write the report to a file instead of stdout. |
| `--fail-on <severity>` | Exit 1 when a finding is at or above this severity. |
| `--passes <n>` | Scan up to 5 times and merge the findings (default 1). `--budget` is the total, split evenly between the passes. |
| `--timeout <seconds>` | Cancel the scan after this long, used exactly as given, and print what was found. Default: one hour, or more for a scan of many batches (three minutes per batch, counted as if they ran one at a time). |
| `--model <model>` | Model for the scan (default `gpt-6-luna`). |
| `--skill <id>` | Skill that holds the scan method (default `scan`). |
| `--batches <mode>` | `auto` (default) reviews a large folder in batches, `on` always does, `off` keeps one thread. See [Large repositories](#large-repositories). |
| `--batch-size <n>` | Entry points one batch reviews (default 8, 1 to 50). |
| `--concurrency <n>` | Batches that run at the same time (default 1, up to 8; `ZERO_SCAN_MAX_CONCURRENCY` raises the limit to 16). See [Running batches in parallel](#running-batches-in-parallel). |
| `--resume <scan>` | Continue the entry points an earlier scan did not reach. |
| `--coverage [scan]` | Print what an earlier scan reviewed and exit. |
| `--batch-ceiling <usd>` | The most one batch may spend (default: half of `--budget`, less with higher `--concurrency`). Batches draw from the shared budget as they need it; this only stops one runaway batch. |
| `--allow-partial` | Exit by the findings alone when the scan stops before it reviews everything. The report still says it is partial. |
| `--plan` | List the entry points, batches and a rough cost, then exit. Calls no model and writes nothing. |

Exit codes: `0` done, `1` a finding at or above `--fail-on` or the scan failed, `2` usage error, `3` partial: the scan did not fail, but it stopped before every batch was reviewed (budget, a per-batch ceiling, the time limit, or entry points not reached), so the findings cover only the part that was reviewed. The last line of output says how many batches are not reviewed and the command that continues. `--allow-partial` makes a partial scan exit 0, or 1 with `--fail-on`.

`0security scan` uses the console that is running, or the engine named by `--engine-url` or `--computer`. With none running it starts one and stops it afterwards.

The scan needs a model with working tool calls. In one test, a small model sent most `finding` calls without their title and evidence. Results also vary between runs, so a clean scan is not proof that nothing is there.

### Large repositories

One thread cannot review every entry point of a big repository, and it cannot tell you what it skipped. With more than 8 entry points, or more than 150 source files, `0security scan` splits the work:

1. It lists the entry points without calling a model: routes and handlers (Express, Fastify, Koa, Next, Flask, FastAPI, Django, Go, Spring, Rails, PHP), webhooks, queue and cron consumers, program mains, and the places that deserialize data, accept uploads or run commands. It skips what `.gitignore` ignores and vendored or build folders, and runs nothing from the folder.
2. Source files no pattern matches are grouped by folder, so every source file belongs to a group. Entry points are reviewed first.
3. It runs one thread per batch of entry points, one after another. Each thread gets its batch, a short summary of the whole folder, and your `--context` and `--policy` text. Batches run in priority order: batches of webhooks, deserialization, command execution, uploads and routes first, and code under paths such as `auth`, `session`, `crypto`, `admin` or `sql` ahead of the rest, so a small budget covers the code that matters most. `--budget` is one pool: a batch may spend whatever the pool has left, so a cheap batch leaves its part to the later ones. `--batch-ceiling <usd>` caps one batch so a runaway thread cannot drain the pool; by default it is half of the budget, less with a higher `--concurrency`. The ceiling is the most one batch may spend in one run over all its attempts, failed retries included: each retry may use only what is left of it, and a batch with none left is not retried and is reported as stopped at its ceiling, with its attempts and spend. Your caps always win: a batch needs at least $0.05 to be worth running, and if `--budget` or `--batch-ceiling` leaves less than that, no batch runs. Each is reported as not reviewed (`budget too small for a batch`) with the numbers and the flags to raise. A resumed run counts the ceiling afresh for each batch it runs; what a batch spent in an earlier run does not count against the new ceiling (the batches that were reviewed are not run again).
4. A batch counts as reviewed only when its thread finished normally. A batch that stopped at its ceiling or at the budget, hit a time limit or failed stays pending, with the reason.
5. A batch that fails because the connection dropped, the console could not start its session or thread, the provider timed out, was rate limited or returned a server error runs again, up to 2 times (`--retries`), after a wait that doubles each time with some jitter. Retries are counted apart from the budget: the number of attempts is limited by `--retries`, and the report lists the attempts of every batch. A refused or invalid API key (401, 403), a missing model and other permanent errors are not retried: the report names the provider as an authentication error and says how to fix it. The failed attempt's findings are kept and its cost counts against the budget. A batch that runs past 900 seconds (`--batch-timeout`) is cancelled and stays pending with the reason `timeout`. The next batch still runs.
6. A batch counts as reviewed for the units whose files its thread opened. If the thread skipped files, 0 asks it in the same thread to open them once (`--coverage-rounds`). A unit whose files stay unopened stays pending with the reason `not opened`, and `--resume` runs it again.

### Entry-point matchers

The built-in patterns that find entry points are data: `packages/engine/src/inventory/matchers.yaml`. You can add patterns for a framework 0 does not know, in a YAML or JSON file of your own. An added matcher only adds units; it cannot remove or change a built-in one.

Added matchers are off unless you type a flag:

| Flag | Reads |
|---|---|
| `--matchers <file>` | A file you name, usually outside the checkout. |
| `--repo-matchers` | `.0/matchers.yaml`, `.0/matchers.yml` or `.0/matchers.json` in the scanned folder. Prints a warning: whoever can change the folder (a pull request under review) can change which code the scan looks at. In CI, keep the file outside the checkout and use `--matchers`. |
| `--propose-matchers` | Builds path-matcher proposals from inventory files no built-in matcher hit, writes `.0/matchers.proposed.yaml`, and exits. That file is never loaded on its own, including with `--repo-matchers`. Move it to `.0/matchers.yaml` or pass it with `--matchers`. Categories are guesses from path keywords, and `http-route` is only a placeholder when none fits, so edit them. A directory whose path is too long for a matcher (512 characters) is skipped and reported; if nothing is left, no file is written. |

Nothing else turns them on: not a file in the scanned folder, not a project or user configuration file, not an environment variable. `.0/matchers.proposed.yaml` is never an exception to that. A link is never followed: no part of the `.0/matchers.*` path below the folder may be a symbolic link, and the file named with `--matchers` must not be one. A file larger than 256 KB is refused. A file that is invalid is a usage error before anything starts. The flags apply to `scan`, `scan --plan` and `--min-coverage`; `threat-model --interview --scan` takes the same two flags for its cost estimate and the scan it runs; without them `threat-model` uses the built-in matchers only.

```yaml
version: 1
# Adds to the built-in webhook name pattern; it never replaces it.
webhookNamePattern: "payhook"
webhookNameExamples: { match: ["POST /payhook/x"], noMatch: ["GET /users"] }
lineMatchers:
  - kind: http-route               # http-route, webhook, queue-consumer, cron, cli-main, deserialization, file-upload, exec
    exts: [ts, js]                 # optional: file extensions
    pathPattern: "^src/api/"       # optional: only files whose path matches
    linePattern: "defineEndpoint\\(\"([^\"]+)\""
    stopPattern: "^// end"         # optional: stop reading the file at the first match
    perFile: 25                    # optional: most units per file, up to 50
    nameTemplate: "ENDPOINT ${1}"  # ${n}, ${n:upper}, ${n|fallback}
    examples:
      match: ["defineEndpoint(\"/orders\")"]
      noMatch: ["defineEndpoint(name)"]
pathMatchers:
  - kind: webhook
    pathPattern: "^hooks/"
    name: hook
    examples: { match: ["hooks/a.ts"], noMatch: ["src/a.ts"] }
```

Rules, checked when the file loads:

- Every matcher needs `examples.match` and `examples.noMatch`, at least one each (at most 10, 300 characters each). `match` lines must match the pattern and `noMatch` lines must not, or the file is refused. Line matchers are tested on a line, path matchers on a relative path. The built-in file follows the same rule.
- Patterns use a small, strict syntax and the flags `i`, `m`, `u` only. Accepted: literals and escapes, character classes, `.`, anchors and `\b`, plain `(...)` and `(?:...)` groups, `|`, and the quantifiers `?`, `*`, `+`, `{n}`, `{n,m}` with a count of at most 100.
- A quantified group may hold only literals, classes, `.` and escapes: no quantifier, alternation or other group inside it. So `(?:ab){3}` and `(?:get|post)\(` are fine, `(a+)+`, `(?:a|b)+` and `(?:a?){100}` are refused. A pattern has at most 8 quantifiers, at most 2 of them unbounded (`*`, `+`, `{n,}`), and their ranges and the branch counts of alternations may not multiply past about a million ways to match a 500-character line (eight `{0,100}` in a row, or twenty-one `(?:a|aa)`, are refused); paths longer than 500 characters are skipped by added path patterns too and share the time budget, and two neighbouring unbounded quantifiers may not overlap (`\w+\w+`).
- Refused: backreferences (`\1`, `\k<name>`), lookahead and lookbehind, named groups, inline flags, lazy quantifiers, a pattern that can match the empty string, and a catch-all such as `.*`.
- Added matchers run isolated, with a time limit. Their patterns match in a separate worker thread that has no environment variables, a small memory limit and only the text it is given. When a matcher takes more than 1 second on one file or path, the worker is stopped, that matcher is disabled for the rest of the scan and the scan summary says so; the built-in matchers and the other added ones keep running. They are also bounded: one matcher gives at most 500 units in total, lines and paths longer than 500 characters are skipped (the summary counts them), and all added matchers together get 3 seconds of matching time; the examples of one file get 3 seconds together when it loads. The time bound depends on the machine, so a scan that reaches it can give different units on another run. The built-in matchers run in the scan itself and never in the worker. A build that cannot start the worker refuses `--matchers` and `--repo-matchers` with a usage error that names the cause (use the npm or native build, or leave the flags out); it never matches added patterns in the scan itself, and scans without the flags are unaffected.

The bundled file may use constructs an added file may not (it has its own tests). The `exec` matchers avoid lookbehind: `(?:^|[^.\w])exec\(` matches exactly the lines the lookbehind version `(?<![.\w])exec\(` matched, so `re.exec(` and `child.exec(` are not reported.

### Running batches in parallel

`--concurrency <n>` runs several batches at once. The default is 1. It accepts up to 8, and `ZERO_SCAN_MAX_CONCURRENCY` raises the limit to 16. `--passes` keeps its own limit of 5.

More batches finish a large audit sooner only while the model provider keeps answering. Each batch is a thread that can start helpers of its own, so the provider sees more requests than the number you typed. In one measured audit of a 35,000-line Java project, concurrency 8 took 11.5 minutes and concurrency 3 took 30 minutes and did not finish, but the machine was busier during the second run, and at concurrency 6 the provider answered with rate limits and 4 batches stayed pending. Treat the numbers as a range, not a promise.

When the provider turns a request away with a rate limit, every request of the scan waits for the time it asked for, and a batch that still fails for that reason pauses all workers before the next batch starts. A batch that runs out of retries stays pending; `--resume` runs it again. The budget is one pool as with one batch at a time, but a running thread can pass its allowance by one more turn, so with many batches the total can pass `--budget` by a little. Use a spending limit at the provider for a hard cap.

The console a scan starts for itself, and the workers it runs, belong to the scan. They run in their own process group. When the scan gets SIGINT, SIGTERM or SIGHUP, or exits, it sends SIGTERM to each group, sends SIGKILL to the whole group after 3 seconds if anything in it is still running (also after the console itself has exited), and exits with 130, 143 or 129 only when every group is empty. A batched scan takes the first SIGINT or SIGTERM itself: it cancels its threads, writes the partial report with the status `interrupted`, stops the console, prints one `scan interrupted ... resume with: <command>` line and then exits with 130 or 143. If a group is still not empty after 10 seconds, the scan kills it, prints the leftover group ids and exits anyway. A second signal skips the wait for SIGTERM and sends SIGKILL at once. A console started this way also stops by itself when the scan process disappears, for example after SIGKILL. On every way it can end (normal end, error, signal, hangup, orphan) it first stops the other processes in its group, SIGTERM then SIGKILL after 3 seconds, and does not exit until they are gone or 10 seconds have passed (it then names the leftover process ids on standard error). What was reviewed so far stays in the ledger; continue with `--resume`. A console you started yourself is not touched.

One scan runs in one process. To split an audit across machines today, scan one folder per machine and read the reports together. Two processes must not `--resume` the same scan: both would run the same batches, and they write one database file. The [design note](https://github.com/0sec-labs/0security/blob/main/docs/design/scan-concurrency.md) describes a shared mode.

### Audit a very large codebase across machines

One scan is one process, so a 60-million-line audit does not fit in one: the measured 693 s per 35,000 lines at concurrency 8 is about 14 days (arithmetic, not a measurement of a large codebase). `--serve-ledger` and `--workers <n>` run in-process claim workers against one ledger, but they stay in one process on one machine. To spread across machines, split the work yourself:

1. Pin one commit. Check it out on every worker, and note the `git rev-parse HEAD`.
2. Cover the cheap part first. Review pull requests with `0security scan . --diff origin/main`, and run the pattern scanner over everything with `--prepass auto --scanner foxguard`. Neither needs a long model run.
3. Choose the riskiest folders: internet-facing services, authentication, parsing, deserialization, code that handles money or secrets. Run `0security scan <folder> --plan` on each (no model call) to see its batches and a rough cost.
4. Give every worker its own `HOME` (for example `HOME=/work/w1`) and its own folders, so no two processes share a findings database. Pass the model credentials to each worker. Run `0security scan <folder> --batches on --concurrency 4 --budget <usd> --format sarif -o w1.sarif`. Start with 4 and raise it only while no batch fails on a rate limit; workers on one provider account share one quota.
5. Finish a stopped worker with `--resume latest` from the same `HOME`. Never run two processes against one `HOME` or one scan.
6. Collect the SARIF files and read them as separate reports. [`findings import`](#import-findings-from-another-scanner) takes SARIF into one database; this was not tested with SARIF written by 0 itself. Each report states its own coverage; no report covers the whole codebase, and one flaw can be reported by two folders.

Not built: one ledger shared by workers on several machines, one coverage statement for the whole repository, and a ranking of folders by risk (the `--tiers` file lets you set a budget per folder by hand). See the [design note](https://github.com/0sec-labs/0security/blob/main/docs/design/scan-concurrency.md).

### Large Java projects

In a Maven or Gradle project, each batch stays inside one build module. A module is a directory with a `pom.xml`, `build.gradle`, `build.gradle.kts` or `settings.gradle` file. A file belongs to its nearest such directory. 0 checks only that these files exist. It does not read them.

Batches run module by module, in alphabetical order of the module path. Inside a module, entry points are batched in path order, so files of one package sit together. Each batch prompt names its module.

To keep ownership groups apart as well, pass an operator-maintained CODEOWNERS file:

```bash
0security scan ./repo --plan --codeowners ./approved-CODEOWNERS --format json
0security scan ./repo --codeowners ./approved-CODEOWNERS --batches on
```

The planner respects build-module boundaries and the last matching ownership rule. Unowned units still run. A group of helper files carries the union of its owners. Ownership labels group work; they never grant permissions, suppress a finding or restrict following relevant calls. No CODEOWNERS file is loaded automatically. In CI pass the trusted base branch's copy, and pass the same file again when resuming.

JSON plans include `ownership` groups. Scan JSON includes `coverage.batchRuns` for this invocation: module, owners, attempt count, summed attempt duration, thread IDs, reviewed/total units and actual reported cost. A cost of `null` means at least one attempted thread did not report its cost; retry waits are excluded from duration. Earlier invocations remain in the coverage ledger, while these measurements describe only the current invocation.

Run `--plan` to see the module map, with the files, entry points and batches of each module:

```bash
0security scan ./my-project --plan
```

`--resume` plans the units still pending by module again, so a later run continues module by module. It needs the same git HEAD, as for any resumed scan.

Limits: a module is not split by package, only ordered by it. 0 does not read `CODEOWNERS` or the module list in a `pom.xml`. Directories with no build file above them form one group of their own.

The report says plainly how much was reviewed:

```text
reviewed 41 of 57 entry points; 16 not reached (budget)
```

In JSON this is a `coverage` object with the counts, the counts by kind and the first entry points not reached. SARIF carries it in the run's `properties`. The exit code is 3 whenever anything is not reached, so a pipeline cannot read a partial review as a full one. Exit 3 means the scan is not finished. It does not mean the scan failed, and the findings so far are kept. A folder with no findings and entry points not reached has not been shown to be clean.

A job that should not fail on a partial scan adds `--allow-partial`. The exit code then follows the findings alone (0, or 1 with `--fail-on`). The JSON `status` is `partial` and `coverage` stays in the report, so nothing reads it as a full review.

When a scan stops early, it prints what stopped it, how much is left and the exact command that continues it. The same text is in the Markdown report, and in JSON as `coverage.stoppedBy` and `coverage.resume`.

```text
41 of 57 batches reviewed. Stopped by the $5 budget ($4.98 spent; the $0.02 left is too little for another batch); 16 of 57 entry points not reached.
Continue with: 0security scan /home/you/code/app --resume scan-1f3a9c  (reviews only the batches not yet reviewed; the ones already reviewed are not run or charged again)
Add --budget <usd> to allow more spend.
Spent $4.9800 of the $5 budget; 41 of 57 batches reviewed. Exit 3 = partial: the scan did not fail, but 16 of 57 batches are not reviewed, so the findings cover only the reviewed part. Continue with: 0security scan /home/you/code/app --resume scan-1f3a9c
```

The report names the budget as the reason only when the pool is used up. A batch that stopped at its own `--batch-ceiling` while budget was left is reported as that (`batch ceiling`), with the batch numbers and `--batch-ceiling` as the flag to change. In JSON, the totals are the cost members described under the JSON report below (`budgetUsd`, `spentUsd`, `costUsd`, `batches`, `partial`). `coverage.budget` adds the pool's detail under them: `runSpentUsd` (this run only; `spentUsd` adds all runs), `remainingUsd`, `batchCeilingUsd` and `perBatch` (each batch's `spentUsd`, `allowedUsd`, `attempts`, and `ceilingHit`). `coverage.notReviewed` lists each unreviewed batch with its reason.

Run that command, or use `latest` for the newest scan of the folder. A resume does not run or charge the batches that are reviewed. Each run has its own `--budget`; the scan's ledger adds up what the runs spent. Read the ledger with `--coverage`:

```bash
0security scan ./your-repo --resume latest
0security scan ./your-repo --coverage
```

To see the size of a scan before you run it, use `--plan`. It lists the entry points by kind, the batches `--batch-size` would make, whether `--batches auto` would batch the folder and a rough cost range. It calls no model and no scanner, and writes nothing. `--format json` prints the same as JSON.

```bash
0security scan ./your-repo --plan
```

The cost is a guess. It scales one measurement: about $0.035 per batch on a 40-file test app. Cost for large repositories is not measured. It varies 2 to 3 times with the code and the model, and larger files cost more, so treat the range as an order of magnitude and set `--budget` to what you accept to spend.

`--resume` runs only the pending entry points and reports the findings of every thread of that scan. It refuses when the folder's git HEAD changed since the scan began; `--force` continues anyway. `--coverage` prints the ledger: every unit with its status and the reason it was not reached.

The ledger is kept in the local findings database, so `--resume` and `--coverage` work from the machine that ran the scan. `--batches off` keeps one thread and prints no coverage. `--passes` does not combine with `--batches on` or `--resume`, and `--diff` does not combine with `--resume`.

The patterns over-match on purpose, and they cannot see a framework they do not know. A route they miss still falls into a group of other files, but that group gets less attention than an entry point.

### Read the JSON report

The JSON report has `schemaVersion: 1` and these fields:

- `status`: `complete`, `partial`, `budget_exhausted`, `timed_out` or `failed`. `partial` means entry points were not reached for a reason other than the budget or time limit, for example a batch that reached its ceiling. With `--allow-partial`, every early stop is `partial`; `coverage.stoppedBy` says why.
- With batches: `coverage` (`complete`, `statement`, `entryPoints` and `otherGroups` with `total`, `reviewed`, `pending` and `skipped`, `byKind`, `notReached`, `pendingUnits`) and every batch's `threadIds`.
- When the scan failed or stopped early: `failure` with a `cause` and a plain `message`, and `error` with the thread's own text. With batches, `coverage.retries` (retries allowed and used, and the cause of each) and `coverage.failures` (the batches that stayed pending, with the cause).
- `totals` (`total`, `bySeverity`, `dismissed`, `merged`, `unlocated`: see [How findings are counted](#how-findings-are-counted)), `counts` (the same numbers in the older shape), and the model's closing `summary`. A finding marked false positive (including the record a scan makes when it looked and found nothing), and a finding accepted or suppressed, stays in `findings` with its `status` and `dismissed: true`, and carries a suppression in SARIF. It is not counted in `totals`, does not fail `--fail-on` and is not annotated by Code Insights. The decision reads the stored status, never the wording of a title: a finding called "No vulnerability disclosure policy" is a finding. `unlocatedFindings` is `totals.unlocated`.
- Cost, the same for a scan in batches and a scan in one thread. **`costUsd` is `null` when any thread did not report its cost: `null` is not zero.** Use `costKnown` (a boolean) and `costLowerBoundUsd` (what the threads that did report add up to) instead of treating a missing total as free. The other members: `model`, `partial` (the scan stopped before it reviewed everything), `batches` (`reviewed` of `total`; a scan in one thread is one batch), `budgetUsd` (what the scan could spend) and `spentUsd` (what it has spent in all its runs, `null` when that is not known). `usage` has `costUsd` (the lower bound, exact when `costComplete` is `true`), `inputTokens`, `outputTokens`, `totalTokens` (`tokensComplete` is `false` when a thread reported none) and `threads` (`total`, and how many reported nothing).
- `warnings`: present when a scan found nothing and its tool calls never named some source files. It lists the files that were not opened. The status stays `complete`: the check reads the commands the model ran, so it can miss a file read by a method it does not recognise. Run the scan again, or use `--passes 2`.
- `target`: the folder's name, or the git URL without credentials. It is the same on every machine.
- With `--passes`: `passes` (asked for, finished, failed) and every pass's `threadIds`.
- For each finding: `severity`, `category`, `location` (path relative to the scanned folder, with start and end line), `evidence`, `foundInPasses` with `--passes`, and with `--rescan` `foundInScans`, `scansTotal` and `rescanStatus`. `cvssScore` and `suggestedFix` appear when the scan gave them. `suggestedFix` has `replacement` (code for the cited lines) and `explanation` (up to 600 characters of plain advice on what to change and why); either can be absent, and reports from older scans have no `explanation`.

A finding's `fingerprint` is a hash of its file and first line, so the same place in unchanged code keeps it from scan to scan. It is absent when the finding cites no location. A model does not cite exactly the same lines every run, so match findings between scans by file and nearby lines.

Get the same report later, in any format:

```bash
0security findings export --scan <scan id or thread id>
```

A scan in batches prints a scan id such as `scan-1a2b3c4d`; `findings export --scan`, `scan --resume` and `scan --coverage` take it, or the id of one of its batch threads, which names the whole scan. Exporting a scan merges the findings of every batch. An id that matches nothing is refused with the scan and thread ids that exist.

SARIF locations are paths relative to the repository, with forward slashes and never an absolute path or the scan's working folder; each carries `uriBaseId` `%SRCROOT%`, which the run declares in `originalUriBaseIds` as `./`. Review-check results are not findings and cite no file, so they stay without a location. Every result has a rule id, a level, a message (the description, else the title) and fingerprints. GitHub code scanning needs a location, so a finding that cites no file is left out of the SARIF of `scan` and `findings export` and counted in `runs[0].properties.unlocatedFindings` (and in the JSON and markdown reports). `--sarif-unlocated repo-root` writes it instead at `README.md` line 1, with the result property `syntheticLocation: true`. Line numbers above ten million are dropped.

#### How findings are counted

One function decides what a finding count is, and every output uses it: the scan JSON, the scan summary text, `findings export` in every format, SARIF, markdown, the exit code and Bitbucket Code Insights. They state the same totals in the same fields.

A finding is counted when it is in the list after the dedupe, is not dismissed (false positive, accepted risk or suppressed, including the record a scan makes when it looked and found nothing) and is not labelled out of the declared scope. Everything else still appears, and nothing is dropped silently:

| Field | What it is | Where the excluded ones appear |
|---|---|---|
| `total` | Counted findings | |
| `bySeverity` | `critical`, `high`, `medium`, `low`, `info` of the counted findings | |
| `dismissed` | Dismissed records | In the list with their `status` and `dismissed: true`; in SARIF with a suppression |
| `merged` | Findings folded into another by the dedupe | Named on the survivor (`alsoReportedAs`, `mergedFindingIds`, "Also reported as") |
| `unlocated` | Counted findings that cite no file and line | In the list; left out of SARIF unless `--sarif-unlocated repo-root`; counted, not annotated, by Code Insights |

The `findings` array of the scan JSON and of the export JSON holds the counted findings and the dismissed records (each dismissed one with `dismissed: true`), so its length is `totals.total` plus `totals.dismissed`; the merged ones are not rows, they are named on their survivor. A finding a thread stores after the scan has read it (a batch retried on another thread leaves the first one running) is still part of the scan: the scan reads the stored rows again when it finishes, as `findings export --scan` does. The markdown export's duration is the clock time from the first batch's start to the last batch's end.

Findings labelled out of scope are listed apart (`outOfScopeCounts`) and in none of these numbers. The scan JSON has the block as `totals`, SARIF as `runs[0].properties.totals`, the export JSON as `totals`, and the scan prints it as one line, for example `7 findings (2 high, 4 medium, 1 low); 1 dismissed, 3 merged, 1 without a location`. Code Insights reports the same totals and `unlocatedFindings`; it annotates only findings that have a file and a line, and it does not dedupe again. `--no-dedupe` keeps every finding, so `merged` is 0.

#### Findings that look like the same flaw

A scan merges two findings only when all of these hold: the same file, overlapping or identical lines, the same category and (when both have one) a shared CWE, alike titles (at least 0.5 similarity with a shared CWE, 0.6 without), and no different parameter or place named after "via", "in" or "through". The place alone never merges two findings, and a different category or CWE never does. Two more rules find one root cause that two runs worded differently; both still need the same file, overlapping lines and no different "via", "in" or "through" tail. The same site: the very same cited lines (at most 60), the same category and a shared CWE merge whatever the titles say, so one disabled CSRF filter reported for two routes is one finding. The same sink: the same category, or two categories of one family (a hardcoded secret, weak randomness and crypto misuse), at least two title words in common and at least three code identifiers in common (names such as `path.resolve` or `SECRETS.length` that the findings quote), so one hardcoded signing key filed twice under two categories is one finding. The overlapping site: overlapping (not identical) lines, the same category, a shared CWE and at least two title words in common (with no CWE on one side: the very same lines and three words), so one redirect reported three ways is one finding. Two categories of one access family (access control, authentication, information disclosure) merge when their titles are nearly the same. Titles that name different routes (`/cia/quiz`, `/northstar/go`) or products (`WebGoat`, `WebWolf`) never merge, and a route or name only one title carries must appear in the other finding's file path, description or evidence. The finding that is kept lists the ones it absorbed: `alsoReportedAs` and `mergedFindingIds` in JSON, "Also reported as" in the SARIF message and markdown, and `mergedFindingIds` in the SARIF result properties. `scan --no-dedupe` and `findings export --no-dedupe` keep every finding.

### Label findings by declared scope

```bash
0security scan . --scope SECURITY.md --fail-on high --format json
```

A finding that matches a vector the `## Scope` section of SECURITY.md lists as out of scope gets `scope: "out-of-scope"`, `scopeReason` and `scopeSource`. In the JSON report, `counts` covers the findings that are not labelled, `outOfScopeCounts` counts the labelled ones, and `scope` names the file and the vectors. Labelled findings stay in `findings`, after the others. They do not count toward `--fail-on`. When findings are in classes you have not declared, a scan on a terminal ends with one line that points to `0security threat-model --interview`. See [Declare what is in and out of scope](/threat-model-and-policy/#declare-what-is-in-and-out-of-scope).

### Plan a cryptography migration

`--skill crypto-migration` lists every cryptographic use: algorithm, key size, library, call site and what the output feeds. It separates quantum-vulnerable public-key crypto (RSA, ECDH, ECDSA, EdDSA) from weak classical crypto (SHA-1, MD5, DES, ECB, static IVs, hardcoded keys). It records one finding per site with a minimal `suggestedFix`.

```bash
0security scan ./your-repo --skill crypto-migration --format json -o crypto.json
```

The closing `summary` holds a migration plan: rollout order, key and data migration, versioned formats, hybrid mode (for example X25519 with ML-KEM-768) and tests. The skill does not install a post-quantum library or invent function names. Where it could not check a library's API in your code, the finding says so.

Fix one site at a time, each as a pull request (see [Fix a finding](#fix-a-finding)). Review each against the plan. A change to a wire or stored format needs the other side to accept both versions first.

### Scan a built artifact

`0security scan` reads a folder. Unpack the artifact into a new empty folder first, without running anything from it:

```bash
mkdir /tmp/artifact && cd /tmp/artifact
npm pack acme-utils@2.3.1 && tar -xzf acme-utils-*.tgz --no-same-owner   # npm package
pip download --no-deps --only-binary :all: acme-utils==1.0 -d . && unzip -q ./*.whl -d unpacked   # Python wheel
unzip -q app.jar -d unpacked                                                                   # jar
docker save acme/app:1.0 -o image.tar && mkdir image && tar -xf image.tar -C image             # image layers and config
mkdir rootfs && docker create --name tmp-export acme/app:1.0 && docker export tmp-export | tar -x -C rootfs   # image filesystem
docker rm tmp-export
0security scan /tmp/artifact/package --skill artifact-scan --budget 1   # the unpacked folder
```

Before you unpack an archive, list it with `tar -tzf file.tgz | head` or `unzip -l file.whl`. Look for absolute paths or `..` components. Recent GNU tar and Info-ZIP refuse them, but older versions may not. Do not extract with `sudo`, and use a disk with room for the contents.

Extracting as a normal user can drop setuid bits and ownership. A setuid file may then show only as a script that sets the bit itself. The skill checks both.

The skill checks:

- install scripts and startup commands
- embedded credentials
- setuid files
- unexpected native binaries
- URLs the code contacts
- debug leftovers
- shipped dependencies against the manifest

It runs `0security sbom generate` and `0security sbom check` on the folder, and `syft`, `trivy`, `file`, `strings`, `readelf` and `jq` if they are installed. It never executes anything from the artifact.

In a test on a planted npm package, the skill found all four planted problems in one run and three in another. A general scan found two. A clean result is not proof. Read what the summary says it could not check.

### Scan in CI

`0security scan` needs no sign-in and no desktop. In a CI job it starts its own console, scans, writes the report and stops the console. It needs a model connection: on a runner, an API key in the environment. `OPENAI_API_KEY` works with the default model. See [Models](/models/) for other providers.

```yaml
name: scan
on:
  push:
    branches: [main]
  schedule:
    - cron: "17 3 * * *"
jobs:
  scan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v4
      - run: curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
      - run: ~/.0/bin/0 scan . --format sarif -o scan.sarif --fail-on high --budget 3
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: scan.sarif
```

`--fail-on high` fails the job when a finding is `high` or worse. The exit code is `3` when the budget or time ran out, and the report is partial. `if: always()` uploads the report either way.

The SARIF has paths relative to the repository root, the category as the rule, and a location-based key. Findings attach to the right lines in code scanning wherever the runner checked out the code.

Plan for these:

- A scan stops at `--budget` (default 5). Small projects cost cents and take about a minute. A large one takes minutes and uses the budget. Run it on pushes to the main branch or nightly, not on every pull request.
- Two runs on the same commit do not find exactly the same set. Serious issues come up reliably, the rest less so. A green scan is not proof.
- `--passes 3` runs the scan three times at once (up to 5), each with a third of the budget, and merges the findings. Each finding says how many passes found it. One that all passes found is the most certain.
- `install.sh` installs the latest release. To pin a version, set `RELEASE_BASE_URL` as described in [Install a specific version](/#install-a-specific-version).

## Import findings from another scanner

Import a SARIF 2.1.0 file, or read a repository's alerts from GitHub. Nothing in the file is executed. To bring in results from Nuclei, ZAP or Strix, see [Use Nuclei, ZAP or Strix](/use-dynamic-scanners/).

```bash
0security findings import ./other-scanner.sarif --tool "Other scanner"
0security findings import --github acme/app --types code-scanning,dependabot
```

Each result becomes a finding that keeps the scanner's name, rule, severity, CWE, file and line. Importing the same file again changes nothing. Imported findings are marked discovered and unverified.

`--github` runs `gh api` with your own `gh auth login` session. The 0 GitHub connector is not used. Secret alerts record the type and validity, never the secret value. Use `--state` (`open`, `dismissed`, `fixed` or `all`) and `--ref` to narrow the alerts.

Stop a running console on the same database before you import. See [findings import](/commands/#findings-import) for every option.

### Migrate from SonarQube

SonarQube Community Edition has no SARIF export, and Developer Edition and above can export SARIF directly (use that file as is). For the other editions, 0 ships a small converter, `scripts/sonar-to-sarif.mjs`, in the repository. It needs only Node and reads JSON files you saved yourself. 0 does not contact your SonarQube server, and nothing is sent anywhere.

Fetch the issues with your own token, one page at a time (`ps` is at most 500; repeat with `p=2` and so on while `paging.total` is larger):

```bash
curl -s -u "$SONAR_TOKEN:" "https://sonar.example.com/api/issues/search?componentKeys=my-project&ps=500&p=1" -o sonar-issues-1.json
curl -s -u "$SONAR_TOKEN:" "https://sonar.example.com/api/hotspots/search?projectKey=my-project&ps=500&p=1" -o sonar-hotspots-1.json
```

Convert, import, and use the same file as the known set:

```bash
node scripts/sonar-to-sarif.mjs sonar-issues-1.json sonar-hotspots-1.json -o sonar.sarif
0security findings import sonar.sarif --tool SonarQube --root .
0security scan . --known sonar.sarif
```

The converter maps:

- the rule key to the rule id, and `BLOCKER` or `CRITICAL` to error, `MAJOR` to warning, `MINOR` or `INFO` to note (hotspots use their vulnerability probability: high, medium, low);
- the component `project:path/File.java` to the repository-relative path `path/File.java`, with `textRange` as the line range. It refuses a path that is absolute or contains `..`;
- the issue key to a fingerprint, and the type, severity, status and tags to result properties.

Issues with status `RESOLVED` or `CLOSED` and hotspots that are `REVIEWED` are left out; add `--keep-resolved` to keep them. Limits: Sonar quality gates are not mapped. No other status is carried over, so accepted and false-positive issues come in as ordinary findings and nothing is suppressed because Sonar accepted it. Sonar comments and assignees are not imported. A project-level issue with no file is imported without a location and is never matched by `--known`. Run the converter from the folder you scan, or pass `--root`, so the paths line up.

## Dependencies

Check the packages your project uses against known advisories, import the results as findings, and fix them with a version bump. [Dependency audit](/dependency-audit/) covers every check, including licenses and newer versions.

```bash
0security sbom generate . -o sbom.cdx.json
0security sbom check sbom.cdx.json --format sarif -o deps.sarif
0security findings import deps.sarif
```

Each finding is one package and one advisory. It shows the severity, the fixed version and the lockfile it came from. A malicious package is a critical finding.

To bump a package, fix the finding:

```bash
0security findings fix 3f2a --test "npm test"
```

The fix raises the package to the lowest fixed version in the manifest, and refreshes the lockfile with your project's own package manager when it is installed. It changes nothing else.

For a Maven or Gradle project, add `--resolve` to get the transitive packages and the versions your build picks. This runs your `mvn` or `gradle`, so it asks first. See [sbom generate](/commands/#resolve-maven-and-gradle-dependencies).

```bash
0security sbom generate . --resolve --allow-build-tools -o sbom.cdx.json
```

For a Maven fix, 0 changes the version where it is set: the pom, a property, or a `dependencyManagement` entry. For Gradle it changes the version catalog or a literal in the build script. It uses the lowest fixed version from the finding and never invents one. It never lowers a version.

When the repository sets the version itself, 0 makes this edit without a model call, and the pull request says so. When the version comes from a parent POM or BOM outside the repository, a variable, a range or a transitive package, a model makes the change with the `java-dependency-fix` skill. Check the result with your own build:

```bash
0security findings fix 3f2a --test "mvn -q test"
```

When no change can be made, or the advisory names no fixed version, 0 opens no pull request. It prints an advisory note instead and adds it to the `--format json` output as `advisory`. The note names the dependency and advisory, the build file, why nothing changed and what to do next.

To estimate whether your code calls the vulnerable part, run the experimental `dependency-reachability` skill. Give it the advisories as context. This is two commands, because the scan needs a model and `0security sbom check` does not:

```bash
0security sbom check sbom.cdx.json --format json -o advisories.json
0security scan . --skill dependency-reachability --context advisories.json
```

Each advisory gets a verdict: reachable, not-reached or cannot-tell, with the file and line it rests on. The verdict is a model's reading of the code, not a proof. It can be wrong in both directions, and not-reached does not mean safe. See [scan a folder](#scan-a-folder) for the scan options.

On one planted Node app (an old lodash with one vulnerable function called, and an old package imported but never used), seven advisories got six correct verdicts and one cautious cannot-tell in the second run. The first run recorded only five of the seven. That is one small fixture and two runs, so it says nothing about accuracy on your code.

Add `--outdated` to `0security sbom check` to list newer versions. These are notes, not findings.

### AI-written code and invented packages

AI coding tools sometimes write dependency names that do not exist. Attackers register those names, so the next install pulls their code. In a study of 16 models and 576,000 code samples, about one in five recommended packages did not exist ([Spracklen et al., USENIX Security 2025](https://arxiv.org/abs/2406.10279)). Check a lockfile for names that are missing, brand new or close to a popular package:

```bash
0security sbom check sbom.cdx.json --registry
```

See [sbom check](/commands/#sbom-check) for the rules, the skipped private packages and what goes over the network.

## Check findings for false positives

`0security findings verify` is experimental. It re-checks findings with a fresh thread for each one. The thread gets only the finding's own text, reads the code itself, and tries to build a concrete attack. It judges the code at the cited place, not the finding's wording: when the finding names the wrong source or algorithm but the code is weak anyway, the verdict is true-positive and the reasoning says what the correct one is. It stores a verdict next to the finding: true-positive, false-positive, fixed, uncertain or duplicate, with a confidence (high, medium or low) and whether the finding's claim matched the code. Both are optional: verdicts stored by older versions have neither, and `findings show` and `--format json` print them when present.

Pass the folder that was scanned, so the threads can read the code:

```bash
0security findings verify --severity high,medium --folder ~/code/app
```

`0security findings list` and `0security findings show` then print a line such as `verified: likely false positive`. The verdict is advice. The finding's severity and status do not change, and the thread's own severity is stored apart as an advisory severity. A thread that returns no verdict is recorded as uncertain.

To suppress what the threads call false positives, add `--apply`:

```bash
0security findings verify --apply --folder ~/code/app
```

With `--apply`, critical and high findings are never suppressed: a person decides those. A finding of lower severity is suppressed only when the verdict is false-positive, the thread's confidence is high, the finding's claim matched the code, and the verdict cites a control at `path:line` that exists in the folder. The suppression note starts with `False positive (model-verified):`. Undo it with `0security findings reopen`. Without `--apply`, no status ever changes.

The verifier judges the code at the cited place, not the source, algorithm or variable the finding names: a finding that names the wrong source can still be real, and the reasoning then says what the right one is. The verdict also records a confidence (high, medium or low) and whether the finding's claim matches the code, and `findings show` prints both. Verdicts stored earlier have neither. Use them to keep low-confidence false-positive verdicts for a human instead of trusting them. This change has not been measured yet: the benchmark re-run that would show whether it keeps more real findings has not been done, so do not read it as an accuracy gain.

A re-run skips findings that already have a verdict. Add `--force` to check them again. The model can be wrong in both directions, so read the reasoning in `0security findings show` before you rely on a verdict. See [findings verify](/commands/#findings-verify) for budgets and stop rules.

### Replay a finding against a running preview

`findings verify --live` is experimental and sends no model traffic. It replays a finding's replay recipe against a preview, staging or local app and records a live verdict: `confirmed`, `not-reproduced` or `blocked`. The live verdict is stored apart from the code-based one and changes no severity or status. `not-reproduced` means the request ran and the match did not hold; the preview may lack the data, auth or config, so it does not mean false positive. `blocked` means nothing was concluded: the scope guard refused, the ownership proof failed, the request budget ran out, the target answered 429, a redirect left the origin or the target was unreachable.

A recipe is never read from the scanned repository or a SARIF file: only you attach one, with `--recipe`. A recipe is data, not a script: an HTTP method, a relative path and optional headers, an `expect` matcher (`status`, `body-contains` or `header-equals`), and optional `baseline` and `control` requests. The match must hold on the attack and not on the baseline or control. `GET`, `HEAD` and `OPTIONS` run by default. `POST`, `PUT`, `PATCH` and `DELETE` need `--allow-mutating <host>` typed for this run, and only on a target tagged `preview` or `local` (staging and production are refused). On a non-local host a configured, valid ownership proof is also required, and `--skip-ownership-proof` does not waive it. A recipe has no request body, so these methods send an empty body. Every mutating request is recorded in the finding's live record (time, method, host, path without the query string, status code), never a body, header or credential. Absolute URLs, header injection, unknown methods and oversized values are rejected. A header value may contain `$NAME` or `${NAME}`, alone or inside a larger value, and each is read from your environment at replay time (for example `Authorization: Bearer $ZERO_LIVE_TOKEN` with `ZERO_LIVE_TOKEN=<token>`, or the whole value `$ZERO_LIVE_TOKEN`). Only `ZERO_LIVE_*` variables and the names you list under `allowEnv` in the targets file can be read, in either form; any other name blocks the check, so a recipe cannot send your other secrets to the target. Credential headers (Authorization, Cookie, API key and token headers) must contain a reference and only a short label around it such as `Bearer ` or `session=`, never a literal secret: `Bearer abc` is rejected. `findings show --json` and the web console (as `live: not-reproduced on <origin>, <date>` on the finding) show only the live verdict, origin, time and the trimmed evidence; the recipe (path, header names, matcher text) stays in the database and is not printed, exported or served. The stored evidence excerpt has every value the run sent (each expanded variable and the whole expanded header), and Authorization, Cookie and Set-Cookie values, removed.

```json
{ "path": "/api/debug?user=1", "expect": { "type": "body-contains", "text": "session_secret" }, "control": { "path": "/api/debug" } }
```

List the origins you may test in a targets file, one exact origin each, tagged `preview`, `staging`, `local` or `production`, with an optional `rateLimit` (requests per second, at most 5) and `requestBudget`:

```yaml
allowEnv: [PREVIEW_BYPASS_TOKEN]   # optional: variables beyond ZERO_LIVE_* that a $NAME header may read
targets:
  - origin: https://pr-42-acme.vercel.app
    kind: preview
    requestBudget: 20
```

A public `preview` or `staging` host also needs an ownership proof, and a `production` target always does:

```yaml
targets:
  - origin: https://pr-42-acme.vercel.app
    kind: preview
    proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_ACME }
```

Set `ZERO_LIVE_PROOF_ACME` to a secret value in the environment where you run the check, and have the app serve that exact value (surrounding whitespace is ignored) at `<origin>/.well-known/0security-live-verify.txt`: a plain `GET` that answers `200` with a body of at most 256 bytes. Before any replay the check fetches that file through the same scoped fetch (GET only, no redirect off the origin) and compares it with the token in constant time. If the file is missing, too large, redirects off the origin or does not match, every finding for that origin is `blocked` with the reason and nothing else is sent. `tokenEnv` must be a `ZERO_LIVE_*` variable or one listed under `allowEnv`. The token is never printed, stored or sent anywhere except as the file you serve; it is also removed from stored excerpts if a response echoes it. Generate it per preview and serve it from a deploy-time file or route, for example `echo "$ZERO_LIVE_PROOF_ACME" > public/.well-known/0security-live-verify.txt`.

The proof shows that whoever ran the check controls a path on that origin. It does not show the app is safe to test: a preview can still share a database or third-party API with production. A `local` target never needs a proof. `--skip-ownership-proof` runs a public `preview` or `staging` host that has no proof entry, for this run only; it is the weaker option because nothing then shows you control the host, and it does not waive the proof for `production` or hide a declared proof that fails.

```bash
0security findings verify <finding> --live https://pr-42-acme.vercel.app --targets targets.yaml --recipe recipe.json
0security findings verify --live https://pr-42-acme.vercel.app --targets targets.yaml --acknowledge-host pr-42-acme.vercel.app
0security findings verify <finding> --live https://pr-42-acme.vercel.app --targets targets.yaml --acknowledge-host pr-42-acme.vercel.app --allow-mutating pr-42-acme.vercel.app
```

`--recipe` attaches the recipe to one finding first; the second form replays every finding that has one. The URL's origin must equal a listed origin. A public host also needs `--acknowledge-host <host>`, typed for this run, even though the file lists it; local and private hosts do not. A `production` target is refused unless you type its host for this run with `--allow-production <host>`, and it also needs the ownership proof. A mutating method also needs `--allow-mutating <host>` on a `preview` or `local` target only. Link-local and metadata addresses are always refused, a redirect to another origin is refused (the check is blocked), the connection goes to the address that was vetted so a DNS change cannot redirect it. A preview can share a database or third-party API with production, so even a `GET` can have side effects: use previews with disposable data.

## Scan, then verify

`findings verify` works on leads from any scanner: the built-in scan, or SARIF from CodeQL, Semgrep and others through [`findings import`](#import-findings-from-another-scanner). Keep true-positive and uncertain. See [Triage findings from any scanner](/triage-any-scanner/) for the steps, the measured results and their limits.

## Fix a finding

0 fixes a finding in a separate git work tree, so your checkout is never touched. It runs your checks, commits on a branch named `0/fix-<id>` and opens a pull request. The pull request is a draft when a check fails or when you gave no `--test`. A draft means the change is not verified. Add `--ready` to open it ready for review without checks. The command exits 0 when a change was committed and no check failed, so with no `--test` exit code 0 does not mean the change was checked.

```bash
0security findings fix 3f2a --test "npm test"
```

The pull request description states the checks from what 0 recorded: each `--test` command and whether it passed or failed, and a "Recorded by 0" line that says so again next to the explanation. 0 does not record CI, and says that. The model's explanation sits under a heading that says it is not a check result. A sentence in it about what was committed, pushed, published or opened (for example "No commit or publication was made") is always removed, because 0 does those steps and the description says so. A sentence in it that claims tests passed, CI is green or the change is verified is removed unless every recorded check passed (a CI claim is always removed), and the description says how many were removed. This holds for `bodyTemplate` layouts too, because the recorded line is part of `{summary}`.

Nothing is pushed to the base branch and nothing is merged. Running the command again updates the same pull request. It edits files on this machine, so it needs the local console.

To work through many findings, batch them. Each gets its own branch and pull request, and you get a report:

```bash
0security findings burndown --severity high,critical --test "npm test" --dry-run
```

Drop `--dry-run` to start. A re-run skips findings that already have a pull request; `--retry` works on them again. Other limits: `--concurrency` (1 to 4, default 1), `--per-fix` (default $3), `--max-consecutive-failures` (default 3) and `--max-failure-rate` (default 0.5). See [findings fix](/commands/#findings-fix) and [findings burndown](/commands/#findings-burndown) for the policy file, budgets and stop rules.


### Match your pull request conventions

Set a title template, branch prefix, labels, reviewers, a draft rule and a footer in your policy file, so fix pull requests follow your process. See [pull request conventions](/commands/#pull-request-conventions).

### Show how many fixes were accepted

After a fix or a burndown, write a report of the outcomes:

```bash
0security findings export-fixes --check-merged -o ./fix-report
```

It lists each fix with its pull request and checks, and counts how many were merged. See [findings export-fixes](/commands/#findings-export-fixes).

### Count findings across repositories

Write one export per repository, then roll them up:

```bash
0security findings rollup --export api.json --repository api
0security findings rollup api.json web.json --format html -o rollup.html
```

The result counts open findings by severity, category, age and owner. See [findings rollup](/commands/#findings-rollup) for the export format and the counting rules.

To see the change since an earlier run, pass that run's export:

```bash
0security findings rollup api.json web.json --since last-month.json
```

It shows findings opened, fixed and net per severity and per repository. To group by team and tier, add a labels file with `--labels labels.yaml`. To count another scanner's SARIF file, name it as an input:

```bash
0security findings rollup scanner.sarif --repository api --labels labels.yaml
```

## Verified fixes

A verified fix is a fix whose checks ran in a container with no network. The pull request says so only when every check passed there.

```bash
0security findings fix 3f2a --test "mvn -q test" --sandbox docker --sandbox-image maven:3-eclipse-temurin-21
```

Without `--sandbox`, your `--test` commands run on your machine with your privileges. They can read your files and use your network. With `--sandbox docker`, 0 copies the fix work tree into a folder without its git data and runs each command in a container from the image you name. The container has:

- no network
- 4 GB of memory, 2 CPUs and 1024 processes
- no Linux capabilities, and no new privileges
- none of your environment variables
- a 10 minute limit and 4 MB of output

When a check passes, the pull request body reads "Verified in a sandbox: maven:3-eclipse-temurin-21, network off." A failed check makes the pull request a draft, as without a sandbox. A Docker error is a failed check, never a pass. The work tree on your machine does not change while the checks run.

The model is told not to run builds or tests itself in this mode. It edits files, and the sandbox runs the checks.

The image must hold the tools and the dependencies the tests need, because the container has no network. Build an image with your dependencies cached in a folder any user can read. Or pass `--sandbox-network` to let the container download dependencies. The network is then on, and the pull request says "network on".

### Download dependencies first

To keep the checks offline without building your own image, add a setup step. It runs once with the network on and downloads dependencies into a cache. The checks then run with the network off and reuse the cache.

```bash
0security findings fix 3f2a \
  --sandbox docker --sandbox-image maven@sha256:<digest> \
  --sandbox-setup "mvn -q test" \
  --test "mvn -o test"
```

The setup step runs the tests once, with the network on. That downloads the test runner Maven loads when the tests start, which `mvn dependency:go-offline` does not fetch. With `go-offline`, the offline check fails with "surefire-junit-platform ... has not been downloaded". Setup runs your build with the network on, so use it only on code you trust.

Before the checks, 0 runs a canary in the same container settings. It passes only when the container has no network interface other than loopback. If setup or the canary fails, the checks do not run and the pull request is a draft. The cache folder is deleted when the run ends. You cannot combine `--sandbox-setup` with `--sandbox-network`.

Name the image by digest to pin it. A tag such as `maven:3-eclipse-temurin-21` can change. The pull request says whether the image is pinned. Get a digest with `docker buildx imagetools inspect <image>`. The Maven recipe was run with `maven@sha256:6fdc855a6ed81d288ca7ca37ac6ff5e9308b612485c0801d70b25a858c83d237` (Maven 3.9.11, Java 21.0.9, arm64, 833 MB).

The first run pulls the image if it is not on your machine. A Maven JDK image is several hundred megabytes, so the Docker VM needs that much free disk. A full disk makes the pull fail, which counts as a failed check.

Docker pulls the image when it is not on your machine. Use a local image if nothing may be pulled. On macOS and Windows, Docker runs in a VM, so 0 copies the work tree under `~/.0/sandbox`. Set `ZERO_SANDBOX_DIR` to another folder your VM shares.

Limits:

- The sandbox is Docker's isolation. A flaw in Docker is outside what this gives you.
- The setup step, canary and offline test were run for real on a one-module Maven project with a JUnit 5 test and a direct `commons-text` dependency, on Docker through Colima. Gradle, multi-module builds and private registries were not run.
- Disk use inside the container is not limited.
- The checks run in a copy, so files they write (such as build output) are not in the commit.
- `--sandbox smolvm` runs the checks in an offline microVM on a Linux KVM host with the operator-approved image (`ZERO_SMOLVM_IMAGE`); it takes no `--sandbox-image`, `--sandbox-network` or `--sandbox-setup`. The rest of this section describes `docker`. Private-repository credentials are not passed into the container.
- `0security findings burndown` does not take `--sandbox`.

## See what runs cost

Each scan, fix and verify run records its cost, duration and counts on your machine. Read the summary with:

```bash
0security findings metrics --since 7d
```

It shows cost per proposed fix and the share of proposed fixes whose checks passed. Add `--command fix` to look at one command, or `--by week` or `--by model` to compare weeks or models. To export, add `--format json`, or `--format csv` with `--by`. See [findings metrics](/commands/#findings-metrics).

To give a command a default budget and model, set them per workflow in your [settings file](/configuration/#set-a-budget-and-model-per-workflow). A flag on the command line wins.

## Export and share

Export saved findings as JSON, Markdown or SARIF:

```bash
0security findings list 3f2a 91bc --format sarif -o findings.sarif
0security findings list --format md -o report.md
```

Without `-o` the report goes to stdout. `0security findings export` also writes HTML, PDF and a DefectDojo import file (`--format defectdojo`), and a folder for judging findings by hand (`--format sheet`). The app exports the first five formats.

A full report carries evidence, proof-of-concept steps and descriptions that can quote source code or secrets. Check it before you share it.

To bring a report into the app, use `0security findings list --import ./report.json --db-path <db>`. Imported findings are marked discovered and unverified.

## Judge findings by hand

To judge a scan's findings yourself, or to compare tools, write an evaluation sheet. It is one folder:

```bash
0security scan ./repo --evaluation-sheet ./sheet                      # scan, then write the sheet
0security findings export --scan <scan-id> --format sheet -o ./sheet --source ./repo   # later, from stored findings
```

| File | What it holds |
| --- | --- |
| `review.csv` | One row per finding: id, severity, location, title, category, verification verdict, fix explanation, business-context rank and the description. The columns `true positive`, `false positive`, `unsure` and `notes` are blank for the reviewer. |
| `findings.json` | The same findings with every field, in the same order. |
| `run.json` | The exact command, the CLI version, the repository commit, the model, the version of each pattern scanner that ran, the cost, the time, the scan status and the coverage statement. |
| `README.md` | The same facts in words, and the rule below. |

The sheet is for human judgement. It is not an accuracy result. It does not say how many findings are right or what the scan missed, and one reviewer on one small repository gives an opinion, not a measure of a tool.

Rows are ordered by severity, then path, then line. A finding without a location comes last in its severity and says so. Each row has a short stable id made from what the finding is and where it is. The verdict column says what checked the finding (a reproduction, an executed script, a source check) or `not verified`. A matched script is not proof, because the model wrote it. The business-context rank is the position in the order you declared with `--business-context`; it never changes severity.

Two reviewers can confirm they judged the same output by comparing the list hash, the SHA-256 of `findings.json`. It is in the README, in `run.json` and, shortened, in the last column of every CSV row.

Spreadsheets run formulas, and a finding's title or description comes from a model reading code. Any cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe, so it opens as text. The CSV starts with a byte order mark so Excel reads unicode correctly.

Building the sheet calls no model. `scan --evaluation-sheet` checks the folder before the scan starts and refuses a folder that already has files, so a refusal costs nothing. Add `--overwrite-sheet` to replace the four sheet files in such a folder; other files are left alone. The sheet folder must be outside the scanned folder. A sheet rebuilt with `findings export` cannot know the cost, model, scanner versions or coverage, because the findings database does not keep them. It writes `not recorded` for each. The sheet can quote the scanned code; treat it like the repository. For a worked comparison, see [Compare tools on one repository](/compare-tools/).

## Send findings to GitHub

Mirror findings into a repository's issues, so the team triages them next to the code:

```bash
0security findings issues --repo acme/app --dry-run     # print the plan, change nothing
0security findings issues --repo acme/app               # create and sync issues (needs `gh` signed in)
```

Each finding gets one issue, matched on later runs by a hidden marker in its body, so a re-run updates and never duplicates. Accepted, suppressed and fixed findings close their issue with a comment. A finding that comes back reopens it.

`--min-severity` (default `medium`), `--max` (default 25 changes per run) and `--delay` keep it inside rate limits. Findings labelled out of scope by a declared scope get no issue; `--include-out-of-scope` opens issues for them too.

An issue holds only the title, severity, category, location, the attacker-impact sentence and the status. Evidence, requests, responses and proof-of-concept steps are never copied, because they can quote code or secrets. Read them locally with `0security findings show <id>`. Report text is neutralised, so a finding cannot mention a person or reference another issue.

To show findings in the Security tab instead, upload a SARIF file:

```bash
0security findings upload scan.sarif --repo acme/app
```

Results labelled out of scope are left out of the upload. Add `--include-out-of-scope` to send them.

## Collect evidence and report an exploited vulnerability

Write findings with triage state, SARIF, an SBOM and fix branches into one folder. The folder has a README that says what it does not show.

```bash
0security findings evidence ./evidence --repo .
```

To draft a report about an actively exploited vulnerability for a person to review and submit:

```bash
0security findings report-draft 3f2a --stage early-warning
```

Stages are `early-warning`, `notification` and `final`. Neither command claims compliance. See [Collect evidence and draft vulnerability reports](/ci/#collect-evidence-and-draft-vulnerability-reports).

## Limits

- A finding without reproduced evidence is a lead. Check its status and evidence before you report it.
- Fingerprint grouping can merge or split issues imperfectly. Findings without a fingerprint stay separate.

