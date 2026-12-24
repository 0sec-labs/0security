---
title: Evaluations
description: Run the same inputs through different prompts and models. Compare the results before you ship a change.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="test-your-application"></span>

## Create a test

Start with [`evaluation.yaml`](/eval-config/). Choose a model or connect your app.

1. Turn a [production failure](/production-traces/) into a [test case](/datasets/). Add [checks](/eval-assertions/) for correctness, format, latency or cost.
2. Run `0 test`, [pytest](/python/) or [Node.js](/programmatic-api/).
3. [Compare runs](/eval-results/#regression-gate-against-a-baseline) with `0 compare previous latest`. Use `0 improve` to generate alternatives.

For a [source build](/#install), replace `0` with `node /path/to/0security/packages/cli/dist/index.js`. For existing configs, use `0 test --config redteam.yaml`. The source build also accepts `0security redteam evals --config redteam.yaml`.

<span id="compare-two-prompts-offline"></span>

## Try the offline example

Open the sample project [examples/support-routing](https://github.com/0sec-labs/0security/tree/main/examples/support-routing) in your checkout. Use a [current source build](/ai-testing/#run-a-test-offline) to grade the recorded replies.

```bash
0 test --config evaluation.yaml --model-outputs replies/comparison.json --no-history
```

**3 of 4 replies pass** (exit `1`). The candidate passes both cases. The baseline fails one. See [AI Testing](/ai-testing/). Refresh [recorded replies](/eval-results/#grading-recorded-replies-offline) when prompts change.

Check the candidate alone.

```bash
0 test --config evaluation.yaml \
  --prompt prompts/candidate.txt --model-outputs replies/candidate.json \
  --require-complete --no-history
```

Expect **2/2 pass** (exit `0`). Missing replies fail this check.

[Agent prompt for the offline example](/ai-testing/#offline-agent-prompt)

## Review results

Compare [pass rates, latency and cost](/eval-results/). [Rerun failures](/eval-runs/) or [test prompt variants](/eval-generation/).

For v0.49.0, use `0security redteam evals --config <file>`. This release lacks recorded replies, evaluation history and JUnit. [Run in CI](/eval-ci/).

<!-- Keep existing evaluation bookmarks working. -->
<div class="moved-sections" data-pagefind-ignore>
  <a id="write-the-evals" href="/eval-config/">Write the evals</a>
  <a id="chat-format-prompts-and-target-binding" href="/eval-config/#chat-format-prompts-and-target-binding">Chat-format prompts and target binding</a>
  <a id="conditions-loops-and-filters" href="/eval-config/#conditions-loops-and-filters">Conditions, loops and filters</a>
  <a id="lists-structured-values-and-variables-from-files" href="/eval-cases/#lists-structured-values-and-variables-from-files">Lists, structured values and variables from files</a>
  <a id="images-and-audio" href="/eval-config/#images-and-audio">Images and audio</a>
  <a id="scenarios" href="/eval-cases/#scenarios">Scenarios</a>
  <a id="defaults-and-per-case-options" href="/eval-cases/#defaults-and-per-case-options">Defaults and per-case options</a>
  <a id="assertion-templates" href="/eval-cases/#assertion-templates">Assertion templates</a>
  <a id="splitting-a-config-into-files" href="/eval-config/#splitting-a-config-into-files">Splitting a config into files</a>
  <a id="prompts-from-files" href="/eval-config/#prompts-from-files">Prompts from files</a>
  <a id="script-prompts-and-case-generators" href="/eval-config/#script-prompts-and-case-generators">Script prompts and case generators</a>
  <a id="generate-test-cases-and-prompts" href="/eval-generation/">Generate test cases and prompts</a>
  <a id="generating-cases-with-your-own-model" href="/eval-generation/#generating-cases-with-your-own-model">Generating cases with your own model</a>
  <a id="generating-cases-from-documents" href="/eval-generation/#generating-cases-from-documents">Generating cases from documents</a>
  <a id="drafting-assertions-with-your-own-model" href="/eval-generation/#drafting-assertions-with-your-own-model">Drafting assertions with your own model</a>
  <a id="suggesting-prompt-variants-with-your-own-model" href="/eval-generation/#suggesting-prompt-variants-with-your-own-model">Suggesting prompt variants with your own model</a>
  <a id="use-external-prompts-and-deployments" href="/eval-deployments/">Use external prompts and deployments</a>
  <a id="prompts-from-a-registry" href="/eval-deployments/#prompts-from-a-registry">Prompts from a registry</a>
  <a id="gateways" href="/eval-deployments/#gateways">Gateways</a>
  <a id="compare-gateway-deployments" href="/eval-deployments/#compare-gateway-deployments">Compare gateway deployments</a>
  <a id="multi-turn-cases-and-stored-replies" href="/eval-cases/#multi-turn-cases-and-stored-replies">Multi-turn cases and stored replies</a>
  <a id="datasets" href="/datasets/">Datasets</a>
  <a id="excel-workbooks" href="/dataset-sources/#excel-workbooks">Excel workbooks</a>
  <a id="editing-datasets-in-the-console" href="/datasets/#editing-datasets-in-the-console">Editing datasets in the console</a>
  <a id="validate-your-config" href="/datasets/#validate-your-config">Validate your config</a>
  <a id="remote-datasets-opt-in" href="/dataset-sources/#remote-datasets-opt-in">Remote datasets (opt-in)</a>
  <a id="sharepoint" href="/dataset-sources/#sharepoint">SharePoint</a>
  <a id="assertions" href="/eval-assertions/">Assertions</a>
  <a id="text" href="/eval-assertions/#text">Text</a>
  <a id="shape" href="/eval-assertions/#shape">Shape</a>
  <a id="measures-and-scores" href="/eval-assertions/#measures-and-scores">Measures and scores</a>
  <a id="model-graded" href="/eval-assertions/#model-graded">Model-graded</a>
  <a id="grading-against-a-workspace-agent-rubric" href="/eval-assertions/#grading-against-a-workspace-agent-rubric">Grading against a workspace: agent-rubric</a>
  <a id="ranking-without-a-model-max-score" href="/eval-assertions/#ranking-without-a-model-max-score">Ranking without a model: max-score</a>
  <a id="external-graders-opt-in" href="/eval-assertions/#external-graders-opt-in">External graders (opt-in)</a>
  <a id="groups-assert-set" href="/eval-assertions/#groups-assert-set">Groups: assert-set</a>
  <a id="tool-calls-is-valid-function-call-and-tool-call-f1" href="/eval-assertions/#tool-calls-is-valid-function-call-and-tool-call-f1">Tool calls: is-valid-function-call and tool-call-f1</a>
  <a id="trajectory-tool-called-tool-sequence-and-skill-used" href="/eval-assertions/#trajectory-tool-called-tool-sequence-and-skill-used">Trajectory: tool-called, tool-sequence and skill-used</a>
  <a id="trace-spans-trace-span-count-trace-span-duration-and-trace-error-spans" href="/eval-assertions/#trace-spans-trace-span-count-trace-span-duration-and-trace-error-spans">Trace spans: trace-span-count, trace-span-duration and trace-error-spans</a>
  <a id="more-model-graded-checks" href="/eval-assertions/#more-model-graded-checks">More model-graded checks</a>
  <a id="agent-checks" href="/eval-assertions/#agent-checks">Agent checks</a>
  <a id="conversation-checks" href="/eval-assertions/#conversation-checks">Conversation checks</a>
  <a id="metrics-reference" href="/eval-assertions/#metrics-reference">Metrics reference</a>
  <a id="output-transforms" href="/eval-metrics/#output-transforms">Output transforms</a>
  <a id="per-assertion-transforms" href="/eval-metrics/#per-assertion-transforms">Per-assertion transforms</a>
  <a id="variable-transforms" href="/eval-metrics/#variable-transforms">Variable transforms</a>
  <a id="metrics" href="/eval-metrics/#metrics">Metrics</a>
  <a id="re-running-failures-and-a-subset" href="/eval-runs/#re-running-failures-and-a-subset">Re-running failures and a subset</a>
  <a id="grading-recorded-replies-offline" href="/eval-results/#grading-recorded-replies-offline">Grading recorded replies offline</a>
  <a id="ad-hoc-vars-prompts-tests-and-targets" href="/eval-runs/#ad-hoc-vars-prompts-tests-and-targets">Ad-hoc vars, prompts, tests and targets</a>
  <a id="watch-mode" href="/eval-runs/#watch-mode">Watch mode</a>
  <a id="keys-from-a-env-file" href="/eval-runs/#keys-from-a-env-file">Keys from a .env file</a>
  <a id="hooks" href="/eval-runs/#hooks">Hooks</a>
  <a id="reading-the-result" href="/eval-results/#reading-the-result">Reading the result</a>
  <a id="write-the-table-to-google-sheets-opt-in" href="/eval-results/#write-the-table-to-google-sheets-opt-in">Write the table to Google Sheets (opt-in)</a>
  <a id="importing-openai-evals-results" href="/eval-results/#importing-openai-evals-results">Importing OpenAI Evals results</a>
  <a id="regression-gate-against-a-baseline" href="/eval-results/#regression-gate-against-a-baseline">Regression gate against a baseline</a>
  <a id="the-model-judge-verdict-cache-voting-and-calibration" href="/eval-metrics/#the-model-judge-verdict-cache-voting-and-calibration">The model judge: verdict cache, voting and calibration</a>
  <a id="resume-an-interrupted-evaluation" href="/eval-runs/#resume-an-interrupted-evaluation">Resume an interrupted evaluation</a>
  <a id="speed-limits-retries-repeats-and-the-cache" href="/eval-runs/#speed-limits-retries-repeats-and-the-cache">Speed, limits, retries, repeats and the cache</a>
  <a id="adaptive-concurrency" href="/eval-runs/#adaptive-concurrency">Adaptive concurrency</a>
  <a id="run-it-in-ci" href="/eval-ci/#run-it-in-ci">Run it in CI</a>
  <a id="set-checks-on-spreadsheet-rows" href="/dataset-checks/#set-checks-on-spreadsheet-rows">Set checks on spreadsheet rows</a>
  <a id="compose-variables-explicitly" href="/eval-cases/#compose-variables-explicitly">Compose variables explicitly</a>
  <a id="convert-legacy-excel-datasets" href="/dataset-sources/#convert-legacy-excel-datasets">Convert legacy Excel datasets</a>
  <a id="--validate-is-an-offline-doctor" href="/datasets/#--validate-is-an-offline-doctor">Validate your config</a>
</div>
