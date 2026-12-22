---
title: AI Testing
description: Compare recorded replies, then try Auto-improve on live requests.
---

## Run a test offline

Start in your [repository checkout](https://github.com/0sec-labs/0security). The example uses recorded replies and needs no API key.

:::note[Use a current source build]
`0 test`, `0 improve` and `0 compare` are not in v0.49.0. That release's `0security redteam evals` cannot read recorded replies with `--model-outputs` or accept the other flags in this offline example. To run these commands, [build from source](/#install) and replace `0` with `node /absolute/path/to/0security/packages/cli/dist/index.js`. To try v0.49.0 offline instead, use the [local stand-in app](/redteam-ci/#five-minutes-locally).
:::

1. **Test the candidate.** Both recorded replies should pass.

   ```bash
   cd examples/support-routing
   0 test --prompt prompts/candidate.txt --model-outputs replies/candidate.json --require-complete --no-history
   ```

2. **Compare with the baseline.** Expect **3 of 4 replies to pass** and exit code **1**. The baseline routes one password reset to `billing` instead of `access`.

   ```bash
   0 test --model-outputs replies/comparison.json --no-history
   ```

In CI, run only the candidate check. Refresh the recorded replies when your app changes.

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

Start an OpenAI-compatible endpoint for the [36-ticket example](https://github.com/0sec-labs/0security/tree/main/examples/support-routing/live). From `examples/support-routing`, run the commands below.

```bash
cd live
export ROUTER_URL=http://127.0.0.1:49846/v1 ROUTER_MODEL=routing-local
0 test --results baseline.json
0 improve --variants 2 --rounds 2 --results run.json
```

:::note
Live requests may incur charges. One endpoint answers tickets and suggests prompts by default. You can use separate models.
:::

Check `improvement` in `run.json` for the result on held-out cases. The best qualifying prompt on development cases must pass on those cases too. A failing baseline can still cause exit code **1**.

Copy a recommended template from `suggestedPrompts` to `candidate.txt` and test it.

```bash
0 test --prompt candidate.txt --results candidate.json
```

Auto-improve keeps your original prompt. Use `0 compare previous latest` to compare runs with matching prompt and target IDs.

## Test your own application

Use `--config` if your file has a name other than `evaluation.yaml`. For a [source build](/#install), replace `0` with `node /absolute/path/to/0security/packages/cli/dist/index.js`.

1. Give each test case a stable ID. Include known failures from [production traces](/production-traces/) and common tasks that already work.
2. Add [checks](/prompt-evals/#assertions) for behavior your app depends on, such as a valid tool call or the correct label.
3. Add `--min-savings 30` to `0 improve` if you require 30% lower target inference cost. Without prices, the savings check is inconclusive.
4. Run [the candidate in CI](/prompt-evals/#run-it-in-ci). Keep a separate set of unseen cases for the final check.

See the [evaluation reference](/prompt-evals/) for configuration, [Auto-improve](/prompt-evals/#suggesting-prompt-variants-with-your-own-model) for selection rules and [Python](/python/) for pytest integration.
