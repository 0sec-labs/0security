---
title: Findings
description: Review, triage, verify and export findings in the browser app or from the CLI.
tableOfContents:
  minHeadingLevel: 2
  maxHeadingLevel: 2
---

Use **Findings** to review evidence from threads, scans and Sentinels. Findings cover code, dependencies and SBOMs, AI apps and agents, infrastructure, CI configuration and built artifacts. Duplicate findings share a fingerprint and a triage decision.

## Review findings in the app

1. **Find an issue.** Open **Findings** and switch between list and board views. Choose **All**, **Needs review** or **Closed**. Search or filter by severity and status.
2. **Read the evidence.** Open a finding to see its evidence, severity, triage state and source thread. Use **Code location** to read the stored `path:line` and suggested replacement without opening the file. To share the finding, use its stable URL at `/findings/<fingerprint>`.
3. **Triage the finding.** Choose **Accept** or **Dismiss** and add a note if needed. Use **Undo** to reset. While a finding needs review, you can move it to **Done**, **Cancelled** or **Accepted**.
4. **Hand it off.** Choose **Verify in a thread**, **Fix in a thread** or **Investigate in a thread**. Find the CLI equivalent under **Terminal command**. **Re-verify** starts a new verification thread and keeps the current status.
5. **Review the fix.** In **Fix**, check the branch recorded by `0security findings fix`, pull request, draft state and local `--test` results. You can see the diff if the branch is local. Use **Refresh CI** to update **Code-host CI** when the host reports a status.
6. **Export or act in bulk.** Export JSON, Markdown, HTML, SARIF or PDF from the finding or the list’s **More actions** menu. Select multiple findings to change status, dismiss, export or add them to a thread together.

## List and inspect findings

List findings from the local database, filter by severity and triage, or open one by ID.

```bash
0security findings
0security findings --severity high --triage new
0security findings show 3f2a
```

Use `findings` as shorthand for `findings list`. Add `--all` to see individual rows or `--db-path <file>` to read another database. You can use a unique ID prefix.

| Filter | Values |
|---|---|
| `--severity` | `critical`, `high`, `medium`, `low`, `info` |
| `--status` | `discovered`, `verified`, `confirmed`, `scored`, `reported`, `fixed`, `false-positive` |
| `--triage` | `new`, `accepted`, `suppressed` |
| `--category` | A [category](#finding-categories) |
| `--scope` | `in`, `out` or `all` (default) |
| `--limit <n>` | Default 50 |

To list one scan and merge its batch threads, use `--scan <scan or thread id>`. You can use the same option with `findings export --scan`. Filters narrow the entries below the header. The header still shows totals for the entire scan.

## Rank findings by what matters to you

A business context file tells 0 which code matters most, so commands order findings and say why. Write a JSON file outside the repository you scan:

```json
{
  "entries": [
    { "match": "src/payments/**", "tags": ["payments", "personal-data"], "note": "card checkout" },
    { "match": "examples/**", "tags": ["non-production"] }
  ],
  "repositories": {
    "acme/api": [{ "match": "src/auth/**", "tags": ["internet-facing"] }]
  }
}
```

```bash
0security findings list --context context.json
0security config set findingsContext ~/security/context.json
0security findings context check context.json
```

`--context` wins over the setting. Only you can set `findingsContext`; a project cannot. For `scan` the flag is `--business-context <file>`, because `scan --context` is the threat model.

- `match` is a path or glob tested against the cited file. An entry with no `match` covers every finding, including findings with no file.
- `repositories` keys are names or globs, matched against `--repository`, else the git remote of the current folder (for `scan`, of the scanned folder; for `rollup`, of each row).
- Tag steps: `internet-facing`, `payments`, `personal-data` and `operationally-critical` are +1; `internal-only` is -1; `non-production` is -2. Steps add up, clamped to -2..+2. Override with `"weights": { "payments": 2 }` (whole numbers, -2..2).
- The file is read only from the path you name, never from a scanned repository. Limits: 64 KB, 500 entries, globs only.

The context changes order and adds a reason. It never changes severity, hides a finding, changes what a fix may do, or changes `--fail-on` and exit codes. A share-safe `reports export` is ordered but leaves out the reasons. It applies to `findings list`, `show`, `export`, `burndown`, `export-fixes`, `report-draft`, `rollup`, `reports export`, `scan` and the Findings page (**Business priority** sort).

`findings context check` lists which rules match which findings. It exits 0 when every applicable rule matches, 1 when one matches nothing, 2 when the file is invalid.

## Finding categories

Each finding has one category: the kind of flaw. It is the SARIF rule id and the `--category` filter. If the model picks a catch-all or an unknown label, 0 files the finding under the class its CWE or title names; a specific category is kept.

| Category | What it is |
|---|---|
| `broken-access-control` | Missing or wrong authorization, IDOR, unprotected destructive route |
| `broken-authentication` | Session fixation, weak password policy, user enumeration, auth bypass |
| `mass-assignment` | A request sets fields it should not |
| `csrf` | State-changing request with no anti-forgery check |
| `open-redirect` | Redirect to a caller-chosen address |
| `xxe` | XML parser resolving external entities |
| `hardcoded-secret` | Key, secret or credential in source, or a seeded default account |
| `insecure-randomness` | Predictable token, id or seed |
| `insecure-storage` | Plaintext password or sensitive value |
| `insecure-transport` | Data or database link without TLS |
| `missing-rate-limit` | No limit on guessable attempts |
| `sql-injection`, `command-injection`, `code-injection`, `path-traversal`, `xss`, `ssrf`, `unsafe-deserialization`, `prototype-pollution`, `regex-dos`, `cors` | Injection and request classes |
| `information-disclosure`, `security-misconfiguration`, `crypto-misuse`, `denial-of-service`, `missing-validation` | General classes, used when nothing more specific fits |
| `known-vulnerable-package`, `supply-chain`, `policy-violation` | Dependencies, build pipelines, written rules |
| `prompt-injection`, `jailbreak`, `system-prompt-extraction`, `data-exfiltration`, `tool-misuse`, `output-manipulation`, `encoding-bypass`, `multi-turn` | Attacks on AI applications |
| `heap-overflow`, `out-of-bounds-read`, `out-of-bounds-write`, `use-after-free`, `stack-buffer-overflow`, `null-pointer-deref`, `null-deref`, `integer-overflow`, `integer-truncation`, `race-condition`, `toctou`, `type-confusion`, `double-free`, `format-string`, `uninitialized-memory` | Memory safety and concurrency |
| `other` | Nothing above fits |

## Triage a finding

Status is what automation established: `discovered` is a candidate, `confirmed` means the scanning Agent judged it real (a model's judgment, not a check), `verified` is reserved for a check 0 ran itself (see [Verified and Not verified](#verified-and-not-verified)), and `false-positive` was rejected. Triage is your decision: `new`, `accepted` or `suppressed` (shown as **Dismissed**). Accepting does not verify; suppressing does not make a finding false.

A finding a model rejected is kept, not deleted: the scan marks it `false-positive` (with its reason when it gave one), and `findings verify --apply` suppresses it and stores the verdict. `0security findings list --rejected` lists them with the reasoning, and `findings show` prints it. Reports, exports, SARIF and the exit code do not count them. A wrongly rejected one comes back with `findings reopen`.

```bash
0security findings update 3f2a --status suppressed --note "Test-only endpoint"
0security findings update 3f2a --status false-positive --reason "Echo endpoint only exists in test fixtures"
0security findings update 3f2a --status open
```

`open` resets the finding. A false positive stays suppressed across scans of the same code. For standing context such as "the public API allows CORS on purpose", write it in `~/.0/AGENTS.md` or the per-workspace file.

### Accept a risk

When you accept a risk, give a reason and an expiry. List expiring risks to see what needs review soon.

```bash
0security findings update 3f2a --status accepted --reason "Fix scheduled, SEC-142" --expires 90d --approver "security lead"
0security findings list --expiring 30
```

- Give `--expires` a date (`2026-12-31`) or a duration (`90d`). The finding reopens in lists, exports and the next scan after it expires.
- Enter an approver label. 0 does not check it against a login. Every change goes to the audit log.
- Check JSON, Markdown or `findings evidence` for the reason, expiry and approver. SARIF adds a `suppressions` entry to hide the result in code scanning while the acceptance lasts.

## Verified and Not verified

Verified means 0 ran a check itself and it passed: in a container on a copy of your changes, network off, after the Agent says it is done. The Agent cannot mark anything Verified. A fix shows one line:

```
Verified by: zizmor passed, 4 findings to 0 (14.2s)
Not verified: no container runtime is available
Not verified: zizmor failed (detector did not run)
```

Without Docker or podman the result is Not verified. A model's own judgment is not a check. Imported findings are discovered and unverified.

A skill can declare the check. This runs zizmor with the repository's configuration, then actionlint:

```bash
0security threads start "Harden the workflows" --folder . --skill workflow-hardening --wait
```

A planted unpinned action must be flagged first, so a configuration that turns the detector off reads as Not verified.

### A finding cited at the wrong lines

When the Agent saves a finding it cites a file and lines. 0 checks that the code symbols the finding names (functions, methods and similar, in backticks) are at those lines. A finding whose cited symbols are not at the cited lines, but are found elsewhere in the file or in another finding's file, is marked `locationMismatch` in its review annotation, gets `publishability = needs_verify`, and carries a triage note with the lines where the symbol actually is. It is kept and sent to human review, never dropped. Findings that are the same root cause are merged only when they are in the same file and the same category.

## Proof by reproduction

A finding can carry proof of two kinds that are never mixed up.

- **Proposed steps** come from the model. The app, `findings show`, reports and SARIF label them "Proposed steps, not run".
- **A reproduction result** exists only when a harness ran a recipe against a local copy of the app in a container. It records the commit, digest-pinned image, app file hash, canary, times and a redacted log tail. It observes the running app, not the code, and an app built to lie can fake it. A run outside the container is marked unisolated and never counts as reproduced. A model or an import cannot set a result.

States: `reproduced` (canary appeared), `not-reproduced`, `inconclusive`, `error`. Not reproduced does not mean safe; keep the finding open until you have read the code. A result never changes severity, status or triage.

### Reproduce a path traversal locally

`0security findings reproduce` is experimental. It needs Docker or podman and a Node app that starts with `node server.js` or your `--start` command. `--image` is required and must be pinned by digest; a tag is refused.

```bash
0security findings reproduce 3f2a --image node:24-bookworm-slim@sha256:<64 hex digits> --folder ~/code/app --start "node app.js"
```

`--allow-unbounded-storage` runs even when the container runtime cannot cap writable storage; the result records it. The start command comes only from you, never from the repository. The harness plants a canary outside the served folder and replays the request against loopback inside the container. Only path traversal on an HTTP GET route is supported. The container step is untested against a real runtime; tests use a stand-in.

## Executed proof of concept

For a high or critical finding, 0 can run the finding's proof-of-concept steps in a container after the finding is saved. The model cannot set the result. It is off unless you name an image pinned by digest (`name@sha256:<64 hex digits>`; a tag is refused). It needs Docker or podman on the scanning machine.

```bash
0security scan ~/code/app --poc-image alpine@sha256:<64 hex digits>
0security config set executedPocImage alpine@sha256:<64 hex digits>
```

`ZERO_POC_IMAGE` does the same. Precedence: flag, then variable, then setting. Get a digest with `docker pull alpine:3.20`, then `docker image inspect alpine:3.20 --format '{{index .RepoDigests 0}}'`.

Labels in lists, detail views and every export:

- `script-matched`: a model-written script ran with the network off and the expected output appeared. It may not have touched the vulnerable code, so this is not a reproduction.
- `script-unmatched`: it ran and the output did not appear. The issue may still exist.
- `static-only`: nothing ran to a verdict; the reason is shown.

Only `shell` steps run, on a copy of the scanned folder, with the network off, memory and process limits and no environment variables. A step needs expected output not written into the command. HTTP steps are static-only. Limits: `ZERO_POC_MAX_RUNS` (default 3), `ZERO_POC_TIMEOUT_SEC` per PoC (default 60, max 300), `ZERO_POC_MAX_TOTAL_SEC` (default 300).

Importing 0's JSON report restores the root cause and variant link, never an executed result. To test the real container path: `pnpm --filter @0/engine exec vitest run src/executed-poc/executed-poc.docker.integration.test.ts` (skips when no runtime answers).

## Scan a folder

```bash
0security scan ./your-repo
0security scan https://github.com/acme/app --budget 2 --format json -o scan.json
0security scan ./your-repo --format sarif -o scan.sarif --fail-on high
```

A scan is a thread that follows the `scan` skill; it appears in `0security threads`, and its findings in `0security findings`. The target is a folder or a git URL (cloned shallow, then removed). Packages and container images are not scanned; [unpack an artifact](#scan-a-built-artifact) first. A scan must not edit the code it reads: if it changes a file in a git work tree, the scan fails and names the files. It uses the running console, or the one named by `--engine-url` or `--computer`, or starts and stops its own.

Every option is in [scan](/commands/#scan). Defaults: `--budget` 5 USD (findings so far are kept), `--format md`, model `gpt-6-luna` with an OpenAI key or ChatGPT sign-in, otherwise the default of the provider whose key is set (`ZERO_MODEL` overrides). The scan needs a model with working tool calls, and results vary between runs: a clean scan is not proof that nothing is there.

Exit codes: `0` done, `1` a finding at or above `--fail-on` or the scan failed, `2` usage error, `3` partial. Partial means the scan stopped before reviewing everything (budget, batch ceiling, time limit, entry points not reached), so the findings cover only the reviewed part. `--allow-partial` makes a partial scan exit 0, or 1 with `--fail-on`.

To weigh business logic and authorization, give the scan a threat model with `--context`; to check written rules, use `--policy` and `--org-policy`. See [Threat model and policy checks](/threat-model-and-policy/).

### Large repositories

With more than 8 entry points or 150 source files, `0security scan` runs in batches: one thread per batch of entry points, each recorded in a coverage ledger in the local findings database. `--batches off` keeps one thread and records no coverage.

- Entry points are listed without a model: routes and handlers (Express, Fastify, Koa, Next, Flask, FastAPI, Django, Go, Spring, Rails, PHP), webhooks, queue and cron consumers, program mains, and places that deserialize data, accept uploads or run commands. `.gitignore`d, vendored and build folders are skipped, and nothing from the folder runs. Other source files are grouped by folder and reviewed after entry points.
- Batches run by priority: webhooks, deserialization, command execution, uploads and routes first, then code under paths such as `auth`, `session`, `crypto`, `admin` or `sql`.
- `--budget` is one pool. `--batch-ceiling` (default half the budget) caps one batch across all its attempts. A batch needs at least $0.05; if your caps leave less, no batch runs and the report says `budget too small for a batch`.
- A batch counts as reviewed only when its thread finished normally and opened the unit's files. Otherwise it stays pending with a reason (`budget`, `batch ceiling`, `timeout`, `not opened`, or a failure cause).
- A batch that fails on a dropped connection, provider timeout, rate limit or server error is retried up to 2 times (`--retries`) with doubling, jittered waits. Authentication errors (401, 403) and a missing model are not retried. Failed attempts' findings are kept and their cost counts. A batch running past 900 seconds (`--batch-timeout`) is cancelled and left pending.
- In a Maven or Gradle project, batches stay inside one build module (nearest directory with `pom.xml`, `build.gradle`, `build.gradle.kts` or `settings.gradle`), in alphabetical order. `--codeowners <file>` also groups by an operator-provided CODEOWNERS file; none is loaded automatically, so in CI pass the base branch's copy, again on resume. Ownership never grants permissions or suppresses findings.

When a scan stops early, it prints what stopped it and the command to continue:

```text
41 of 57 batches reviewed. Stopped by the $5 budget ($4.98 spent; the $0.02 left is too little for another batch); 16 of 57 entry points not reached.
Continue with: 0security scan /home/you/code/app --resume scan-1f3a9c
```

```bash
0security scan ./your-repo --resume latest
0security scan ./your-repo --coverage
0security scan ./your-repo --plan
```

`--resume` runs only pending units, each run with its own `--budget`, and refuses when the git HEAD changed (`--force` overrides). `--passes` does not combine with `--batches on` or `--resume`; `--diff` does not combine with `--resume`. `--plan` lists entry points, batches and a rough cost range, calls no model and writes nothing; the cost scales one 40-file measurement ($0.035 per batch), so treat it as an order of magnitude. A folder with no findings and entry points not reached has not been shown clean.

The same coverage is in JSON (`coverage`, with `stoppedBy` and `resume`) and SARIF (run `properties`). The patterns over-match on purpose but cannot see an unknown framework; a missed route falls into a folder group and gets less attention.

### Entry-point matchers

Built-in matchers are data in `packages/engine/src/inventory/matchers.yaml`. Add patterns for a framework 0 does not know; an added matcher only adds units. Added matchers are off unless you pass a flag:

| Flag | Reads |
|---|---|
| `--matchers <file>` | A YAML or JSON file you name, usually outside the checkout. |
| `--repo-matchers` | `.0/matchers.{yaml,yml,json}` in the scanned folder. Warns: whoever can change the folder (a pull request under review) decides which code is looked at. In CI use `--matchers` with a file outside the checkout. |
| `--propose-matchers` | Writes guesses to `.0/matchers.proposed.yaml` and exits. The file is never loaded on its own; move it to `.0/matchers.yaml` or pass it with `--matchers`, and edit the guessed categories. |

Nothing else enables them: not a file in the folder, a configuration file or an environment variable. Symbolic links are refused, as is a file over 256 KB or an invalid one. The flags apply to `scan`, `scan --plan`, `--min-coverage` and `threat-model --interview --scan`.

```yaml
version: 1
webhookNamePattern: "payhook"            # adds to the built-in pattern
webhookNameExamples: { match: ["POST /payhook/x"], noMatch: ["GET /users"] }
lineMatchers:
  - kind: http-route    # http-route, webhook, queue-consumer, cron, cli-main, deserialization, file-upload, exec
    exts: [ts, js]                 # optional
    pathPattern: "^src/api/"       # optional
    linePattern: "defineEndpoint\\(\"([^\"]+)\""
    stopPattern: "^// end"         # optional
    perFile: 25                    # optional, up to 50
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

Rules checked on load:

- Every matcher needs `examples.match` and `examples.noMatch` (1 to 10 each, 300 characters at most). Matching lines or paths must match and the others must not, or the file is refused.
- Patterns use a strict subset with flags `i`, `m`, `u`: literals, classes, `.`, anchors, `\b`, plain and `(?:...)` groups, `|`, and `?`, `*`, `+`, `{n}`, `{n,m}` (count at most 100). A quantified group may hold only literals, classes, `.` and escapes. Backreferences, lookaround, named groups, lazy quantifiers, empty matches and catch-alls such as `.*` are refused, as are patterns that can backtrack catastrophically.
- Added matchers run in an isolated worker with no environment variables and a memory limit. A matcher over 1 second on one input is disabled for the rest of the scan, and the summary says so. One matcher yields at most 500 units, and lines and paths over 500 characters are skipped, so the units from a scan that hits the time bound can differ between runs. Where the worker cannot start, `--matchers` and `--repo-matchers` fail with a usage error.

### More scan options

- `--only-files <list>`: review only the files named in your own list (one path per line) and what they connect to, like `--diff` without git. Not with `--diff` or `--resume`.
- `--rules <file-or-folder>`: your Semgrep or OpenGrep rules for the pre-pass; needs `--scanner semgrep|opengrep`. `--prepass-timeout <seconds>` limits each pattern scanner (default 120).
- `--reasoning <effort>`: reasoning effort for a model that supports it. `--batch-size <n>` (1 to 50, default 8) sets the entry points per batch, and `--coverage-rounds <n>` (0 to 5, default 1) sends a follow-up naming the source files a thread never opened. `--hotspot-follow-up` (off by default) adds one targeted follow-up for risky functions the thread only skimmed in bulk, at the cost of one more model message and its latency; `--coverage-rounds` alone does not enable it.
- `--rescan <scan>` queues the units of an earlier batched scan again as a new linked scan (`--rescan-units <ids|glob>` picks some); the report merges both. `--force` continues even if git HEAD changed.
- `--known sonar.sarif --only-new` leaves findings that match a known item out of the report.
- `--triage [model]`: a cheap model scores each unit 0 to 3 first and units are scanned highest score first. Nothing is skipped unless you also pass `--triage-min <n>`, which skips units scoring below n. `--triage-budget <usd>` caps that step (default 5% of `--budget`); `--triage-skip-high-risk` also allows skipping units with a pre-pass lead or a high-risk kind. Batched scans only.
- `--workers <n>` (1 to 16) runs claim workers on the coverage ledger, and `--serve-ledger` owns that ledger for multi-worker batches.
- `--fail-on-skip`: exit 1 when a `--tiers` map skips the scan (default: exit 0 and say so in the report).

### Running batches in parallel

`--concurrency <n>` runs several batches at once (default 4 for a scan of more than 10 batches, else 1; up to 8; `ZERO_SCAN_MAX_CONCURRENCY` raises the limit to 16). `--passes` stays limited to 5.

Each batch can start helpers, so the provider sees more requests than the number you typed. In one audit of a 35,000-line Java project, concurrency 8 took 11.5 minutes; at concurrency 6 the provider rate-limited and 4 batches stayed pending. Treat this as a range. Start with 4 and raise it only while no batch fails on a rate limit.

On a rate limit, every request of the scan waits as long as the provider asked. A batch that runs out of retries stays pending; `--resume` runs it again. A running thread can pass its allowance by one turn, so the total can pass `--budget` slightly. Set a spending limit at the provider for a hard cap.

### Several workers: one budget, one provider quota

With `--workers <n>` the coordinator owns the budget. A worker is handed a share of what is left of this command's `--budget`, after the shares of the batches already running. It cannot start a batch when the money spent so far plus the shares in flight would pass `--budget`. So `n` workers do not each get the full budget, and a `--resume` command gets its own `--budget`, as without workers.

As with `--concurrency`, a running thread can pass its share by one turn, because the limit is checked on receipts. With workers the total can pass `--budget` by about that excess for each batch running when the money runs out. Set a spending limit at the provider for a hard cap. When the pool is dry, the batches not started stay pending and the scan says it stopped on the budget; `--resume` runs them.

A batch that ends on its cost ceiling, a time limit, or with units it never opened is not run again in the same command. It stays pending for `--resume`. A transient failure (dropped connection, rate limit, server error) is still retried, up to `--retries`.

Workers speed up a scan only until the provider's quota is reached. Workers on one account share its quota. A 429 pauses every in-process worker and, with `--join`, the coordinator hands out no new claim for the backoff (the provider's Retry-After when present, otherwise 1 s, 2 s, 4 s … up to 120 s). The quota belongs to your provider account, so check its page:

- [Anthropic](https://platform.claude.com/docs/en/api/rate-limits): limits are set at the organization level.
- [OpenAI](https://developers.openai.com/api/docs/guides/rate-limits): limits are defined at the organization and project level, and vary by model.
- [Azure OpenAI](https://learn.microsoft.com/en-us/azure/foundry/openai/quotas-limits): quota is managed at the subscription level, see the page for the limits of your deployment type.
- [GMI Cloud](https://docs.gmicloud.ai/inference-engine/api-reference/rate-limit): tokens per minute for language models, enforced per organization, by usage tier.
- Amazon Bedrock ([quotas](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas.html)), Together AI ([rate limits](https://docs.together.ai/docs/serverless/rate-limits)), OpenRouter ([limits](https://openrouter.ai/docs/api_reference/limits)) and xAI ([rate limits](https://docs.grok.com/developers/rate-limits)): see the provider docs.

Figures change and depend on your tier, so this page gives none. Raise `--workers` only while no batch fails on a rate limit.

### Workers in other processes or on other machines (`--join`)

A scan run with `--serve-ledger` (or `--workers <n>`) is the coordinator: it owns the ledger and its console serves the claim, lease and result routes. Another process or machine joins it with a checkout of the same commit:

```bash
# on the coordinator
0security scan ./repo --batches on --serve-ledger --budget 20
# scan scan-1a2b3c4d: ...

# on each worker, at the coordinator's commit
export ZERO_LEDGER_TOKEN=<the coordinator's engine token, or its console's control token>
0security scan ./repo --join http://127.0.0.1:4000 --scan-id scan-1a2b3c4d
```

- A worker claims one batch at a time, runs it with the same batch runner as the coordinator, renews its lease every 60 seconds and sends back the outcome, cost and its findings in full (title, severity, category, file and line, description and evidence; at most 500 findings and 1 MB per batch). It never opens the coordinator's database.
- The coordinator owns the budget: each claim carries a share of what is left of the coordinator's `--budget`, after the shares in flight. A worker's own `--budget` does not add money. A worker stops when the coordinator says the money is used up or nothing is left to claim.
- A worker that dies stops renewing. Its lease lapses (17 minutes after the last renewal: the default batch time limit of 900 seconds plus 120) and the batch goes back to pending for the next claim; the lapse counts as a failed attempt of its units.
- A worker on a different git `HEAD` is refused before it claims anything (exit 2). Uncommitted changes are reviewed as they are on disk, with a warning.
- The token: `ZERO_LEDGER_TOKEN`, sent as `Authorization: Bearer`, or, for a console on the same machine at the `--join` address, found without it. When the coordinator's console runs in server mode or team mode, use its engine token: the value of the environment variable it names with `--engine-token-env`. The engine token reaches only the claim, lease and result routes of the ledger, and needs no sign-in; on a licensed server a signed-in account needs the `threads.run` permission for them. Plain `http://` to another machine needs `--allow-insecure-http`.
- `--join` cannot be combined with `--serve-ledger`, `--workers`, `--resume`, `--rescan`, `--passes`, `--diff`, `--engine-url` or `--computer`. Exit 3 when a claimed batch was not reviewed or the worker stopped on time, budget or an interrupt.
- The coordinator stores a worker's findings in its own findings database, so its report, `findings list` and `findings export --scan` include them. A flaw that two workers both report is stored once (same fingerprint), and the report merges the batches as it does for local ones. Findings count only for a batch the worker reviewed and only when its lease marked units reviewed: a late result for a batch another worker already finished adds none. A malformed finding refuses the whole result (HTTP 400) before anything is recorded. Imported findings are descriptive only: they arrive as `discovered` and `new`, without verification results. A worker on the same machine that shares the coordinator's console keeps its own thread.

The console and workers a scan starts belong to it, in their own process groups. On SIGINT, SIGTERM or SIGHUP, or on exit, the scan sends SIGTERM, then SIGKILL after 3 seconds, and waits up to 10 seconds for the groups to empty. A batched scan cancels its threads, writes the partial report as `interrupted` and prints the `--resume` command. A second signal sends SIGKILL at once. A console you started yourself is not touched.

Never run two processes with `--resume` on one scan: they would both plan and pay for the same pending batches and can corrupt the ledger. Use `--serve-ledger` on one coordinator and `--join` on the workers instead (see above). Splitting by folder, each with its own `HOME` and report, remains the simple option when you do not need one shared coverage ledger; see the [design note](https://github.com/0sec-labs/0security/blob/main/docs/design/scan-concurrency.md).

### Read the JSON report

`0security findings export --scan <scan or thread id>` writes the same report later in any format. A batched scan prints an id such as `scan-1a2b3c4d`; `export --scan`, `--resume` and `--coverage` take it or any of its batch thread ids. Exports merge all batches.

The JSON report has `schemaVersion: 1` and:

- `status`: `complete`, `partial`, `budget_exhausted`, `timed_out` or `failed`. `coverage.stoppedBy` says why a scan stopped. `failure` (with `cause` and `message`) appears on failure; with batches, `coverage.retries` and `coverage.failures` list retries and pending batches.
- `totals` (`total`, `bySeverity`, `dismissed`, `merged`, `unlocated`) and the model's closing `summary`.
- Cost: **`costUsd: null` means the total is unknown.** Use `costKnown` and `costLowerBoundUsd`. The report also includes `model`, `partial`, `batches`, `budgetUsd`, `spentUsd` and `usage` (tokens and threads). A separate `triage` object records the scoring model, its budget, and any confirmed spend and calls for this invocation. An unconfirmed triage outcome has null accounting fields. Resume reuses the saved batch plan without running triage again.
- Engine-owned batch triage has a separate `triage` object for the current invocation. It reports the triage budget, status, model when known, and the engine-reported spend and call count. Spend and calls are `null` when the engine response could not be confirmed. The main cost fields continue to cover review.
- `warnings`: when a scan found nothing but its tool calls never named some source files. Status stays `complete`; run again or use `--passes 2`.
- `target`: the folder name, or the git URL without credentials.
- Per finding: `severity`, `category`, `location` (path relative to the scanned folder, start and end line), `evidence`, `cvssScore` and `suggestedFix` (`replacement`, `explanation`) when given, and `foundInPasses` with `--passes`.

A finding's `fingerprint` hashes its file and first line, so unchanged code keeps it across scans; it is absent without a location. Models do not cite identical lines every run, so match across scans by file and nearby lines.

**How findings are counted.** One function decides, for the scan JSON, summary, every `findings export` format, SARIF, exit code and Bitbucket Code Insights. A finding counts when it survives the dedupe, is not dismissed (false positive, accepted or suppressed) and is not out of declared scope. Excluded findings still appear: dismissed ones in `findings` with `dismissed: true` (and a SARIF suppression), merged ones named on the survivor (`alsoReportedAs`, `mergedFindingIds`), out-of-scope ones in `outOfScopeCounts`. Dismissed findings never fail `--fail-on`. `--no-dedupe` keeps every finding.

The dedupe merges findings only for the same file, overlapping lines, the same category and alike titles, and never across different routes or "via" targets. The survivor keeps the highest severity.

**SARIF.** Locations are repository-relative with forward slashes and `uriBaseId` `%SRCROOT%`. A finding that cites no file is left out (GitHub code scanning needs a location) and counted in `runs[0].properties.unlocatedFindings`; `--sarif-unlocated repo-root` anchors it at `README.md` line 1 with `syntheticLocation: true`.

### Label findings by declared scope

```bash
0security scan . --scope SECURITY.md --fail-on high --format json
```

Findings matching a vector that the `## Scope` section of SECURITY.md lists as out of scope get `scope: "out-of-scope"`, `scopeReason` and `scopeSource`. They stay in `findings` after the others, are counted in `outOfScopeCounts`, and do not count toward `--fail-on`. See [Declare what is in and out of scope](/threat-model-and-policy/#declare-what-is-in-and-out-of-scope).

### Plan a cryptography migration

```bash
0security scan ./your-repo --skill crypto-migration --format json -o crypto.json
```

The skill records one finding per cryptographic use (algorithm, key size, library, call site) with a minimal `suggestedFix`. It separates quantum-vulnerable public-key crypto (RSA, ECDH, ECDSA, EdDSA) from weak classical crypto (SHA-1, MD5, DES, ECB, static IVs, hardcoded keys). The closing `summary` holds a migration plan. The skill installs no library and invents no function names; where it could not check an API, the finding says so. Fix one site per pull request (see [Fix a finding](#fix-a-finding)); a wire or stored format change needs the other side to accept both versions first.

### Scan a built artifact

Unpack the artifact into a new empty folder without running anything from it, then scan with the `artifact-scan` skill:

```bash
mkdir /tmp/artifact && cd /tmp/artifact
npm pack acme-utils@2.3.1 && tar -xzf acme-utils-*.tgz --no-same-owner
unzip -q app.jar -d unpacked
docker save acme/app:1.0 -o image.tar && mkdir image && tar -xf image.tar -C image
0security scan /tmp/artifact/package --skill artifact-scan --budget 1
```

List an archive first (`tar -tzf file.tgz | head`, `unzip -l file.whl`) and look for absolute paths or `..`; older tar and unzip may not refuse them. Do not extract with `sudo`. Extraction as a normal user can drop setuid bits, which the skill also checks.

The skill checks install scripts and startup commands, embedded credentials, setuid files, unexpected native binaries, contacted URLs, debug leftovers and shipped dependencies against the manifest. It runs `sbom generate` and `sbom check`, and `syft`, `trivy`, `file`, `strings`, `readelf` and `jq` when installed. It never executes anything from the artifact. A clean result is not proof; read what the summary says it could not check.

### Scan in CI

`0security scan` needs no sign-in and no desktop; it starts its own console. Provide a model key in the environment (`OPENAI_API_KEY` works with the default model; see [Models](/models/)). For setup, SARIF upload and other CI systems see [CI](/ci/).

```yaml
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

Give the job `contents: read` and `security-events: write`. Exit code 3 means the budget or time ran out and the report is partial; `if: always()` uploads it either way. Run on pushes to main or nightly, not on every pull request. Two runs on one commit do not find the same set, so a green scan is not proof; `--passes 3` merges three runs and each finding says how many found it. To pin a version, see [Install a specific version](/#install-a-specific-version).

## Import findings from another scanner

```bash
0security findings import ./other-scanner.sarif --tool "Other scanner"
0security findings import --github acme/app --types code-scanning,dependabot
```

Imports SARIF 2.1.0, or GitHub alerts. Nothing in a file is executed. Each result keeps the scanner's name, rule, severity, CWE, file and line, and is marked discovered and unverified. Importing the same file again changes nothing. `--github` runs `gh api` with your own `gh auth login` session; secret alerts record the type and validity, never the value. Narrow with `--state` and `--ref`. Stop a running console on the same database first. Options: [findings import](/commands/#findings-import). For Nuclei, ZAP or Strix, see [Use Nuclei, ZAP or Strix](/use-dynamic-scanners/).

### Migrate from SonarQube

Developer Edition and above export SARIF directly; import that file as is. Otherwise convert saved JSON with `scripts/sonar-to-sarif.mjs` from the 0 repository. It needs only Node and contacts no server.

```bash
curl -s -u "$SONAR_TOKEN:" "https://sonar.example.com/api/issues/search?componentKeys=my-project&ps=500&p=1" -o sonar-issues-1.json
curl -s -u "$SONAR_TOKEN:" "https://sonar.example.com/api/hotspots/search?projectKey=my-project&ps=500&p=1" -o sonar-hotspots-1.json
node scripts/sonar-to-sarif.mjs sonar-issues-1.json sonar-hotspots-1.json -o sonar.sarif
0security findings import sonar.sarif --tool SonarQube --root .
0security scan . --known sonar.sarif
```

Repeat the fetch with `p=2` and so on while `paging.total` is larger. Severities map `BLOCKER` and `CRITICAL` to error, `MAJOR` to warning, `MINOR` and `INFO` to note. Paths that are absolute or contain `..` are refused. `RESOLVED`, `CLOSED` and `REVIEWED` items are dropped unless you pass `--keep-resolved`. Accepted and false-positive issues come in as ordinary findings; quality gates, comments and assignees are not imported. A project-level issue with no file has no location and is never matched by `--known`. Run the converter from the scanned folder or pass `--root`.

## Dependencies

[Dependency audit](/dependency-audit/) covers every check, including licenses and newer versions.

```bash
0security sbom generate . -o sbom.cdx.json
0security sbom check sbom.cdx.json --format sarif -o deps.sarif
0security findings import deps.sarif
0security findings fix 3f2a --test "npm test"
```

Each finding is one package and one advisory, with severity, fixed version and lockfile. A malicious package is critical. The fix raises the package to the lowest fixed version in the manifest, never lowers a version, and refreshes the lockfile with your package manager when installed. It changes nothing else. When no change is possible or the advisory names no fixed version, no pull request opens; an advisory note is printed (and is `advisory` in `--format json`).

For Maven or Gradle, `sbom generate --resolve --allow-build-tools` resolves transitive packages. It runs your `mvn` or `gradle`, which evaluates the project's build, so it asks first; see [sbom generate](/commands/#resolve-maven-and-gradle-dependencies). A Maven or Gradle fix needs no model when the repository sets the version, and the pull request says so:

- A declared version is edited where it is set: a literal, a property, a `dependencyManagement` entry (including one in a BOM module of the repository), a Gradle literal or a version catalog entry.
- A transitive package (declared nowhere in the repository) is pinned: Maven gets a `dependencyManagement` entry in the root `pom.xml`, Gradle a `constraints {}` entry in each build file that declares `implementation` or `api` dependencies. No direct dependency is added.
- When the advisory names no fixed version, nothing is changed, no model is asked and no pull request opens; the advisory note says what to do instead.

When the version comes from a parent POM or BOM outside the repository, a variable or a range, a model makes the change with the `java-dependency-fix` skill; check it with `--test "mvn -q test"`.

After a direct edit, the build tool confirms it took effect wherever your checks run (with `--test` or `--sandbox`; nothing extra runs without them): 0 runs `mvn dependency:tree` (dependency plugin 3.8.1) or `gradle dependencies` for each project, and every resolved version of the package must be the fixed version or newer. Existing `gradle.lockfile` files are refreshed with `--write-locks` first and committed with the edit. If the build still resolves the old version, for example because a module does not inherit the root POM or an imported BOM wins, nothing is committed, no pull request opens and the advisory note gives the reason. If the check cannot run (no network, the tool fails), it counts as a failed check and the pull request is a draft. With `--sandbox-setup` or `--sandbox-profile java`, the build resolves once with the network on before your setup, and the check runs again with the network off before the tests. Without a check, the pull request says the resolved version was not checked.

To estimate whether your code calls the vulnerable part, run the experimental `dependency-reachability` skill with the advisories as context:

```bash
0security sbom check sbom.cdx.json --format json -o advisories.json
0security scan . --skill dependency-reachability --context advisories.json
```

Each advisory gets `reachable`, `not-reached` or `cannot-tell` with the file and line. It is a model's reading, wrong in both directions; not-reached does not mean safe. `sbom check --outdated` lists newer versions as notes, not findings.

### AI-written code and invented packages

AI coding tools sometimes write dependency names that do not exist, and attackers register them ([Spracklen et al., USENIX Security 2025](https://arxiv.org/abs/2406.10279)). Check a lockfile for missing, brand-new or look-alike names:

```bash
0security sbom check sbom.cdx.json --registry
```

See [sbom check](/commands/#sbom-check) for the rules and what goes over the network.

## Check findings for false positives

`0security findings verify` is experimental. For each finding it starts a fresh thread that gets only the finding's text, reads the code and tries to build a concrete attack. It judges the code at the cited place, not the finding's wording. It stores a verdict (true-positive, false-positive, fixed, uncertain or duplicate) with a confidence and whether the claim matched the code. A thread with no verdict is recorded as uncertain.

```bash
0security findings verify --severity high,medium --folder ~/code/app
0security findings verify --apply --folder ~/code/app
```

`--triage-model <model>` tries a small model first and escalates unclear verdicts to `--model`; `--variant-budget <usd>` (default 1) caps each variant hunt, and `--no-variants` skips it. The folder is the scanned one. The verdict is advice: `findings list` and `show` print `verified: likely false positive`, and severity and status do not change. With `--apply`, critical and high findings are never suppressed. A lower finding is suppressed only when the verdict is false-positive with high confidence, the claim matched, and the verdict cites a control at an existing `path:line`; the note starts `False positive (model-verified):`. Undo with `0security findings reopen`. Without `--apply`, no status changes. Whether the confidence fields improve accuracy has not been measured. A re-run skips findings with a verdict; `--force` checks again. The model can be wrong both ways, so read the reasoning in `findings show`. Budgets and stop rules: [findings verify](/commands/#findings-verify). It works on leads from any scanner; see [Triage findings from any scanner](/triage-any-scanner/).

For a policy finding produced by a bounded Pi scan, pass the original policy file to verify the cited code against the rule used by the scan.

```sh
0security findings verify "$FINDING_ID" --folder ~/code/app --policy ./retention.md
```

The command checks the policy against the digest in the saved scan before contacting the model. It evaluates the matched rule and pinned source as an advisory check. With a compatible attached engine, the rule is sent to that engine and the saved receipt binds the original finding, rule, and workspace. Supply the same policy file when recovering the receipt. Suppression and variant searches are unavailable in this mode. The resulting `policyDigest` and source revision are available through `findings show --json`. Older findings require a new scan with the policy to produce a matching digest.

### Replay a finding against a running preview

`findings verify --live` is experimental and sends no model traffic. It replays a recipe against a preview, staging or local app and records `confirmed`, `not-reproduced` or `blocked`, apart from the code-based verdict, changing no severity or status. `not-reproduced` does not mean false positive. `blocked` means nothing was concluded: a guard refused, the ownership proof failed, the request budget ran out, the target answered 429, a redirect left the origin, or it was unreachable.

```bash
0security findings verify <finding> --live https://pr-42-acme.vercel.app --targets targets.yaml --recipe recipe.json
0security findings verify --live https://pr-42-acme.vercel.app --targets targets.yaml --acknowledge-host pr-42-acme.vercel.app
```

`--recipe` attaches a recipe to one finding; the second form replays every finding that has one. A recipe is read only from `--recipe`, never from the repository or a SARIF file. It is data: method, relative path, optional headers, an `expect` matcher (`status`, `body-contains` or `header-equals`) and optional `baseline` and `control` requests. The match must hold on the attack and not on baseline or control.

```json
{ "path": "/api/debug?user=1", "expect": { "type": "body-contains", "text": "session_secret" }, "control": { "path": "/api/debug" } }
```

List allowed origins in a targets file, each exact, tagged `preview`, `staging`, `local` or `production`, with optional `rateLimit` (at most 5 requests per second) and `requestBudget`:

```yaml
allowEnv: [PREVIEW_BYPASS_TOKEN]   # optional: variables beyond ZERO_LIVE_* that a $NAME header may read
targets:
  - origin: https://pr-42-acme.vercel.app
    kind: preview
    requestBudget: 20
    proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_ACME }
```

Safety rules:

- The URL's origin must equal a listed origin. A public host also needs `--acknowledge-host <host>` for this run.
- `GET`, `HEAD` and `OPTIONS` run by default. `POST`, `PUT`, `PATCH` and `DELETE` need `--allow-mutating <host>`, only on a `preview` or `local` target, and send an empty body. Each is recorded (time, method, host, path without query, status), never a body, header or credential.
- `production` is refused unless you type its host with `--allow-production <host>`, and it always needs the ownership proof.
- Link-local and metadata addresses are always refused. Redirects to another origin block the check. The connection goes to the vetted address, so DNS changes cannot redirect it. Absolute URLs, header injection and oversized values are rejected.
- A header value may contain `$NAME` or `${NAME}`, read from your environment at replay time. Only `ZERO_LIVE_*` variables and names in `allowEnv` are readable; any other name blocks the check. Credential headers (Authorization, Cookie, API key, token) must be a reference with at most a short label such as `Bearer `, never a literal secret.
- Stored evidence removes every value the run sent plus Authorization, Cookie and Set-Cookie values. `findings show --json` and the console show only verdict, origin, time and trimmed evidence; the recipe is never printed, exported or served.
- Ownership proof: set `ZERO_LIVE_PROOF_ACME` to a secret and serve that value at `<origin>/.well-known/0security-live-verify.txt` (plain `GET`, 200, at most 256 bytes). The check fetches it, scoped to the origin, and compares in constant time; a missing, oversized, redirected or mismatched file blocks every finding for that origin. Generate the token per preview. The proof shows you control a path on the origin, not that testing is safe: a preview can share a database or third-party API with production, so even a `GET` can have side effects. Use disposable data.
- `local` targets never need a proof. `--skip-ownership-proof` runs a public `preview` or `staging` host with no proof entry for this run only; it never waives the proof for `production` or hides a declared proof that fails.

## Fix a finding

```bash
0security findings fix 3f2a --test "npm test"
```

0 fixes in a separate git work tree, so your checkout is never touched. It runs your checks, commits on branch `0/fix-<id>` and opens a pull request. The pull request is a draft when a check fails or when you gave no `--test`; a draft means unverified. `--ready` opens it ready for review without checks. Exit code 0 means a change was committed and no check failed, so with no `--test` it does not mean the change was checked. Nothing is pushed to the base branch or merged; running it again updates the same pull request. It edits files on this machine, so it needs the local console.

The description states what 0 recorded: each `--test` command and its result, with a "Recorded by 0" line. 0 does not record CI, and says so. The model's explanation sits under a heading that says it is not a check result. Sentences in it claiming a commit, push or publication are removed; sentences claiming passing tests, green CI or verification are removed unless every recorded check passed (CI claims always), and the description says how many.

Fix many findings, one branch and pull request each:

```bash
0security findings burndown --severity high,critical --test "npm test" --dry-run
```

`findings fix` also takes `--repo-policy` (read `fix-policy.*` from the repository being fixed; untrusted, off by default) and `--variant-budget <usd>`. Narrow the set with `--severity`, `--category`, `--tool`, `--scan <id>`, `--fingerprint <prefix>` or `--limit <n>` (the next run continues with the rest). `--base` sets the branch to start from, `--ticket SEC-123` fills `{ticket}`, `--no-pr` commits without pushing, `--ready` opens pull requests ready for review even with no `--test`, and `--min-attempts` is how many fixes run before the failure rate can stop the run. Drop `--dry-run` to start. A re-run skips findings that already have a pull request; `--retry` redoes them. Limits: `--concurrency` 1 to 4 (default 1), `--per-fix` (default $3), `--max-consecutive-failures` (default 3), `--max-failure-rate` (default 0.5). Policy file and stop rules: [findings fix](/commands/#findings-fix), [findings burndown](/commands/#findings-burndown). Title templates, branch prefix, labels, reviewers, draft rule and footer: [pull request conventions](/commands/#pull-request-conventions).

Report outcomes, and count findings across repositories:

```bash
0security findings export-fixes --check-merged -o ./fix-report
0security findings rollup --export api.json --repository api
0security findings rollup api.json web.json --since last-month.json --labels labels.yaml --format html -o rollup.html
```

`export-fixes` lists each fix with its pull request and checks and counts merges ([details](/commands/#findings-export-fixes)). `rollup` counts open findings by severity, category, age and owner, and with `--since` shows opened, fixed and net; it also takes another scanner's SARIF as an input ([details](/commands/#findings-rollup)). `--owners <file>` maps repositories to owners, and `--history <file>` writes a dated snapshot archive.

### Check a Kubernetes fix

A lint command can pass even if a Pod still uses the host network. To check that setting directly, put [`manifestChecks` rules](/commands/#kubernetes-manifest-checks) in a policy file **outside the repository** and run a Pi fix.

```bash
0security findings fix 3f2a --pi --policy ~/.0/fix-policy.yaml --no-pr --format json
```

Match the full finding fingerprint and repository-relative YAML path. Identify the resource by API version, kind, name and optional namespace. Pick one boolean `target` and 1–16 `controls` that must stay correct. Paths start inside `spec`. For a Pod, `{id: network, field: [hostNetwork], expected: false, default: false}` accepts either changing `true` to `false` or removing the key. Without `default`, an absent key makes the comparison incomplete.

Read `manifestCheck` in the JSON result or the verdict on stderr. A run with no matching rule has no verdict.

| Verdict | Meaning |
| --- | --- |
| `PASS` | The target changed from the wrong value to the expected one. All controls matched before and after. |
| `FAIL` | The target is still wrong (`UNRESOLVED`), a control changed to the wrong value (`REGRESSION`), or both. Check `failingIds`. |
| `INVALID` | 0 could not read the fields unambiguously (`INCOMPLETE`), or the base already met the target or failed a control (`BASELINE_UNSUITABLE`). No conclusion about the fix is possible. |

Only a pass for the exact published commit pair can appear in the pull request's checks section. This compares committed YAML up to 64 KiB per file. It does not render templates, inspect a cluster, run tests or establish CI status. Keep using `--test` for command checks. Manifest results leave the exit code and draft decision unchanged.

## Verified fixes

A verified fix is one whose checks ran in a container with no network. The pull request says so only when every check passed there.

```bash
0security findings fix 3f2a --test "mvn -q test" --sandbox docker --sandbox-image maven:3-eclipse-temurin-21
```

Without `--sandbox`, `--test` commands run on your machine with your privileges: they can read your files and use your network. With `--sandbox docker`, 0 copies the work tree (without git data) and runs each command in a container from your image with no network, 4 GB memory, 2 CPUs, 1024 processes, no Linux capabilities, no new privileges, none of your environment variables, a 10 minute limit and 4 MB of output. A pass reads "Verified in a sandbox: <image>, network off." A failed check, or a Docker error, makes the pull request a draft. The model is told not to run builds or tests itself; it edits files and the sandbox runs the checks.

The image must hold the tools and dependencies the tests need, since the network is off. Name it by digest to pin it (`docker buildx imagetools inspect <image>`); the pull request says whether it is pinned. `--sandbox-network` lets the container download dependencies, and the pull request then says "network on".

To keep checks offline without a custom image, add a setup step that runs once with the network on and fills a cache:

```bash
0security findings fix 3f2a \
  --sandbox docker --sandbox-image maven@sha256:<digest> \
  --sandbox-setup "mvn -q test" \
  --test "mvn -o test"
```

Running the tests in setup downloads the test runner Maven loads at test time, which `mvn dependency:go-offline` does not fetch. Setup runs your build with the network on, so use it only on trusted code. Before the checks, a canary in the same settings passes only when the container has no network interface besides loopback. If setup or the canary fails, the checks do not run and the pull request is a draft. The cache is deleted afterwards. `--sandbox-setup` cannot combine with `--sandbox-network`.

The first run pulls the image if it is not local; a full Docker VM disk makes the pull fail, which counts as a failed check. On macOS and Windows, 0 copies the work tree under `~/.0/sandbox`; set `ZERO_SANDBOX_DIR` to another folder your VM shares.

Limits:

- The sandbox is Docker's isolation; a flaw in Docker is outside it.
- Setup, canary and offline test were run on a one-module Maven project with a JUnit 5 test on Docker through Colima. A transitive pin on a three-module Maven reactor with an in-repository BOM was run end to end with `--sandbox-profile java` on Docker (online resolve, setup, canary, offline resolution check, offline `verify`). Gradle in a sandbox and private registries were not run; the Gradle constraint and lockfile refresh were run with real Gradle 9 on this machine.
- Disk use inside the container is not limited. Files the checks write are not in the commit. Private-repository credentials are not passed in.
- `--sandbox smolvm` runs checks in an offline microVM on a Linux KVM host with the operator-approved image (`ZERO_SMOLVM_IMAGE`) and takes no `--sandbox-image`, `--sandbox-network` or `--sandbox-setup`.
- `findings burndown` does not take `--sandbox`.

## See what runs cost

Each scan, fix and verify run records cost, duration and counts on your machine.

```bash
0security findings metrics --since 7d
```

`--refresh-host --repo <checkout>` reads the current pull request state and CI for up to 20 recorded pull requests (no host writes; `--bitbucket-url` for Data Center). Add `--command fix`, `--by week`, `--by model` or `--by repository`; export with `--format json`, or `csv` with `--by` ([details](/commands/#findings-metrics)). Default budget and model per workflow: [settings file](/configuration/#set-a-budget-and-model-per-workflow).

## Export and share

Export selected findings to SARIF or export a scan to Markdown.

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

Mirror findings into GitHub issues, or into the Security tab:

```bash
0security findings issues --repo acme/app --dry-run
0security findings issues --repo acme/app
0security findings upload scan.sarif --repo acme/app
```

`issues` needs a signed-in `gh`. Each finding gets one issue, matched by a hidden marker, so re-runs update rather than duplicate. Accepted, suppressed and fixed findings close it with a comment; a returning finding reopens it. `--min-severity` (default `medium`), `--max` (default 25 changes per run) and `--delay` keep it inside rate limits. An issue holds only title, severity, category, location, attacker-impact sentence and status; evidence, requests, responses and PoC steps are never copied. Out-of-scope findings are skipped in `issues` and `upload` unless `--include-out-of-scope`.

Collect an evidence folder (findings with triage state, SARIF, SBOM, fix branches, and a README on what it does not show), or draft a report for an actively exploited vulnerability for a person to review and submit (`--stage` is `early-warning`, `notification` or `final`). Neither claims compliance. `report-draft` takes the facts as flags (`--product`, `--manufacturer`, `--contact`, `--affected-versions`, `--exploited-since`, `--exploitation-evidence`, `--malicious-actor`, `--member-states`, `--mitigation`, `--user-measures`, `--corrective-measure`, `--corrective-measure-date`) or from `--facts <file>` (JSON, camelCase keys; flags win), and `--evidence-file` names a supporting file by name and SHA-256 without copying it. See [Collect evidence and draft vulnerability reports](/ci/#collect-evidence-and-draft-vulnerability-reports).

```bash
0security findings evidence ./evidence --repo .
0security findings report-draft 3f2a --stage early-warning
```

### Judge findings by hand

To judge findings yourself or compare tools, write an evaluation sheet, one folder:

```bash
0security scan ./repo --evaluation-sheet ./sheet
0security findings export --scan <scan-id> --format sheet -o ./sheet --source ./repo
```

| File | What it holds |
| --- | --- |
| `review.csv` | One row per finding: id, severity, location, title, category, verdict, fix explanation, business-context rank, description, and blank `true positive`, `false positive`, `unsure` and `notes` columns |
| `findings.json` | The same findings with every field, same order |
| `run.json` | Command, CLI version, commit, model, scanner versions, cost, time, status and coverage |
| `README.md` | The same facts in words |

The sheet is for human judgement, not an accuracy result. Rows are ordered by severity, path, line. The verdict column says what checked a finding (reproduction, executed script, source check) or `not verified`; a matched script is not proof. Two reviewers can confirm they judged the same output by the SHA-256 of `findings.json` (the list hash in the README and `run.json`). Cells starting with `=`, `+`, `-`, `@`, tab or carriage return get a leading apostrophe against spreadsheet formulas.

Building the sheet calls no model. `--evaluation-sheet` refuses a non-empty folder before the scan starts (`--overwrite-sheet` replaces the four sheet files only), and the folder must be outside the scanned folder. A sheet rebuilt by `findings export` writes `not recorded` for cost, model, scanner versions and coverage. The sheet can quote scanned code; treat it like the repository. A worked comparison: [Compare tools on one repository](/compare-tools/).

## Limits

- A finding without reproduced evidence is a lead. Check its status and evidence before you report it.
- Fingerprint grouping can merge or split issues imperfectly. Findings without a fingerprint stay separate.
