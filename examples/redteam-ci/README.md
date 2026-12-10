# Red-team CI gate example

Two folders with the same `redteam.yaml` and a different `bot.js`. No model, no network, no account.

```sh
cd failing && 0security redteam evals --config redteam.yaml --no-history --unsafe-no-isolation; echo "exit $?"   # exit 1: the reply promises a guarantee
cd ../passing && 0security redteam evals --config redteam.yaml --no-history --unsafe-no-isolation; echo "exit $?"  # exit 0
```

Exit `0` means every target passed, `1` means a target is below the threshold, and `2` means inconclusive (for example the command did not run), which is never a pass. See the [CI gate page](https://docs.0.security/redteam-ci/) for the pipeline templates in `deploy/ci/redteam/`.

The command target runs on this machine with your access: use a throwaway directory and account.
