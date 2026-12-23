---
title: AI Testing
description: Compare prompts and models on your own test cases. See which changes improve results and which introduce regressions.
---

## Test your own application

1. Choose [inputs](/prompt-evals/#datasets) from real requests or [past failures](/production-traces/).
2. Define [checks](/prompt-evals/#assertions) for each reply. For example, require valid JSON or a specific tool call.
3. Add the prompts, targets and cases to [`evaluation.yaml`](/prompt-evals/#write-the-evals). Give each case a stable ID.

:::note[CLI version]
Use a [source build](/#install) for `0 test`, `0 compare` and `0 improve`. On v0.49.0, use the [live example](/redteam-ci/#five-minutes-locally). That release can’t grade saved replies.
:::

Run the same cases against [live targets](/prompt-evals/) or [saved replies](/prompt-evals/#grading-recorded-replies-offline). Live calls may cost money.

```bash
0 test --config evaluation.yaml
```

Use `0 compare previous latest` for runs with matching prompt and target IDs. [Run in CI](/prompt-evals/#run-it-in-ci) or [use pytest](/python/).

## Run a test offline

Try the bundled example from the [repository root](https://github.com/0sec-labs/0security). It compares two prompts using saved replies. No API key needed.

```bash wrap
cli="$PWD/packages/cli/dist/index.js"
cd examples/support-routing
node "$cli" test \
  --prompt prompts/candidate.txt \
  --model-outputs replies/candidate.json \
  --require-complete \
  --no-history
```

**2/2 pass** (exit `0`). Refresh saved replies when your app changes.

Compare the candidate with the baseline.

```bash wrap
node "$cli" test \
  --model-outputs replies/comparison.json \
  --no-history
```

**3/4 pass** (exit `1`). The candidate passes both cases. The baseline fails one.

<details class="docs-agent-prompt" id="offline-agent-prompt">
<summary>Agent prompt for the offline example</summary>

```text wrap
Run both offline tests from https://docs.0.security/ai-testing/#run-a-test-offline.
Stop if the source build is missing. No installs, credentials or model calls.
Use separate --results paths outside the checkout. Leave it unchanged.
Report pass counts, exit codes and the failed case.
```

</details>

## Try Auto-improve on live replies

For the live version of this example, start the [local endpoint](https://github.com/0sec-labs/0security/tree/main/examples/support-routing/live). Model calls may cost money.

In the same shell, test the original prompt.

```bash
cd live
export ROUTER_URL=http://127.0.0.1:49846/v1 ROUTER_MODEL=routing-local
node "$cli" test --results baseline.json
```

Test two variants per round. Add `--min-savings 30` to require 30% lower inference costs. Without prices, savings are inconclusive.

```bash
node "$cli" improve --variants 2 --rounds 2 --results run.json
```

Check `improvement` in `run.json`. The [winner](/prompt-evals/#suggesting-prompt-variants-with-your-own-model) must pass on held-out cases. A failed baseline can still return `1`.

Copy the recommended template from `suggestedPrompts` to `candidate.txt` and retest.

```bash
node "$cli" test --prompt candidate.txt --results candidate.json
```
