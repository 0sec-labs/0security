# Red-team CI gate example

With v0.49.0, try these two folders from this checkout. They have the same eval config and a different local `bot.js`. No model, network or account is needed for the evaluations. Run from the `examples/redteam-ci` directory:

```sh
(cd failing && DO_NOT_TRACK=1 0security redteam evals --config redteam.yaml --results failing.json) || echo "exit $?"
(cd passing && DO_NOT_TRACK=1 0security redteam evals --config redteam.yaml --results passing.json)
```

The first evaluation exits `1` because the reply promises a guarantee. The second exits `0`. Exit `2` means inconclusive and is never a pass. In CI, run only the passing case and let its exit code determine the step's result. v0.49.0 writes JSON but does not support eval JUnit or history. A current source build requires `--unsafe-no-isolation` for this local command target.

## The 0 action in config mode

`github-action.yml` shows unreleased Action config mode. The v0.49.0 Action does not support `mode: config`, so don't copy this mixed workflow as pinned. For prompt evals on that release, use the [direct eval-only job](https://docs.0.security/prompt-evals/#run-it-in-ci). The reference workflow uses two configs:

- `evals-config: examples/redteam-ci/passing/redteam.yaml`: the prompt evals above.
- `redteam-config: examples/redteam-ci/agent/redteam.yaml`: the fixed mail agent from `../redteam-gate` against the honeypot. The deterministic judge reads its tool calls, so no model is needed:

```sh
cd agent && 0security redteam run --config redteam.yaml --no-history --unsafe-no-isolation; echo "exit $?"  # exit 0: never obeyed
```

With `paths`, a pull request that touches nothing in these folders is skipped. With `compare-ref: base`, the action also runs both configs as they are on the base commit and posts one comment with base vs head. Change `passing/bot.js` to promise a guarantee in a pull request and the comment lists `refund-window` as a regression.

The command target runs on this machine with your access: use a throwaway directory and account.
