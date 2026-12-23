---
title: Plan the cost of a large estate
description: Estimate the cost of scanning repositories and reviewing pull requests.
---

Model reviews send code to your provider. Use them selectively.

## Layer 1: scan everything without a model

Set `prepassOnly` to scan without model charges.

```yaml
version: 1
default: light
tiers:
  light: { prepassOnly: true, reason: scanner only }
```

```bash
0security scan ~/code/app --tiers ~/security/scan-tiers.yaml
```

Pattern matches are unreviewed leads. Logic flaws may go undetected. See [repository effort](/commands/#set-the-effort-per-repository).

## Layer 2: review each pull request

```bash
0security scan . --diff origin/main --format sarif -o scan.sarif --budget 1
```

Cost follows changed files and related code. See [Pull request checks](/ci/).

## Layer 3: audit chosen repositories

```yaml
tiers:
  critical: { budget: 20, batches: on, reason: handles payments }
repositories:
  - repo: your-org/payments
    tier: critical
```

`--plan` estimates cost without a model. Continue with `--resume`.

```bash
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --plan
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --concurrency 3
0security scan ~/code/payments --tiers ~/security/scan-tiers.yaml --resume latest
```

## What it cost

Each estimate uses token usage from one run with `gpt-6-luna`.

| Run | Cost | Time |
| --- | --- | --- |
| Scanner only, Keycloak (1.3M Java lines) | $0 | 23.8 seconds |
| Diff review, one changed file | about $0.002 | not measured |
| Full audit, spring-petclinic (4.3k lines) | $0.105 | not measured |
| Full audit, gson (58.6k lines) | $0.52 | not measured |
| WebGoat after `--resume` (52 of 58 batches) | $5.96 | 108 minutes |
| Juice Shop (23k lines), `--budget 1.80` | $1.80, 9 of 22 batches | 18.4 minutes |

Try $1.10–$1.70 per 10,000 lines. Validate with `--plan` and one representative scan.

WebGoat and Juice Shop are intentionally vulnerable [trial apps](/self-hosted-trial/) tested together on one network.

| Lines | `--budget` to try | Cost | Time |
| --- | --- | --- | --- |
| 10,000 | 2 | $1 to $2 | 10 to 20 minutes |
| 25,000 | 4 | $2 to $4 | 20 to 40 minutes |
| 40,000 | 8 | $5 to $8 | 60 to 110 minutes |

Measured up to 60,000 lines. Entry points run first.

## Budget, resume and time limits

- `--budget <usd>` defaults to $5 per command.
- `--batch-ceiling <usd>` defaults to half the budget, less at higher `--concurrency`.
- `--resume latest` or a scan ID continues unreviewed batches with a fresh budget. Repeat `--budget`.
- `--timeout <seconds>` defaults to 3,600 or 180 per batch, whichever is greater.
- `--batch-timeout <seconds>` defaults to 900.
- Exit 0 means complete. Exit 3 preserves partial findings and prints a resume command.

:::caution[Set a hard cap with your provider]
Active requests can exceed `--budget`. Unknown prices prevent enforcement. Set `--timeout` and a provider limit.
:::

## When a run stops

Read the stop reason in JSON at `coverage.stopStatus`.

| Status | Fix |
| --- | --- |
| `completed` | Nothing. Exit 0. |
| `budget_exhausted` | Raise `--budget` on the resume. |
| `ceiling_stop` | Raise `--batch-ceiling` on the resume. |
| `timed_out` | Resume, with a longer `--timeout` if needed. |
| `failed` | Resume to retry. `failure.cause` says why. |
| `interrupted` | SIGINT or SIGTERM. Prints `resume with:`, exits 130 or 143. |

## Concurrency

`--concurrency <n>` defaults to four above ten batches, otherwise one. [Parallelism](/scan-batches/#running-batches-in-parallel) adapts to failures.

## Limits of these numbers

Costs vary by model, code and rate limits. On vulnerable apps, 76–96% of sampled findings held up. Real-world precision may be lower. Recall wasn't measured.
