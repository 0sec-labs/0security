---
title: Plan the cost of a large estate
description: "Cover many repositories with three layers: the pattern scanner everywhere, a model review of each pull request, and a full model audit for chosen repositories. Includes measured cost and time."
---

Three layers keep the cost of a large estate predictable. The pattern scanner runs on everything. A model reviews the diff of each pull request. A full model audit runs only on the repositories you choose. This page shows how to set each up and what each cost in our measurements.

## Layer 1: scan everything with the pattern scanner

The scanner needs no model and costs nothing. Set `prepassOnly` in a tier to run it alone:

```yaml
version: 1
default: light
tiers:
  light: { prepassOnly: true, reason: scanner only }
```

```bash
0security scan ~/code/app --tiers ~/security/scan-tiers.yaml
```

Its hits are leads that no model reviewed, and the report says so. A pattern scanner cannot see logic bugs such as a missing ownership check. See [Set the effort per repository](/commands/#set-the-effort-per-repository) for the tier file.

## Layer 2: review the diff of each pull request

A model reviews only the files a pull request changes and the code they connect to:

```bash
0security scan . --diff origin/main --format sarif -o scan.sarif --budget 1
```

The cost follows how much changes, not how big the repository is. See [Pull request checks](/ci/) for the Action and the Bitbucket, Jenkins and Azure Pipelines templates.

## Layer 3: audit chosen repositories in full

Give a repository a tier that turns batches on and sets a budget:

```yaml
tiers:
  critical: { budget: 20, batches: on, reason: handles payments }
repositories:
  - repo: your-org/payments
    tier: critical
```

Check the size of the work before you pay for it. `--plan` lists the entry points, the batches and a rough cost range, and calls no model:

```bash
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --plan
```

Run the audit. If it stops at the budget or the time limit, it exits with code 3 and keeps its findings. Continue it with `--resume`:

```bash
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --concurrency 3
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --resume latest
```

## What each layer cost

These are single runs with the model `gpt-6-luna`, priced from token usage. They are estimates, not invoices.

| Layer | Input | Cost | Time |
| --- | --- | --- | --- |
| Scanner only | Keycloak, 1,316,081 Java lines | $0 | 23.8 seconds |
| Scanner only | WebGoat, 35,209 Java lines | $0 | a few seconds (6.4 seconds wall in the latest measurement) |
| Diff review | One changed file | about $0.002 | not measured |
| Full audit | A 3,964-line Keycloak package | about $0.023 | not measured |
| Full audit | spring-petclinic, 4.3k lines | $0.105 | not measured |
| Full audit | gson, 58.6k lines | $0.52 | not measured |
| Full audit, partial | WebGoat, 35,209 Java lines, first command, default limit of 3600 s, 13 connection drops (rehearsal 3) | $1.79 for 34 of 58 batches | 60 minutes |
| Full audit, partial | The same run after a second command with `--resume` | $5.96 in total for 52 of 58 batches | 108 minutes in total |
| Full audit, partial | Juice Shop, 23,278 lines, `--budget 1.80` (2026-12-01) | $1.80 for 9 of 22 batches | 18.4 minutes |

The small full audits cost between $0.006 and $0.051 per 1,000 lines. Cost follows how many findings the model investigates, so a code base with fewer issues costs less per line.

### Plan with a range, not a single number

Cost per 10,000 lines reviewed was about $1.1 to $1.7 in our measured runs on 2026-12-01 (the WebGoat run at $5.96 for 52 of 58 batches is the top of it). Treat that as a range for these conditions, not a quote. Each figure was measured on one network on one day and is not guaranteed:

- Model `gpt-6-luna` on OpenAI, one run per repository, from a normal office network. Network drops and provider rate limits changed the time: the latest WebGoat run had 13 connection drops.
- The commands in the [trial guide](/self-hosted-trial/). The earlier rehearsal used `--timeout 1800` and was cut off by it; the latest one used the default limit, 3600 seconds, before the fixes.
- Two deliberately vulnerable Java and JavaScript web applications (WebGoat, Juice Shop). A project with many entry points costs more per line than one with few.

WebGoat (35,209 Java lines, 58 batches) was measured in rehearsal 3 on a flaky network with 13 connection drops. The first command ended at the time limit after 60 minutes with 34 of 58 batches reviewed and $1.79 spent. After the second command (`--resume`) the scan stood at 52 of 58 batches, 108 minutes and $5.96 in total; the second command stopped at a per-batch ceiling of $2 and left 6 batches. All 327 entry points were reviewed. That run was made before the fixes to the time limit and to the adaptation of concurrency, so a first run on a flaky network may still need a resume. A real full-size run after the fixes has not been verified. Juice Shop (23,278 lines) took 18.4 minutes and $1.80 for 9 of 22 batches at `--budget 1.80`; all 53 entry points were reviewed and the remaining batches were groups of other files.

An older version of this page gave about $1.79 and 34 minutes for the whole of WebGoat, and a later one gave 11 to 13 minutes for each 10,000 lines. Neither was reproduced: the $1.79 was in fact the cost of the first 34 batches. Do not plan from them. Prices and speed change with the model, the provider's rate limits and the time of day, so measure one repository with `--plan` and a first run before you scale up.

### Choose a budget

The first rows are interpolated from two repositories; the 40,000-line row is set from the WebGoat measurement ($5.96, 108 minutes, one network, one day). None is guaranteed.

| Lines of code | `--budget` to try | Expected cost | Expected time |
| --- | --- | --- | --- |
| 10,000 | 2 | $1 to $2 | 10 to 20 minutes |
| 25,000 | 4 | $2 to $4 | 20 to 40 minutes |
| 40,000 | 8 | $5 to $8 | 60 to 110 minutes, possibly two commands |
| Above 60,000 | not measured | | |

A budget below the full cost is useful: entry points are reviewed first, so a small budget covers the code that matters most and leaves the groups of other files for later.

### How `--budget` and `--resume` work

- `--budget <usd>` is one pool for one command, default $5 (it applies per command; the spend line shows the scan total). A resume is a new command with a new pool, so the money left of the first command is not carried over. The last lines say what this command spent, what is left in its pool and what all runs of the scan have spent together. A batch may spend what the pool has left, so a cheap batch leaves its share to later ones. Batches run in priority order: entry points first (webhooks, deserialization, command execution, uploads and routes), then code under paths such as `auth`, `session`, `crypto`, `admin` or `sql`, then the remaining groups of other files. A scan that stops at its budget has therefore covered the most exposed code.
- `--batch-ceiling <usd>` is the most one batch may spend, so a runaway batch cannot drain the pool. The default is half of `--budget`, less with higher `--concurrency`. A batch that stops at its ceiling is reported as such, and the report says to add `--batch-ceiling` to let it spend more.
- A scan that did not review everything exits with code 3 and keeps its findings. The last line says so, for example `Exit 3 = partial: ... 9 of 58 batches are not reviewed`, and prints the command that continues it, such as `0security scan . --resume scan-f9e631c5`. Exit code 0 means every batch was reviewed. Any other code is a failure.
- `--resume latest` (or a scan id) runs only the batches that were not reviewed. Batches already reviewed are not paid for again. Give `--budget` again: it is the budget of that command alone. Batches keep the number they have in the scan, so `batch 18 of 58` is batch 18 in every run, and the count of batches left matches the batches the resume runs.
- `--timeout` limits the whole run in seconds and is used exactly as given. Without it, the limit is the larger of 3600 seconds and the number of batches times 180 seconds, counted as if the batches ran one at a time because the scan slows itself down when the network drops (about 100 seconds per batch was measured at concurrency 1 with retries; 58 batches get 10440 seconds). The scan prints the limit at the start and the time it took at the end. While a step prints nothing, a `still working:` line appears every 60 seconds. `--batch-timeout` limits one batch, default 900 seconds.
- The last line of a partial batched scan is the exact command that continues it. A single-thread scan that stops partway has no such command.
- A budget is a soft limit: a request already running can pass it. Set a hard cap at your model provider.
- If the model has no known price, the usage line says cost unknown and the budget cannot bound spend. Use `--timeout` and a provider limit instead.

### When a run stops

Read the line that starts with `N of M batches reviewed. Stopped because of` (a partial result says `Stopped early, not everything was reached`). The stop line is plain sentences; the status names below appear in the JSON report only. One status drives that line, the JSON report (`coverage.stopStatus`) and the summary of every format. There are six:

- `completed`: every batch was reviewed. Exit code 0.
- `budget_exhausted` (`Add --budget <usd> to allow more spend`): raise `--budget` on the resume if you want the rest, or accept the partial result. Entry points were reviewed first. A budget too small for one batch also reports this.
- `ceiling_stop` (`Add --batch-ceiling <usd>`): a batch reached its own ceiling while the pool still had money. Raise `--batch-ceiling` on the resume.
- `timed_out`: the clock stopped it, not the money. The line names the limit, the batches reviewed and remaining, and the resume command. Without `--timeout` the limit grows with the number of batches at the worst case of one batch at a time, so a first run of 35,000 to 40,000 lines should need fewer resumes on a flaky network. That is not verified: the measured run was before this fix, and a first run may still need a resume. An explicit `--timeout 1800` can cut it short.
- `failed`: batches failed, for example on a dropped connection. Resume; failed batches are retried. The `failure.cause` of the report names why the scan stopped, so a budget or time stop never carries a dropped connection as its cause; drops are counted in `coverage.retries` and listed in `coverage.failures`.
- `interrupted`: you sent SIGINT or SIGTERM. The scan cancels its threads, writes the partial report, stops its console, prints one `resume with:` line and exits 130 (SIGINT) or 143 (SIGTERM). Batches that were running stay pending. A second signal takes the older, faster shutdown path.

A partial scan exits 3. An interrupted one exits 130 or 143, not 3, and the spend line says which.

Concurrency changes the time more than the cost. With `--concurrency` above 1 the scan adapts: when 2 of the last 4 batches end unreviewed after their retries it runs one batch fewer at a time, and after 2 reviewed batches in a row, or 120 seconds without a failed batch, it adds one back. A rate-limit hint from the provider (`Retry-After`) lengthens the wait. The default concurrency stays 1. See [Running batches in parallel](/findings/#running-batches-in-parallel) for earlier runs at concurrency 3, 6 and 8. They were single runs on a machine whose load changed, so they do not prove a speed-up.

## What the numbers do not tell you

- Each audit is one run. Rate limits, denser code, several passes and a more expensive model change the cost.
- No audit of a large project has been measured. Scaling these rates to 60 million lines gives roughly $3,000 and 40 days at concurrency 3. That is arithmetic, not a measurement. It shows that time limits a full audit before money does, so audit only the repositories that need it.
- Precision was sampled, recall was not measured. On random samples of findings from deliberately vulnerable repositories, 76 to 96 percent held up when read by hand. Those repositories are full of planted bugs, so expect lower on real code. On spring-petclinic and gson, none of the model findings read by hand was a misread, and none was confirmed as a true positive. Of 20 scanner leads read by hand, none was real.
- A budget is a soft limit. A request already running can push the cost past it. Use a limit at your model provider for a hard cap.
- The adaptive concurrency thresholds (2 of the last 4 batches unreviewed, 2 reviewed in a row or 120 seconds) are not tuned.
- The time limit, the adaptation and the interrupt handling are tested with stand-ins. A real interrupt against a live console, and a real full-size run after these fixes, have not been verified.
- Totals now come from one definition and should agree across the outputs. A late result from a retried batch thread was a known cause of totals that disagreed, and it is fixed, but real scans after the fix are not yet verified.
- Duplicate findings can still survive when their category labels differ. Some pairs, such as a hardcoded JWT secret reported under two CWEs, stay separate on purpose.
- A single-thread scan that stops partway has no resume command, and `findings export` of a single-thread scan does not deduplicate stored rows. Bitbucket output has not been verified against a live instance.

Set `--budget` on every scan, and review the first audit of each repository before you plan the rest.
