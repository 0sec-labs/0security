# Glitch tokens as a model-identification signal (research)

Research harness for [#1601](https://github.com/0sec-labs/0security/issues/1601). It is not part of 0security and makes no product claim. Nothing here says that glitch tokens identify models reliably; the harness exists to measure whether they do.

Results of the first run, on 13 OpenAI and DeepSeek endpoints, are in [RESULTS.md](RESULTS.md).

## The idea

Some tokenizer entries were barely seen during training ("glitch" or undertrained tokens). Asked to repeat such a token's text, a model built on that tokenizer often cannot: it answers with something else. Different model families use different tokenizers, so a list of glitch tokens per family might show which family answers behind an endpoint.

## What the script does

For every token in your list, it asks each target to repeat the token's text exactly (temperature 0). A reply that does not contain the text counts as a failure. For each family in the list it computes the share of that family's tokens the target failed. The guess is the family with the highest failure rate, if that rate is at least `--threshold` (default 0.5) and leads the next family by at least `--margin` (default 0.2). Otherwise the guess is "no family".

Each target names its true family, or `none` for a model whose family is not in the list. The report gives, as JSON:

- per target: the guess, the failure rate per family, failed requests, token usage and every token's result with the first 200 characters of the reply;
- overall: accuracy (guess equals the true family; for `none`, no guess) and false positives (a family was guessed and it was not the true one).

Failed requests are counted but left out of the rates.

## Run it

Only against models you run yourself or are allowed to test. Any OpenAI-compatible endpoint works, for example a local Ollama:

```sh
node scripts/bench/glitch-token-id/glitch-token-id.mjs \
  --tokens my-glitch-tokens.json \
  --target label=llama,url=http://localhost:11434/v1,model=llama3.2:1b,family=llama3 \
  --target label=qwen,url=http://localhost:11434/v1,model=qwen2.5:0.5b,family=qwen2 \
  --target label=other,url=http://localhost:11434/v1,model=some-other-model,family=none \
  --out report.json
```

Options: `--threshold`, `--margin`, `--timeout-ms` (per request, default 60000), `--concurrency N` (parallel requests per target, default 1) and `--api-key-env VAR` (reads a key from that environment variable and sends it as a bearer token). Without `--out` the report goes to standard output. HTTP 429 and 5xx answers are retried five times with a growing pause.

Per target, `key=VAR` sends that environment variable as the bearer token for that target only, `effort=low` (or another reasoning effort) marks a reasoning model (it gets `reasoning_effort` and `max_completion_tokens` instead of `temperature`), and `max=N` sets the output token cap (default 64, or 2048 with `effort=`).

## The token list

You supply the list. Published glitch-token lists come with their own terms, so check them before you use one. `sample-tokens.json` only shows the format; its made-up strings identify nothing. `results/screened-tokens.json` is the list from our own run: entries of the public `o200k_base`, DeepSeek-V4 and Kimi K2.7 tokenizer files, chosen by `build-candidates.py` and screened against two models (see [RESULTS.md](RESULTS.md)).

```json
{ "families": { "<family>": ["<token text>", "..."] } }
```

Write each token as the text it decodes to, including a leading space if it has one.

## Limits to keep in mind

- A family's list fits its tokenizer, not one model. Models that share a tokenizer (several sizes, fine-tunes, later versions) look alike, and a retrained model may handle tokens that its predecessor failed.
- A model may fail to repeat odd strings for other reasons (refusals, reformatting, a system prompt, output filters). The margin rule is there to avoid guessing when a target fails every family alike.
- Hosted endpoints may normalise input or change models without notice, so results there do not carry over.
- Results depend on the list. Small lists give noisy rates.

## Tests

```sh
node --test scripts/bench/glitch-token-id/glitch-token-id.test.mjs
```

They cover list parsing, scoring and the classification rule, and run the script against a stub model server. No network or real model is used.
