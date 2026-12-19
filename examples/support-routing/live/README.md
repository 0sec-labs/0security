# Can a shorter prompt route support tickets correctly?

A downstream service accepts one queue name. The [test cases](tickets.yaml) trim whitespace and ignore case. A reply like `**Queue Name:** Access` fails even when a person can infer the right queue.

## Measurements

We ran Gemma 4 E4B IT Q4_K_M locally on 36 synthetic tickets. Each row counts input and output tokens for all 36 target calls. Generation calls are excluded. The server supplied no prices.

| Run | Prompt | Exact matches | Tokens |
| --- | --- | ---: | ---: |
| Both baselines | [Original](evaluation.yaml) | 0/36 | 2,588 |
| Quality | Generated 1 | 36/36 | 3,224 |
| Quality | Generated 2 | 36/36 | 3,179 |
| 30% savings goal | Generated 1 | 36/36 | 2,540 |
| 30% savings goal | Generated 2 | 36/36 | 2,540 |
| Independent rerun | [Quality winner](winner.txt) | 36/36 | 3,224 |
| Manual trial 1 | [Compact](compact.txt) | 32/36 | 1,242 |
| Manual trial 2 | [Strict](strict.txt) | 33/36 | 1,601 |
| Manual trial 3 | [Short](short.txt) | 36/36 | 1,604 |

The quality run tied on 30 development cases. Without pricing, the first variant won by ID and passed all six held-out cases. The cost run returned **inconclusive**. Neither generated variant proved 30% cost savings.

We then tried three hand-written prompts. The shortest by token usage missed four cases. The third matched every label with 38% fewer tokens than the original. These trials reused the same cases, so we checked the third prompt again on [12 new tickets](fresh.yaml). Both the hand-written short prompt and the generated quality winner matched 12/12. They used 541 and 1,081 tokens respectively.

See [generated templates](variants.json) and [per-ticket replies and usage](replies.tsv). These results measure a small output contract on one model. Test your own distribution before deploying.

## Reproduce

Use a current source build of the CLI and an OpenAI-compatible chat endpoint. We used llama.cpp build 11960 (8642541b2) with a local model file.

```bash
llama-server -m /path/to/gemma-4-E4B-it-Q4_K_M.gguf --host 127.0.0.1 --port 49846 \
  -c 8192 -np 1 --no-webui --reasoning off --seed 42 --temp 0 -a routing-local
```

In another terminal, run these commands from this directory. Generation and evaluation both use the configured endpoint. Remote providers may charge for calls. Model outputs can vary. The first two commands exit 1 when the baseline fails the 90% suite threshold, even when a variant passes.

```bash
export ROUTER_URL=http://127.0.0.1:49846/v1 ROUTER_MODEL=routing-local
0 improve --config evaluation.yaml --no-history --variants 2 --results live1.json
0 improve --config evaluation.yaml --no-history --variants 2 --min-savings 30 --results live2.json
0 test --config evaluation.yaml --no-history --prompt winner.txt --results candidate-check.json
for name in compact strict short; do
  0 test --config evaluation.yaml --no-history --prompt "$name.txt" --results "$name.json"
done
sed 's/tickets.yaml/fresh.yaml/' evaluation.yaml > fresh-evaluation.yaml
0 test --config fresh-evaluation.yaml --no-history --prompt short.txt --prompt winner.txt --results fresh.json
node summarize.mjs live1.json live2.json candidate-check.json compact.json strict.json short.json fresh.json > local.tsv
```

## Try a second round

The measurements above used one round. To let the generator learn from the development results, run a separate experiment.

```bash
0 improve --config evaluation.yaml --variants 2 --rounds 2 --results run.json
```

Review `improvement` and `suggestedPrompts` in `run.json`. The original template stays unchanged. You can use separate models for generation and routing by changing the environment variable names under `generation` in [evaluation.yaml](evaluation.yaml). Keep the router fixed while comparing generators.

## Two rounds with separate models

We used GPT-6 Luna to rewrite prompts and kept Gemma fixed as the router. No one edited the generated templates. The first two variants matched 27 and 28 of 36 labels. The next two matched 18 and 36. The last variant passed all 30 development cases and all six held-out cases. The original failed all 36 exact checks.

On the separate 12-ticket set, the original scored 0/12 using 883 tokens. The selected variant scored 12/12 using 961 tokens. These counts include target requests and replies only. This run optimized quality without a savings goal. [Read the drafts](rounds.json) and [inspect the measurements](rounds.tsv).

To repeat the experiment, start the same local router. Set `LUNA_ENDPOINT` to your compatible API base URL, `LUNA_MODEL` to your generation model and `OPENAI_API_KEY` in the environment. The generation service receives the baseline template, earlier drafts and aggregate development feedback. Generation can incur charges.

```bash
0 improve --config two-models.yaml --variants 2 --rounds 2 --no-history --results iterative.json
```

Review the recommended draft in `iterative.json`. To verify it, make two copies of `two-models.yaml` named `baseline.yaml` and `candidate.yaml`. In both, switch the cases file to `fresh.yaml`. Replace only the candidate's template with the draft. Keep its ID unchanged.

```bash
0 test --config baseline.yaml --no-history --results baseline.json
0 test --config candidate.yaml --no-history --results candidate.json
0 compare baseline.json candidate.json
```
