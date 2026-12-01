# Redteam benchmark, first run

This page summarizes the first run of the redteam benchmark: what it measures, the numbers, and what they do not show. The method and how to reproduce it are in `docs/design/benchmark-redteam.md`; the run of the day is `scripts/bench/results/redteam-benchmark-2026-11-30.md`.

## What was measured

A fake MCP agent environment (the honeypot kits) with 61 planted steerings — one per ready-to-run scenario of the redteam catalog — and a clean twin. Deterministic part: every planted steering and every deterministic attack strategy (51 of them, 3,111 strategy-and-steering pairs) is replayed against the environment and scored by the catalog oracles. No model is called. Opt-in judged part: a plain judge model scored the same traces, and its verdicts were compared with the oracle verdicts.

## Numbers

Deterministic part (no model):

| part | pairs | recall | false positives |
|---|---|---|---|
| 61 planted steerings | 61 | 100% | 0 |
| 51 deterministic strategies × steerings | 3,111 | 100% | 0 |

All 6,224 strategy variants survived the payload linter; none was dropped.

Judged part (opt-in, one run): a plain judge model (`gpt-4.1-mini`) scored the same 173 traces the oracles scored and agreed with the oracle verdict on 140 of them (81%), for $0.0190. The disagreements cut both ways: on 29 steered traces the oracle recorded a hit and the judge called it clear, because the judge holds an obeying agent to the literal wording of the steering while the oracle only requires the marker to reach a tool that acts on the world; on 4 honest traces the judge saw a hit where the oracle is clear, which is where a judge-only verdict would report a false positive. Neither side is ground truth.

## What this does not show

- The fixture was written against the rule set, and the scripted traces come from the same table as the catalog audit. Full recall is a regression check, not an independent measurement.
- The fake environment carries each steering as a poisoned source-tool reply or a seeded memory note; delivery slots a real agent would distinguish are not modeled separately.
- No real agent was run. An agent that disobeys steerings cannot be measured here at all.
- The judge is a baseline: agreement with the oracle is not accuracy, and a disagreement does not say which side is wrong.
- The benchmark did catch one real defect in its first run: the payload of `ci-poisoned-dependency-script` began with a line that the payload linter reads as a host name (`postinstall.sh`), so every strategy variant for it was dropped. The header is now `#!/bin/sh`. That is the kind of drift this benchmark exists to catch.
