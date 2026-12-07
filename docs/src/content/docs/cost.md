---
title: Plan the cost of a large estate
description: "Cover many repositories with three layers: the pattern scanner everywhere, a model review of each pull request, and a full model audit for chosen repositories. Includes measured cost and time."
---

Three layers: the pattern scanner on everything, a model review of each pull request, and a full model audit for chosen repositories.

## Layer 1: scan everything with the pattern scanner

No model, no cost. Set `prepassOnly` in a tier:

```yaml
version: 1
default: light
tiers:
  light: { prepassOnly: true, reason: scanner only }
```

```bash
0security scan ~/code/app --tiers ~/security/scan-tiers.yaml
```

Hits are leads no model reviewed, and the report says so. A pattern scanner cannot see logic bugs such as a missing ownership check. See [Set the effort per repository](/commands/#set-the-effort-per-repository) for the tier file.

## Layer 2: review the diff of each pull request

```bash
0security scan . --diff origin/main --format sarif -o scan.sarif --budget 1
```

A model reviews the changed files and the code they connect to, so cost follows the size of the change, not the repository. See [Pull request checks](/ci/) for the Action and the Bitbucket, Jenkins and Azure Pipelines templates.

## Layer 3: audit chosen repositories in full

Give the repository a tier with batches and a budget:

```yaml
tiers:
  critical: { budget: 20, batches: on, reason: handles payments }
repositories:
  - repo: your-org/payments
    tier: critical
```

`--plan` lists entry points, batches and a rough cost range without calling a model. Then run, and continue with `--resume` if it stops early:

```bash
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --plan
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --concurrency 3
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --resume latest
```

## What each layer cost

Single runs with the model `gpt-6-luna`, priced from token usage. These are estimates, not invoices.

| Layer | Input | Cost | Time |
| --- | --- | --- | --- |
| Scanner only | Keycloak, 1,316,081 Java lines | $0 | 23.8 seconds |
| Scanner only | WebGoat, 35,209 Java lines | $0 | 6.4 seconds |
| Diff review | One changed file | about $0.002 | not measured |
| Full audit | A 3,964-line Keycloak package | about $0.023 | not measured |
| Full audit | spring-petclinic, 4.3k lines | $0.105 | not measured |
| Full audit | gson, 58.6k lines | $0.52 | not measured |
| Partial | WebGoat, first command, 13 connection drops | $1.79, 34 of 58 batches | 60 minutes |
| Partial | WebGoat after `--resume` | $5.96 in total, 52 of 58 batches | 108 minutes in total |
| Partial | Juice Shop, 23,278 lines, `--budget 1.80` | $1.80, 9 of 22 batches | 18.4 minutes |

Small full audits cost $0.006 to $0.051 per 1,000 lines; fewer findings to investigate means less cost per line.

### Plan with a range

Measured cost was about $1.1 to $1.7 per 10,000 lines reviewed. Treat it as a range, not a quote. The runs were on one network on one day, on two deliberately vulnerable web applications (WebGoat, Juice Shop), using the commands in the [trial guide](/self-hosted-trial/). Network drops, provider rate limits and the number of entry points change time and cost.

The WebGoat run was made on a flaky network before the time-limit and concurrency fixes. The first command hit the 3600 second limit, the second stopped at a per-batch ceiling of $2 and left 6 batches. All 327 entry points were reviewed. A first run on a flaky network may still need a resume; a full-size run after the fixes has not been verified. In Juice Shop all 53 entry points were reviewed; the unreviewed batches were groups of other files.

Earlier figures of $1.79 and 34 minutes for all of WebGoat, and 11 to 13 minutes per 10,000 lines, were not reproduced. Do not plan from them. Measure one repository with `--plan` and a first run before you scale up.

### Choose a budget

Interpolated from two repositories; the 40,000-line row comes from the WebGoat run. None is guaranteed.

| Lines of code | `--budget` to try | Expected cost | Expected time |
| --- | --- | --- | --- |
| 10,000 | 2 | $1 to $2 | 10 to 20 minutes |
| 25,000 | 4 | $2 to $4 | 20 to 40 minutes |
| 40,000 | 8 | $5 to $8 | 60 to 110 minutes, possibly two commands |
| Above 60,000 | not measured | | |

A budget below the full cost still works: batches run in priority order, so a small budget covers the most exposed code first. The order is entry points (webhooks, deserialization, command execution, uploads, routes), then code under paths such as `auth`, `session`, `crypto`, `admin` or `sql`, then the remaining groups of other files.

### How `--budget`, `--resume` and the time limits work

- `--budget <usd>`: one pool per command, default $5. A resume is a new command with a new pool; nothing carries over. The last lines show what this command spent, what is left in its pool and the total for all runs of the scan. A batch may spend what the pool has left.
- `--batch-ceiling <usd>`: the most one batch may spend. Default is half of `--budget`, less with higher `--concurrency`. A batch that hits it is reported, with a hint to raise the flag.
- Exit code 0: every batch was reviewed. Exit code 3: partial, findings kept. The last line gives the command that continues it, for example `0security scan . --resume scan-f9e631c5`. A single-thread scan that stops partway has no such command. Any other code is a failure.
- `--resume latest` (or a scan id) runs only the batches not yet reviewed. Pass `--budget` again. Batch numbers stay the same across runs.
- `--timeout <seconds>` limits the whole run and is used as given. Without it, the limit is the larger of 3600 seconds and batches times 180 seconds (58 batches get 10440 seconds). The limit is printed at the start and the elapsed time at the end. A `still working:` line appears every 60 seconds of silence.
- `--batch-timeout <seconds>` limits one batch, default 900.
- A budget is a soft limit: a request already running can pass it. Set a hard cap at your model provider.
- If the model has no known price, the usage line says cost unknown and the budget cannot bound spend. Use `--timeout` and a provider limit instead.

### When a run stops

Read the line `N of M batches reviewed. Stopped because of ...`. The status below drives that line, the summary of every format and `coverage.stopStatus` in the JSON report.

| Status | Meaning and fix |
| --- | --- |
| `completed` | Every batch reviewed. Exit 0. |
| `budget_exhausted` | Pool spent. Raise `--budget` on the resume, or accept the partial result. A budget too small for one batch also reports this. |
| `ceiling_stop` | A batch hit its own ceiling while the pool had money. Raise `--batch-ceiling` on the resume. |
| `timed_out` | The clock stopped it. The line names the limit, the batches reviewed and left, and the resume command. An explicit short `--timeout` can cut a run short. |
| `failed` | Batches failed, for example on a dropped connection. Resume to retry them. `failure.cause` names why the scan stopped; drops are counted in `coverage.retries` and listed in `coverage.failures`. |
| `interrupted` | SIGINT or SIGTERM. The scan writes the partial report, prints one `resume with:` line and exits 130 (SIGINT) or 143 (SIGTERM), not 3. Running batches stay pending. A second signal shuts down faster. |

### Concurrency

Concurrency changes time more than cost. Default is 1. Above 1 the scan adapts: when 2 of the last 4 batches end unreviewed after retries it runs one fewer at a time, and after 2 reviewed batches in a row, or 120 seconds without a failure, it adds one back. A provider `Retry-After` lengthens the wait. See [Running batches in parallel](/findings/#running-batches-in-parallel) for earlier runs at concurrency 3, 6 and 8; they were single runs and do not prove a speed-up.

## What the numbers do not tell you

- Each audit is one run. Rate limits, denser code, several passes and a more expensive model change the cost.
- No large project has been audited. Scaling these rates to 60 million lines gives roughly $3,000 and 40 days at concurrency 3. That is arithmetic, not a measurement, but it shows time limits a full audit before money does. Audit only the repositories that need it.
- Precision was sampled, recall was not measured. On samples from deliberately vulnerable repositories, 76 to 96 percent of findings held up when read by hand; expect lower on real code. On spring-petclinic and gson, no model finding read by hand was a misread and none was confirmed as a true positive. Of 20 scanner leads read by hand, none was real.
- The adaptive concurrency thresholds are not tuned. The time limit, adaptation and interrupt handling are tested with stand-ins only; a real interrupt against a live console has not been verified.
- Totals come from one definition and should agree across outputs, but real scans after that fix are not yet verified.
- Duplicate findings can survive when category labels differ. Some pairs, such as a hardcoded JWT secret under two CWEs, stay separate on purpose.
- `findings export` of a single-thread scan does not deduplicate stored rows. Bitbucket output has not been verified against a live instance.

Set `--budget` on every scan, and review the first audit of each repository before you plan the rest.
