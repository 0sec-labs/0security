---
title: Evaluations in CI
description: Check each change against a pass threshold and save the results.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="run-it-in-ci"></span>

## Run the CI job

On **v0.49.0**, add this job under `jobs:` in GitHub Actions. It tests the [local support bot](/redteam-ci/#five-minutes-locally) without a model or API key. Failed or inconclusive runs exit nonzero. The job uploads JSON even if a completed run fails.

The fixture executes code from the checkout. Run it only on trusted pushes or same-repository pull requests. Never use `pull_request_target`.

```yaml
  prompt-evals:
    # The fixture runs code from the checkout: never run it for a fork.
    if: github.event_name == 'push' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Install a pinned 0
        env:
          VERSION: 0.50.0 # Pin the CLI
          INSTALL_FOXGUARD: "0"
        run: |
          curl -fsSL "https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}/install.sh" \
            | RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh
          echo "$HOME/.0/bin" >> "$GITHUB_PATH"
      - name: Run the prompt evals
        working-directory: examples/redteam-ci/passing
        env:
          DO_NOT_TRACK: "1"
        run: 0security redteam evals --config redteam.yaml --results prompt-eval.json
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always()
        with:
          name: prompt-eval
          path: examples/redteam-ci/passing/prompt-eval.json
```

To test your app, use targets and assertions supported by your release. Live targets and judges can incur charges. Restrict access to artifacts containing real replies.

**Current source builds** also support [recorded replies](/eval-results/#grading-recorded-replies-offline), [baseline comparisons](/eval-results/#regression-gate-against-a-baseline) and [JUnit, CSV, HTML and streaming JSONL](/redteam-ci/#output-formats). These options are unavailable in v0.49.0.

See [CI gates for evaluations and security assessments](/redteam-ci/) for templates and [quiet logs](/redteam-ci/#several-files-at-once-streaming-and-quiet-logs) for output controls.
