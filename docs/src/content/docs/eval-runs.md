---
title: Run evaluations
description: Select cases, rerun failures and resume interrupted tests.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="re-running-failures-and-a-subset"></span>

## Rerun failed cases

Use filters to check a change before rerunning the full matrix.

| Flag | Selects |
| --- | --- |
| `--filter-pattern <regex>` | Case IDs, including dataset rows (`case#n`) |
| `--filter-failing <run>` | Failed or inconclusive cells, including errors |
| `--filter-errors-only <run>` | Cells with no target reply |
| `--filter-failing-only <run>` | Failed or inconclusive cells that received a reply |
| `--target`, `--filter-targets <regex>` | Named or matching targets. Repeat `--target` or separate names with commas |
| `--filter-prompts <regex>` | Matching prompt IDs |
| `--filter-metadata key=value` | Dataset metadata in `__metadata_<key>` columns or a `metadata:` object. Values match exactly, ignoring case. Commas mean either value, `\,` matches a literal comma, and repeated flags must all match |

Use case-insensitive `regex` syntax. Select one failure filter by saved run ID, prefix or `previous` (latest in `.redteam/runs/`). Add a case pattern if needed. Unavailable cells are skipped with warnings. Rankings rerun whole cases. Rates cover selected cells only. Empty failure selections exit 0.

`--retry-errors [run]` merges retried errors into the same saved run ID. See [Run history](/redteam-history/).

`--filter-range a:b` keeps a zero-based slice of cases in config order, excluding `b`. Either endpoint can be omitted (`10:` or `:10`). `--shard i/n` partitions the same order into non-overlapping slices. Run one shard per CI job.

```bash
0 test --config evaluation.yaml --shard "${{ matrix.shard }}/4"
```

After other filters, the range applies before the shard. An empty range or shard exits 0. With `--sample`, use the same `--seed` for every shard.


<span id="ad-hoc-vars-prompts-tests-and-targets"></span>

## Override inputs

Override `evaluation.yaml` for one run. Paths resolve from the current directory. Validation runs after overrides and identifies invalid flags.

| Flag | What it does |
| --- | --- |
| `--var name=value` | Override case and row values. Repeatable. |
| `--prompt <file>` | Replace prompts. Split on `---` lines for IDs `<name>:1`, `<name>:2`. Repeatable. |
| `--prompt-prefix <text>`, `--prompt-suffix <text>` | Wrap every template. |
| `--tests <file>` | Replace cases with local [dataset](/datasets/) rows (`tests#1`, …). Dataset checks still apply. |
| `--target-config <file>` | Replace targets from YAML or JSON. |

`--prompt`, `--tests` or `--model-outputs` allow omitting `evals:`. Judges and hooks still apply. Overrides affect the config hash and watched files.

```bash
0 test --config evaluation.yaml --prompt prompts/v2.txt --tests cases.csv --var tone=formal
```

## Watch mode

`--watch` (`-w`) monitors local configs, datasets, script checks, script targets and hooks. Saves queue one rerun. Config errors keep the watcher open.

Each run writes `redteam-eval-results.json`. Disable default caching or history with `--no-cache` or `--no-history`. Ctrl-C interrupts active runs or exits 0 between runs.

Watch mode is incompatible with `--results`, `--validate`, `--validate-dataset`, `--filter-failing`, `--filter-errors-only`, `--filter-failing-only` and `--retry-errors`.

<span id="keys-from-a-env-file"></span>

## Load environment variables

Repeat `--env-file <path>` or separate paths with commas. Later files win. Missing files fail. Values stay hidden. Watch mode loads once at startup. See [Keys in a .env file](/redteam-providers/#keys-in-a-env-file).

## Hooks

Use `hooks:` or `-x file:function` with `--unsafe-no-isolation` for Python or Node [Lifecycle hooks](/custom-scripts/#lifecycle-hooks). Hooks receive read-only data before runs, after cells and after results. Failures warn unless `--strict`.


<span id="resume-an-interrupted-evaluation"></span>

## Resume a run

Choose a new directory under a private, writable parent. Checkpointing is off by default.

```sh
0 test --config evaluation.yaml --repeat 2 --checkpoint ./progress
# After an interruption, repeat the same settings and switch to --resume.
0 test --config evaluation.yaml --repeat 2 --resume ./progress
```

Completed cells resume in matrix order. Interrupted cells restart. Pending cells follow cache rules. Rankings are recalculated.

Keep config, selection, recordings, models, repeats, HTTP headers and resolved Bedrock region or profile unchanged.

Use one process per trusted directory (10,000 cells, 64 MiB). Inputs and replies are plaintext. Unix permissions restrict access to the owner. Restrict Windows permissions yourself. Remove completed checkpoints.

Checkpointing supports independent cases with recorded replies or stable target identities. It excludes chained outputs, script checks, generators, hooks, external graders, embedding checks, workspace checks and function targets. Run prompt generation, validation, watch mode and error retries separately.

<span id="speed-limits-retries-repeats-and-the-cache"></span>

## Control speed and cost

Cells run serially by default, with retries and caching disabled. Set these options in `evals:` or override them with `0 test` flags.

```yaml
evals:
  concurrency: 4            # cells in flight at once, 1 to 32
  rateLimit:                # applied to each target separately
    requestsPerSecond: 2
    maxInFlight: 2
  retry:
    maxRetries: 3           # retries after the first attempt, 0 to 10
    baseDelayMs: 500
    maxTotalWaitSeconds: 60 # most time one cell waits between attempts
  cache:
    enabled: true
    dir: .0security/eval-cache   # relative to the config file
    ttlHours: 24
    maxMegabytes: 50
  repeat: 3                 # attempts per cell, 1 to 50 (default 1)
```

- Set `--concurrency` across cells. Limit each target with `--rate-limit` and `--max-in-flight`. [Adaptive concurrency](#adaptive-concurrency) handles throttling.
- Retries honor `Retry-After` within the wait budget. Timeouts never retry.
- Enable `--cache` for successful replies. Keep plaintext files private. Clear the cache when switching accounts. Use `--no-cache` to bypass it.
- Use `--repeat 3` for three sequential attempts. Case `options.repeat` overrides defaults. Repeats bypass cache and multiply cost. All attempts must pass. Mixed passes and failures are marked flaky.

## Adaptive concurrency

`0 test` and `redteam run --config` halve concurrency on HTTP 429. Low quota also slows requests. Reset headers can pause starts for up to a minute. Five unaffected replies trigger recovery.
