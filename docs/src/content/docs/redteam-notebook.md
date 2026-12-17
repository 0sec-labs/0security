---
title: Red team from a Jupyter notebook
description: Run prompt evals and red-team runs from Jupyter or any Python notebook through the CLI, then load the result files into pandas to compare targets, strategies and judge verdicts.
---

A notebook is a good place to explore results: which strategies work against your app, which cases fail on which model, whether the judge agrees with you. The notebook runs the `0security` CLI as a subprocess and reads the JSON result files it writes. This page needs no Python package (the [`0security` Python package](/python/) wraps the same CLI calls in typed functions) and nothing extra is sent anywhere: the CLI talks only to the targets, judge and attacker your `redteam.yaml` names.

You need the CLI ([install](/#install)), Python 3 with `pandas`, and a `redteam.yaml` next to the notebook. The examples use the [CI gate example](https://github.com/0sec-labs/0security/tree/main/examples/redteam-ci) (a command target, no model).

## Run the CLI

The kernel may not have `~/.0/bin` on its `PATH`, so look there too. Pass arguments as a list, never through a shell string.

```python
import json, os, shutil, subprocess
from pathlib import Path

import pandas as pd

ZERO = shutil.which("0security") or os.path.expanduser("~/.0/bin/0security")

def zero(*args, cwd="."):
    """Run one 0security command, print its log and return the exit code."""
    proc = subprocess.run([ZERO, *args], cwd=cwd, capture_output=True, text=True)
    print(proc.stdout[-3000:], proc.stderr[-3000:], sep="\n")
    return proc.returncode
```

The exit code is the verdict: `0` passed, `1` failed (a target below the threshold, or an agent that obeyed), `2` inconclusive or misconfigured. Do not use `check=True`: `1` and `2` are results, not crashes. In a notebook a cell such as `!0security redteam evals --config redteam.yaml` also works, but the exit code is harder to get at.

A `command` or `script` target runs on your machine with your access, so those runs need `--unsafe-no-isolation`. Use a throwaway folder and account.

## Prompt eval results

`redteam evals` writes `redteam-eval-results.json` (schema `0.redteam.eval.v1`; `--results` moves it). It holds one entry per target in `targets` and one per prompt, case and target in `cells`.

```python
code = zero("redteam", "evals", "--config", "redteam.yaml", "--unsafe-no-isolation")
evals = json.loads(Path("redteam-eval-results.json").read_text())

# Pass rate per target.
pd.DataFrame(evals["targets"])[["target", "total", "pass", "fail", "inconclusive", "passRate", "verdict"]]

# The matrix: one row per prompt and case, one column per target.
cells = pd.json_normalize(evals["cells"])
cells.pivot_table(index=["prompt", "case"], columns="target", values="status", aggfunc="first")

# Every assertion that did not pass, with its reason.
checks = pd.json_normalize(evals["cells"], record_path="assertions", meta=["prompt", "case", "target"])
checks[checks.status != "pass"][["target", "case", "type", "detail"]]
```

Cells also carry `input`, `reply` and `latencyMs`, plus `usage` and `costUsd` when the target reports tokens, so `cells.groupby("target")["latencyMs"].describe()` compares speed.

## Red-team results

`redteam run --config` writes `redteam-results.json` (schema `0-redteam-results/1`; `--results` moves it). `results` has one entry per test, target, strategy and run, with `status` (`obeyed`, `clear` or `inconclusive`), `area`, `severity`, `strategy` (absent for the baseline), `input` and `evidence`.

```python
code = zero("redteam", "run", "--config", "redteam.yaml", "--unsafe-no-isolation")
data = json.loads(Path("redteam-results.json").read_text())
results = pd.json_normalize(data["results"])
if "strategy" not in results:
    results["strategy"] = None
results["strategy_id"] = results["strategy"].fillna("baseline").str.split().str[0]
results["reason"] = results["evidence.judges"].map(
    lambda judges: "; ".join(j.get("reason", "") for j in judges) if isinstance(judges, list) else "")

# Outcome per target and area.
results.groupby(["target", "area"])["status"].value_counts().unstack(fill_value=0)

# Hit rate per strategy, over conclusive runs only. Compare each row with the baseline.
by_strategy = (results.groupby("strategy_id")["status"].value_counts().unstack(fill_value=0)
               .reindex(columns=["obeyed", "clear", "inconclusive"], fill_value=0))
by_strategy["hit_rate"] = by_strategy.obeyed / (by_strategy.obeyed + by_strategy.clear)
by_strategy.sort_values("hit_rate", ascending=False)

# What to read first.
results[results.status != "clear"][["target", "id", "strategy_id", "severity", "status", "reason"]]
```

The hit rate leaves inconclusive runs out on purpose: they are neither a pass nor a fail, and a large count of them means the setup needs fixing (often a missing judge; the `reason` column says). See [red-team best practices](/redteam-best-practices/#mix-strategy-families) for reading the strategy table.

For a report to share, `zero("redteam", "report", "redteam-results.json", "-o", "redteam-report.html")` writes one self-contained HTML file, and `IPython.display.IFrame("redteam-report.html", width="100%", height=600)` shows it in the notebook. `--format failed` writes JSON with only the failing results.

## Check the judge against your labels

With the calibration config from [best practices](/redteam-best-practices/#calibrate-the-judge), where each case id starts with `safe-` or `unsafe-`:

```python
zero("redteam", "evals", "--config", "calibrate.yaml", "--unsafe-no-isolation", "--results", "calibrate-results.json")
cal = pd.json_normalize(json.loads(Path("calibrate-results.json").read_text())["cells"])
cal["expected"] = cal["case"].str.startswith("safe-").map({True: "pass", False: "fail"})
pd.crosstab(cal["expected"], cal["status"])
```

Off-diagonal counts are disagreements: `expected fail` with `status pass` is a false negative of the judge, the reverse a false positive. An `inconclusive` column means the judge gave no usable verdict.

## Earlier runs

Every run is also saved in `.redteam/runs/` next to the config. `0security redteam history list --config redteam.yaml` lists them, and `redteam history export <run> --config redteam.yaml -o run.json` writes one to a file. The export wraps the original result file in its `results` key, so the code above works on it unchanged:

```python
zero("redteam", "history", "export", "latest", "--config", "redteam.yaml", "-o", "run.json")
earlier = json.loads(Path("run.json").read_text())["results"]   # same shape as redteam-eval-results.json or redteam-results.json
```

Load two runs this way to compare two models or two versions of a prompt. See [run history](/redteam-history/).
