# Compare local models on a five-question smoke test

Compare two local chat models through LM Studio on arithmetic, filtering,
ordering, code tracing and exact-answer abstention. Answers must match after
removing outer whitespace. This is a quick smoke test, not a model ranking.

[The config](evaluation.yaml) defines two `lm-studio` targets, five cases and
exact-match checks. Model IDs stay in `LOCAL_MODEL_A` and `LOCAL_MODEL_B`.
The provider defaults to `http://localhost:1234/v1`.

## Check recorded replies offline

From this directory, use the 0security CLI built from current source
(`node /absolute/path/to/0security/packages/cli/dist/index.js` or `0`):

```sh
node ../../packages/cli/dist/index.js test --config evaluation.yaml \
  --model-outputs replies.json --no-history
```

`local-a` passes 4 of 5 cases and `local-b` passes 3 of 5 (exit `1`). The
fixtures are synthetic. Targets are skipped in offline mode. The CLI writes
`redteam-eval-results.json` in the current directory; pass `--results <file>`
to put it elsewhere.

## Compare two models live

1. In LM Studio, load two already-downloaded local chat models with the same
   context (8192 tokens below). Confirm both fit in memory and note the actual
   quantizations, revisions and settings.
2. Enable the local inference API on 127.0.0.1 port 1234 with network sharing
   off.
3. Confirm both model IDs are listed:

```sh
curl -q --noproxy '*' --fail --max-time 5 http://127.0.0.1:1234/v1/models
```

4. Set the model IDs from that listing and run the comparison:

```sh
export LOCAL_MODEL_A='<first model id>'
export LOCAL_MODEL_B='<second model id>'
node /absolute/path/to/0security/packages/cli/dist/index.js test \
  --config evaluation.yaml --repeat 3 --no-history
```

Use distinct IDs for distinct weight files. The config sets `temperature: 0`
and `max_tokens: 256` for both targets. Records do not include hardware,
quantization, context or runtime notes; record those yourself. To point at a
different OpenAI-compatible server, add `endpointEnv: LOCAL_MODEL_URL` to a
target (local HTTP is allowed). Set `NO_PROXY` for loopback if your environment
uses a proxy.

## Reading the result

A case passes only on exact equality after stripping outer whitespace. Case,
punctuation, extra words and explanation count as failures. Each target must
pass every case at `minPass: 1`. Missing replies, timeouts and malformed
responses are reported; inspect the reply text and metadata before drawing
conclusions. Repeats add samples, not task coverage. This suite supports five
short prompts and cannot establish general model rankings or reproduce agent
benchmarks.

The suite came from the earlier `experiments/model-eval` local LM Studio
comparison. The 0security evals runner replaces its Python-only loopback
adapter and keeps the prompts, exact-match rule and offline fixtures.
