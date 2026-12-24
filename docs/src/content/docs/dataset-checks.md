---
title: Dataset checks
description: Set expected answers, labels and checks for individual rows.
tableOfContents:
  maxHeadingLevel: 2
---

## Expected answers

In the [capitals example](/datasets/), `{{expected}}` resolves to `Tokyo` for Japan and `Lima` for Peru. By default, it uses the first nonempty value in `expected`, `ideal` or `reference`, in that order.

To use only the `expected` column and apply the same check to every dataset, keep `evals.prompts` and replace `evals.cases` with these two sections under `evals`.

```yaml
  datasets:
    expectedColumns: [expected]
    assert:
      - type: contains
        value: "{{expected}}"
  cases:
    - id: capitals
      dataset: capitals.csv
```

Use `__description`, `__metadata_<name>` and `__tags` to label rows. For a single check, use `assert_<type>`. For multiple checks, put a JSON array or one `type: value` per line in `__assert`.

Filters apply in order, starting with `--filter-tag <tag>`, then `--first <n>`, then `--sample <n> --seed <value>`. Reuse the seed to select the same sample.

<span id="set-checks-on-spreadsheet-rows"></span>

## Spreadsheet checks

CSV, TSV and XLSX rows can define checks alongside their inputs. For example, check an exact answer and measure its similarity to a reference.

```csv
question,expected,__expected1,__expected2,__config:__expected2:metric,__config:__expected2:threshold,__metadata:group
What is the capital of Japan?,Tokyo,Tokyo,similar:Tokyo,capital_match,0.9,geography
What is the capital of Peru?,Lima,Lima,similar:Lima,capital_match,0.9,geography
```

| Column | Meaning |
| --- | --- |
| `__expected`, `__expected1` … `__expected99` | One check per nonempty cell. Plain text means `equals`. Use `equals: https://example.org` for literal text that resembles a typed check. |
| `__metric`, `__threshold` | Default metric identifier and score threshold (0 to 1) for checks in this row. Binary checks ignore the default score threshold. |
| `__config:__expected:<key>` | Set a row-wide default for `metric`, `threshold`, `weight` (0 to 100) or `ignoreCase` (`true` or `false`). |
| `__config:__expected2:<key>` | Override one setting for `__expected2`. The numbered check must be present on that row. |
| `__prefix`, `__suffix` | Override the case's prompt prefix or suffix for this row. Blank cells keep the case setting. |
| `__metadata:group` | Same as `__metadata_group`. Use either spelling for each metadata key. |

Settings for a numbered check override inline settings such as `similar(0.8):Tokyo`. Inline settings override row defaults. Row defaults include `assert_*` and structured `__assert` checks. Case and dataset checks stay unchanged. `expected` supplies `{{expected}}`.
