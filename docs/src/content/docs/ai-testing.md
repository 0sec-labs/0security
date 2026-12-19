---
title: AI Testing
description: Test a prompt offline, compare runs and use Auto-improve to find changes that hold up on unseen cases.
---

Can your support agent route a password reset to the right team? Would a shorter prompt still work? Start with a check for the answer your application needs.

| Goal | Command |
| --- | --- |
| Test a prompt, model or application | `0 test` |
| See which cases changed across runs | `0 compare previous latest` |
| Generate and verify prompt alternatives | `0 improve` |

These commands use `evaluation.yaml` by default. Pass `--config` for a different file. If your [installed CLI](/#install) predates these commands, follow the Source tab under Install and substitute `node /absolute/path/to/0security/packages/cli/dist/index.js` for `0`. The older `0security redteam evals` command also works for the offline tests.

## Run a test offline

From a checkout of the [repository](https://github.com/0sec-labs/0security), grade two recorded answers. This example needs no API key.

```bash
cd examples/support-routing
0 test --prompt prompts/candidate.txt --model-outputs replies/candidate.json --require-complete --no-history
```

Both answers pass. Now include the old prompt and its recorded replies.

```bash
0 test --model-outputs replies/comparison.json --no-history
```

The old prompt sends the password reset to `billing`. The queue name is valid, but the ticket requires `access`. The combined suite exits **1** because only three of four replies passed. Keep the candidate-only command in CI and refresh the recordings whenever your application changes.

## Try Auto-improve on live replies

The [live example](https://github.com/0sec-labs/0security/tree/main/examples/support-routing/live) uses a separate suite with 36 synthetic tickets. Start an OpenAI-compatible endpoint using the instructions in that example. From the offline example directory, run the following.

```bash
cd live
export ROUTER_URL=http://127.0.0.1:49846/v1 ROUTER_MODEL=routing-local
0 test --results baseline.json
0 improve --variants 2 --rounds 2 --results run.json
```

The target answers tickets. The generation model writes prompt alternatives. The example uses the same endpoint for both roles. You can configure them independently. Live requests may incur charges.

Review `improvement` in `run.json`. The best qualifying prompt on development cases must also pass verification on held-out cases. A failing baseline can still cause the suite to exit **1**. To try a recommendation, copy its template from `suggestedPrompts` to `candidate.txt` and run it alone.

```bash
0 test --prompt candidate.txt --results candidate.json
```

Compare the results with your baseline and check the replies that changed. For repeated tests with the same prompt and target IDs, use `0 compare previous latest` to inspect regressions. Auto-improve leaves the original prompt unchanged.

## Test your own application

- **Choose cases.** Start with real failures from [production traces](/production-traces/) and ordinary tasks that already work. Give each case a stable ID.
- **Define success.** Use [checks](/prompt-evals/#assertions) for behavior your application depends on, such as a valid tool call or a correct label.
- **Set constraints.** Add `--min-savings 30` to `0 improve` to require 30% lower target inference cost. Missing prices make the savings decision inconclusive.
- **Verify a change.** Run [the candidate in CI](/prompt-evals/#run-it-in-ci) and keep a separate set of unseen cases for a final check.

See the [evaluation reference](/prompt-evals/) for configuration, [Auto-improve](/prompt-evals/#suggesting-prompt-variants-with-your-own-model) for selection rules and [Python](/python/) for pytest integration.
