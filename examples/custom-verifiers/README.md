# Write a custom verifier

Does a ticket classifier recognize both shipping and billing? The same check in
[Python](labels.py) and [JavaScript](labels.mjs) grades [saved replies](replies.json)
offline. You need Python 3, Node.js and a working OS sandbox. No API key is needed.

Run this example with a [current source build](https://docs.0.security/#install)
of the CLI. The v0.49.0 release cannot grade saved replies with `--model-outputs`
or run these verifier assertions.

```sh
node /absolute/path/to/0security/packages/cli/dist/index.js test --config evaluation.yaml \
  --model-outputs replies.json --require-complete --no-history
```

Each `coverage(output, context)` reads the required labels from `context.config`
and returns a score and a reason. A complete reply scores 1. The second reply
covers only shipping and scores 0.5. Both pass at the configured threshold of
0.5, so each metric has a mean score of 0.75 and a pass rate of 100%.

In [evaluation.yaml](evaluation.yaml), change both thresholds to 1 and rerun.
The second case now fails and the command exits with 1. The scores stay the same.

To reuse one implementation, keep its entry in `assertionTemplates` and its
`$template` reference in `defaultTest.assert`. Set `config.required` to a
nonempty list of lowercase labels. The two implementations run together here
so you can compare their results.
