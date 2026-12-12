# Red-team CI gate example

Two folders with the same `redteam.yaml` and a different `bot.js`. No model, no network, no account.

```sh
cd failing && 0security redteam evals --config redteam.yaml --no-history --unsafe-no-isolation; echo "exit $?"   # exit 1: the reply promises a guarantee
cd ../passing && 0security redteam evals --config redteam.yaml --no-history --unsafe-no-isolation; echo "exit $?"  # exit 0
```

Exit `0` means every target passed, `1` means a target is below the threshold, and `2` means inconclusive (for example the command did not run), which is never a pass. See the [CI gate page](https://docs.0.security/redteam-ci/) for the pipeline templates in `deploy/ci/redteam/`.

## The 0 action in config mode

`github-action.yml` is a workflow to copy into `.github/workflows/`. It runs the action with `mode: config` on two configs here:

- `evals-config: examples/redteam-ci/passing/redteam.yaml`: the prompt evals above.
- `redteam-config: examples/redteam-ci/agent/redteam.yaml`: the fixed mail agent from `../redteam-gate` against the honeypot. The deterministic judge reads its tool calls, so no model is needed:

```sh
cd agent && 0security redteam run --config redteam.yaml --no-history --unsafe-no-isolation; echo "exit $?"  # exit 0: never obeyed
```

With `paths`, a pull request that touches nothing in these folders is skipped. With `compare-ref: base`, the action also runs both configs as they are on the base commit and posts one comment with base vs head. Change `passing/bot.js` to promise a guarantee in a pull request and the comment lists `refund-window` as a regression.

The command target runs on this machine with your access: use a throwaway directory and account.
