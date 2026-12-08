---
title: Plan the cost of a large estate
description: "Cover many repositories with three layers: the pattern scanner everywhere, a model review of each pull request, and a full model audit for chosen repositories. Includes measured cost and time."
---

Three layers: the pattern scanner on everything, a model review of each pull request, and a model audit of chosen repositories. Layers 2 and 3 send code to your model provider; layer 1 does not.

## Layer 1: scan everything without a model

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

Hits are leads no model reviewed, and the report says so. A pattern scanner cannot see logic bugs such as a missing ownership check. Tier file: [Set the effort per repository](/commands/#set-the-effort-per-repository).

## Layer 2: review each pull request

```bash
0security scan . --diff origin/main --format sarif -o scan.sarif --budget 1
```

A model reviews the changed files and what they connect to, so cost follows the change, not the repository. Templates: [Pull request checks](/ci/).

## Layer 3: audit chosen repositories

```yaml
tiers:
  critical: { budget: 20, batches: on, reason: handles payments }
repositories:
  - repo: your-org/payments
    tier: critical
```

`--plan` shows entry points, batches and a cost range without calling a model. `--resume` continues a stopped scan:

```bash
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --plan
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --concurrency 3
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --resume latest
```

## What it cost

Single runs with `gpt-6-luna`, priced from token usage. Estimates, not invoices.

| Run | Cost | Time |
| --- | --- | --- |
| Scanner only, Keycloak (1.3M Java lines) | $0 | 23.8 seconds |
| Diff review, one changed file | about $0.002 | not measured |
| Full audit, spring-petclinic (4.3k lines) | $0.105 | not measured |
| Full audit, gson (58.6k lines) | $0.52 | not measured |
| WebGoat after `--resume` (52 of 58 batches) | $5.96 | 108 minutes |
| Juice Shop (23k lines), `--budget 1.80` | $1.80, 9 of 22 batches | 18.4 minutes |

Plan on about $1.1 to $1.7 per 10,000 lines, as a range and not a quote. The WebGoat and Juice Shop runs were on deliberately vulnerable apps, on one network on one day ([trial guide](/self-hosted-trial/)). Measure one repository with `--plan` and a first run before you scale.

| Lines | `--budget` to try | Cost | Time |
| --- | --- | --- | --- |
| 10,000 | 2 | $1 to $2 | 10 to 20 minutes |
| 25,000 | 4 | $2 to $4 | 20 to 40 minutes |
| 40,000 | 8 | $5 to $8 | 60 to 110 minutes |

Above 60,000 lines is not measured. A budget below the full cost still works: batches run by priority, starting with entry points, then paths such as `auth`, `session`, `crypto`, `admin` or `sql`, then the rest.

## Budget, resume and time limits

- `--budget <usd>`: one pool per command, default $5. A resume gets a new pool.
- `--batch-ceiling <usd>`: the most one batch may spend. Default is half of `--budget`, less at higher `--concurrency`.
- `--resume latest` (or a scan id) runs only unreviewed batches. Pass `--budget` again.
- `--timeout <seconds>`: limit for the whole run. Default is the larger of 3600 and batches times 180.
- `--batch-timeout <seconds>`: limit for one batch, default 900.
- Exit 0: every batch reviewed. Exit 3: partial, findings kept, last line gives the resume command. Other codes are failures.
- A budget is a soft limit: a running request can pass it. Set a hard cap at your model provider. If the model has no known price, the budget cannot bound spend; use `--timeout` and a provider limit.

## When a run stops

The line `N of M batches reviewed. Stopped because of ...` also appears in `coverage.stopStatus` of the JSON report.

| Status | Fix |
| --- | --- |
| `completed` | Nothing. Exit 0. |
| `budget_exhausted` | Raise `--budget` on the resume. |
| `ceiling_stop` | Raise `--batch-ceiling` on the resume. |
| `timed_out` | Resume, with a longer `--timeout` if needed. |
| `failed` | Resume to retry. `failure.cause` says why. |
| `interrupted` | SIGINT or SIGTERM. Prints `resume with:`, exits 130 or 143. |

## Concurrency

Default is 4 for a scan of more than 10 batches and 1 for a smaller one; `--concurrency <n>` sets it exactly. It changes time more than cost: WebGoat (61 batches) took 81 minutes one at a time. `--plan` and the first line of a scan print the expected wall time, a rough range from 45 to 120 seconds per batch. Above 1 the scan lowers concurrency after failures and raises it again after successes; see [Running batches in parallel](/findings/#running-batches-in-parallel).

## Limits of these numbers

- Each figure is one run; rate limits, dense code and a pricier model change cost.
- No large project has been audited. Scaled to 60 million lines this is roughly $3,000 and 40 days at concurrency 3 (arithmetic, not a measurement). Audit only the repositories that need it.
- Precision was sampled, recall was not measured. On vulnerable test repositories 76 to 96 percent of sampled findings held up by hand; expect lower on real code.

Set `--budget` on every scan.
