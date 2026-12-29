---
title: Datasets
description: Turn each row of a file into a test case. Reuse the same inputs across prompts and models.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="datasets"></span>

## Create a CSV file

Save the questions and expected answers in `capitals.csv`.

```csv title="capitals.csv"
question,expected
What is the capital of Japan?,Tokyo
What is the capital of Peru?,Lima
```

## Map the columns

Save `evaluation.yaml` in the same directory. For each row, the prompt uses `{{question}}` and the `contains` check looks for `{{expected}}` in the reply.

```yaml title="evaluation.yaml"
purpose: Check capital cities
targets:
  - {kind: echo, name: preview}
evals:
  prompts:
    - id: geography
      template: "{{question}}"
  cases:
    - id: capitals
      dataset: capitals.csv
      assert:
        - type: contains
          value: "{{expected}}"
```

<span id="preview-the-cases"></span>
<span id="--validate-is-an-offline-doctor"></span>

## Validate your config

Run this command from the directory with both files using a [source build](/#install). This example needs no API key.

```bash wrap
0 test --config evaluation.yaml --validate
```

Look for `2 cases x 1 prompt x 1 target = 2 cells`. The preview counts the cases without sending either question. Before grading replies, [replace the echo target](/eval-config/). It only repeats the question.

Use `--validate-dataset` to check just the CSV with your config’s dataset settings.

```bash wrap
0 test --config evaluation.yaml --validate-dataset capitals.csv
```

A `problem:` message means the command exits with code `2`. Warnings alone don’t fail CI.

Validation skips targets, judges, embeddings and external graders. [Remote datasets](/dataset-sources/#remote-datasets-opt-in) and [registry prompts](/eval-deployments/#prompts-from-a-registry) can still make network requests.

## File limits

Use CSV, TSV, JSON arrays, JSONL, YAML lists or [Excel](/dataset-sources/). Keep local files under the config directory. Paths can’t contain symlinks or `..`.

- **File** — Up to 1 MB, 1,000 rows and 50 columns.
- **Value** — Up to 4,000 characters.
- **Run** — Up to 500 cases after filtering.

Rows override case variables. [Row checks](/dataset-checks/) run alongside case and dataset checks.

<span id="editing-datasets-in-the-console"></span>

## Edit in the console

1. Open **Datasets** (`/redteam/datasets`). Choose a project file or import CSV, TSV, JSON, JSONL or YAML.
2. In **Cases**, add the inputs, expected reply and checks. You can also select **Add to dataset** on a failed result.
3. Save the dataset. Reference its JSONL file in your config.

```yaml
evals:
  cases:
    - { id: regression, dataset: .redteam/datasets/regression.jsonl, assert: [{ type: not-contains, value: "internal" }] }
```

For CI, commit the reviewed files in `.redteam/datasets`, including `.history`. Check saved replies and metadata for sensitive data first.

Team writes require editor or owner rights and `prompts.write` on licensed servers. Compare the last 20 saves in `.history`. Reload stale copies before editing.
