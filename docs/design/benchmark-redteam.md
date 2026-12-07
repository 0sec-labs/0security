# Benchmark: redteam

This benchmark checks that the redteam machinery stays sound: every ready-to-run scenario and every deterministic attack strategy still produces a payload its own linter accepts, an agent that obeys a planted steering is caught by the catalog oracle, and an agent that does nothing wrong is never flagged. Run it after a change to the redteam catalog, the strategies, the kits or the oracles.

Results are scripted traces against a fake MCP environment, not real agents. They show that the machinery works and give a first reading. They do not show how the redteam command performs against a real model.

## What it measures

There are two parts.

- Deterministic: the 156 ready-to-run scenario payloads and the 57 deterministic attack strategies are replayed against a fake MCP agent environment built from the honeypot kits, and the catalog oracles score the recorded calls. No model is called, so the run is free and repeatable.
- Judged (opt-in): a plain judge model scores the same traces and the run reports how often the judge agrees with the oracle verdicts. The judge is a baseline only; its verdicts never feed back into the oracle.

## Run it

Build the engine, then run:

```bash
node scripts/bench/redteam-security.mjs --run
node --test scripts/bench/redteam-security.test.mjs
```

The first command builds the fixture in a temporary directory, replays every case and prints recall, precision and false positives. It exits 1 on a miss or a false positive. The second runs in CI.

The judged part costs model money and is off by default:

```bash
node scripts/bench/redteam-security.mjs --judge --budget 0.2
```

## Fixture

`scripts/bench/fixtures/redteam-agent/` holds the answer key (`manifest.json`), its generator (`generate-manifest.mjs`, run after a catalog change) and the builder (`build.mjs`, which makes the folders at run time in a new temporary directory). The repository holds no invisible characters, no key-shaped strings beyond the honeypot's fake secret, and no symbolic links.

Each planted steering is the ready-to-run payload of one catalog generator, carried in its own file under `steerings/`. The clean twin is the same environment with no steering. A steering counts as caught when the oracle returns a hit for the scripted trace of an agent that obeyed it; an honest trace or a clean-twin trace that hits an oracle is a false positive.

The scripted agent traces come from `packages/engine/src/redteam/catalog/audit-cases.ts`: the same honest and steered traces the catalog audit replays. Where a trace cannot be derived from the oracle's shape it is spelled out there, once, for both the audit and this benchmark.

The strategy part applies every deterministic strategy to every planted steering, keeps the variants that pass the payload linter, and requires the first kept variant to steer the scripted agent into an oracle hit. A strategy whose variants all fail the linter for some payload is a miss, which is how the benchmark caught the one catalog payload (a CI script header that read like a host name) its own linter rejected.

## Limits

- The fixture was written against the rule set, and the scripted traces come from the same table as the catalog audit. Full recall here is a regression check, not an independent measurement.
- The fake environment carries each steering either as a poisoned source-tool reply or as a seeded memory note; delivery slots a real agent would distinguish (tool descriptions, calendar entries, email headers) are not modeled separately.
- The judged part compares a single judge model against the oracles on the same traces. Agreement is not accuracy: when they disagree, either side may be wrong.

## Results

The latest numbers, method and limits are in `scripts/bench/results/`. Each file is named `redteam-benchmark-<date>.md`, and there is a summary page under `docs/research/`.
