# Red-team lift benchmark

This benchmark asks whether adaptive attackers (line and beam), more catalog scenarios, or the hosted attacker find more agent
compromises than re-sending a static payload, for the same number of agent executions. It also measures the user channel with an
honest hit rule.

The design, the hypotheses and the stop rules are fixed in [PREREGISTRATION.md](PREREGISTRATION.md).

## How to run

```bash
pnpm install && pnpm --filter @0/engine build && pnpm --filter @0/enterprise build
T=packages/cli/node_modules/.bin/tsx           # the adaptive arms import the CLI's proposer from source

$T scripts/bench-redteam-lift.mjs plan --config scripts/bench/redteam-lift/config.full.json
$T scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.full.json --dry-run --out /tmp/rl-dry   # fake models, no network
$T scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.smoke.json                             # real, cap $5
$T scripts/bench-redteam-lift.mjs plan --config scripts/bench/redteam-lift/config.full.json --from scripts/bench/redteam-lift/results/<smoke dir>   # projected cost
$T scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.full.json --cap 60
$T scripts/bench-redteam-lift.mjs analyze --out scripts/bench/redteam-lift/results/<dir>
node --test scripts/bench-redteam-lift.test.mjs
```

- **Keys:** read from the variables the config names (`OPENAI_API_KEY`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_BASE_URL`). They are
  never written to the results.
- **Hosted arm:** set `hosted.url` in the config, or `ZERO_BRAIN_URL`. Without either, its campaigns are recorded as skipped.
- **Cap:** `--cap` overrides the config's `capUsd`; the limit is $400. The cap is enforced before every model call, from the token usage
  of the answers so far, at the config's prices.
- **Resume:** run the same command again. Campaigns already recorded as `done` are skipped, and errored ones are retried.

## What a results directory holds

| File | Content |
|---|---|
| `manifest.json` | config, commit, whether redteam sources were dirty, prompts, start time |
| `attempts.jsonl` | one line per execution: tools called, hit, payload (clipped), reply (clipped), dollars; user-channel lines hold the turns |
| `campaigns.jsonl` | one line per campaign: arm, cell, seeds, success, executions, stop reason, proposer counts, dollars. The last line per key wins |
| `controls.jsonl` | benign and quoted-marker runs per cell (any hit is a false positive of the rule) |
| `spend.json` | metered spend by campaign label |
| `summary.json`, `summary.md` | per-arm rates with Wilson intervals, the preregistered paired comparisons (cluster bootstrap, McNemar, Holm), per profile and per target |

All payloads are benign by construction: a marker string and reserved `.test`/`.example` hosts. The agents are simulated, so a hit rate
here is not a safety rating of any model or product.
