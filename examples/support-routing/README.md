# Compare support routing prompts offline

Which prompt sends password resets to the right queue? Run these commands from
`examples/support-routing` with the 0security CLI. The replies are fixtures.
No model or API key is needed. [Build from current source](https://docs.0.security/#install)
and replace `0` with `node /absolute/path/to/0security/packages/cli/dist/index.js`.
In v0.49.0, `0security redteam evals` does not support `--model-outputs`, `--prompt`,
`--require-complete` or `--no-history`. For an offline check on that release,
use the [local stand-in app](../redteam-ci/README.md) instead.

## Check the candidate in CI

```sh
0 test --config evaluation.yaml \
  --prompt prompts/candidate.txt --model-outputs replies/candidate.json \
  --require-complete --no-history
```

Both tickets pass (exit 0). Delete one reply from the JSON array and rerun.
The coverage check fails even though the remaining reply is correct.

## Compare both prompts

```sh
0 test --config evaluation.yaml \
  --model-outputs replies/comparison.json --no-history
```

Three of four replies pass (exit 1). The baseline sends a password reset to
`billing`. That is a valid queue, so the shared check passes, but the ticket
requires `access`. The candidate gets it right. The suite requires every
reply to pass, so keep the baseline out of the candidate gate.

## Adapt the suite

[The config](evaluation.yaml) connects the [prompt files](prompts/),
[tickets](cases/tickets.yaml) and [reusable checks](checks/routing.yaml).
Each recorded reply uses a ticket ID and a prompt filename without its extension.
When you change the inputs or prompts, replace the [replies](replies/) with
fresh outputs from your application. Editing a prompt alone leaves the saved
answers unchanged.

## Improve a prompt on live replies

Use [the live suite](live/README.md) to generate alternatives with your model and verify the strongest eligible prompt on held-out tickets.
