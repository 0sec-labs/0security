# Cost-per-scan hill-climb loop

The script 'scripts/bench/cost-hillclimb.mjs' runs the automated version of the manual hill climb in [hill-climb-log.md](hill-climb-log.md), aimed at cost: keep a change only when it lowers tokens (or cost) by more than the noise, without losing recall, strict precision or reliability.

## What one iteration does

1. Takes the current baseline and the next candidate round. '--candidates' is a JSON array; a flat array is one candidate per iteration, an array of arrays runs several candidates per iteration.
2. Runs '--repeats' (default 5) interleaved repeats of the baseline and every candidate, in an order that rotates each repeat, so drift in host load or provider latency favours no config. Each run records 'os.loadavg()' before and after.
3. Classifies every run as complete, partial, timeout or failed. Tokens, cost, recall and strict precision are computed on complete runs only. A timeout or partial run is never scored as recall 0; it only lowers the complete-run rate. This is the confound that made the first hill-climb comparison wrong.
4. Applies the gate. A candidate is kept only if all hold:
   - median tokens (or cost, '--metric costUsd') drops by more than the baseline spread (sample sd, or MAD with '--spread mad');
   - recall mean >= baseline recall mean - 1 baseline sd;
   - strict precision mean not worse than baseline (skipped, and reported as skipped, when the adapter does not measure it);
   - complete-run rate not worse than baseline.
   With fewer than '--min-complete' (default 2) complete runs on either side the result is inconclusive, never a keep.
5. If several candidates pass, the largest median drop becomes the new baseline. Candidates in later rounds are merged on top of the kept config.
6. Stops after 2 iterations in a row with no kept candidate, when the candidate rounds run out, or when the spend cap is reached. An iteration cut short by the cap is recorded but not judged.

Spend cap: a run starts only while spend is below '--spend-cap' and, once a run cost is known, while spend plus the largest run cost so far stays within the cap. '--run-cost-estimate' gives that estimate before the first run.

Outputs in '--out': 'runs/<tag>/loop-record.json' per run, 'runs.json', 'loop.json', 'summary.md'.

## Adapters

- 'mock' ('--dry-run'): deterministic fake runs, no model and no network. '--mock-scenario' sets per-config token, recall, precision and outcome profiles.
- 'owasp-java' (default): the public OWASP Benchmark (Java) corpus of 'scripts/bench-batch-size.mjs', same corpus, matcher and recording proxy. The driver 'scripts/bench/cost-hillclimb-owasp-driver.mjs' commits the corpus to a local git repository, because on current main a batched scan of a folder outside git fails every batch before any model call. This corpus is easy (recall 1.0 in the #922 runs), so it can show cost changes but not recall losses.
- 'private-hard': runs a command from the private benchmark repository for each fixture and reads a normalized result. See 'scripts/bench/cost-hillclimb-private.example.json'. Placeholders: '{fixture} {rep} {runDir} {out} {configId} {batchSize} {otherGroupSize} {resultFile}'. The result file is one JSON object: '{"status", "recall", "strictPrecision", "inputTokens", "outputTokens", "costUsd", "partial"?, "timedOut"?}'. 'status' is the scan report status ('complete', 'partial', 'timed_out', 'failed', ...); a missing result file counts as failed, or as timeout if the harness killed the command. Any other adapter is an ES module that exports 'createAdapter({ args, outDir })'.

Knobs a candidate can set: 'batchSize' ('--batch-size'), 'otherGroupSize' ('--other-group-size'), 'env' (for example 'ZERO_COMPACTION_THRESHOLD', 'ZERO_COMPACTION_REGROW', 'ZERO_FEATURE_PROMPT_CACHE'), and 'args' (extra CLI arguments).

## Commands

~~~bash
# no key needed
node --test scripts/bench/cost-hillclimb.test.mjs
node scripts/bench/cost-hillclimb.mjs --dry-run --out /tmp/cost-loop-dry

# public OWASP corpus, needs a model key and a built CLI
git clone https://github.com/OWASP-Benchmark/BenchmarkJava /tmp/BenchmarkJava
pnpm build
export OPENAI_API_KEY=...
node scripts/bench/cost-hillclimb.mjs --adapter owasp-java --benchmark-dir /tmp/BenchmarkJava \
  --repeats 5 --spend-cap 10 --out /tmp/cost-loop-owasp

# private hard fixtures
node scripts/bench/cost-hillclimb.mjs --adapter private-hard --adapter-config scripts/bench/cost-hillclimb-private.example.json \
  --repeats 5 --spend-cap 30 --out /tmp/cost-loop-hard
~~~
