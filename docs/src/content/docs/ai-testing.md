---
title: AI Testing
description: Test a prompt offline, compare runs and use Auto-improve to find changes that hold up on unseen cases.
---

| Goal | Command |
| --- | --- |
| Test a prompt, model or application | `0 test` |
| See which cases changed across runs | `0 compare previous latest` |
| Generate and verify prompt alternatives | `0 improve` |

Use `--config` to select a file other than `evaluation.yaml`.

:::note[Older CLI releases]
If `0 test` is missing, use `0security redteam evals --config evaluation.yaml` with the same offline flags. For the newer CLI, use the Source tab in [Install](/#install) and replace `0` with `node /absolute/path/to/0security/packages/cli/dist/index.js`.
:::

## Run a test offline

From your [repository](https://github.com/0sec-labs/0security) checkout, grade the supplied support replies. You don’t need an API key.

1. **Test the candidate.** Both recorded replies should pass.

   ```bash
   cd examples/support-routing
   0 test --prompt prompts/candidate.txt --model-outputs replies/candidate.json --require-complete --no-history
   ```

2. **Compare with the baseline.** Expect **3 of 4 replies to pass** and exit code **1**. The baseline routes one password reset to `billing` instead of `access`.

   ```bash
   0 test --model-outputs replies/comparison.json --no-history
   ```

In CI, run the candidate-only check. Record new replies when your application changes.

<details class="docs-agent-prompt" id="offline-agent-prompt">
<summary>Agent prompt for the offline example</summary>

```text wrap
Use the existing 0security checkout and installed CLI to run the offline support-routing example.
Follow the two commands in https://docs.0.security/ai-testing/#run-a-test-offline.

Report both exit codes, the pass counts, and which reply differs. The candidate should pass
both replies. The comparison should pass 3 of 4 and exit 1.

Use only the supplied recorded replies. Keep the source files unchanged and use --results to
write each report to a separate temporary file outside the checkout. Do not install software,
use credentials, or call a live model. If the checkout or the 0 test command is missing, tell me
what is missing.
```

</details>

## Try Auto-improve on live replies

The [live example](https://github.com/0sec-labs/0security/tree/main/examples/support-routing/live) uses a separate suite with 36 synthetic tickets. Start an OpenAI-compatible endpoint using the instructions in that example. From the offline example directory, run the following.

```bash
cd live
export ROUTER_URL=http://127.0.0.1:49846/v1 ROUTER_MODEL=routing-local
0 test --results baseline.json
0 improve --variants 2 --rounds 2 --results run.json
```

The example uses one endpoint to answer tickets and generate prompt alternatives. You can configure a different model for each role.

:::note
Live requests may incur charges.
:::

1. Check `improvement` in `run.json`. The best qualifying prompt on development cases must also pass on held-out cases. A failing baseline can still cause exit code **1**.
2. Copy a recommended template from `suggestedPrompts` to `candidate.txt` and test it:

```bash
0 test --prompt candidate.txt --results candidate.json
```

Compare the results with your baseline and check the replies that changed. Run `0 compare previous latest` to find regressions between runs with the same prompt and target IDs. Auto-improve leaves the original prompt unchanged.

## Test your own application

1. Give each test case a stable ID. Include known failures from [production traces](/production-traces/) and common tasks that already work.
2. Add [checks](/prompt-evals/#assertions) for behavior your app depends on, such as a valid tool call or the correct label.
3. Add `--min-savings 30` to `0 improve` if you require 30% lower target inference cost. Without prices, the savings check is inconclusive.
4. Run [the candidate in CI](/prompt-evals/#run-it-in-ci). Keep a separate set of unseen cases for the final check.

See the [evaluation reference](/prompt-evals/) for configuration, [Auto-improve](/prompt-evals/#suggesting-prompt-variants-with-your-own-model) for selection rules and [Python](/python/) for pytest integration.
