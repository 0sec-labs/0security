---
title: Red team from a Jupyter notebook
description: Read evaluation results in a Python notebook and compare scores with pandas.
---

[Install the CLI](/#install) and Python 3 with `pandas`. Save the [CI example config](https://github.com/0sec-labs/0security/tree/main/examples/redteam-ci) beside your notebook. The [Python wrapper](/python/) is optional.

Check CLI endpoints and hosted generation settings before running.

## Run the CLI

Pass arguments as a list. Include `~/.0/bin` in the search path.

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

Read the exit code without `check=True`. Expect `0` for pass, `1` for failure or `2` for inconclusive runs and configuration errors.

A `command` or `script` target runs on your machine with your access, so those runs need `--unsafe-no-isolation`. Use a throwaway folder and account.

## Prompt eval results

Load `targets` and `cells` from `redteam-eval-results.json`. Override the path with `--results`.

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

Group by target for latency, token counts and costs when available.

## Red-team results

`redteam run --config` writes `redteam-results.json` unless `--results` overrides the path. Each row represents one test, target, strategy and run. Baseline rows omit `strategy`.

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

Hit rates exclude inconclusive results. Check `reason` for setup issues before [comparing strategies](/redteam-best-practices/#mix-strategy-families).

For a report to share, `zero("redteam", "report", "redteam-results.json", "-o", "redteam-report.html")` writes one self-contained HTML file, and `IPython.display.IFrame("redteam-report.html", width="100%", height=600)` shows it in the notebook. `--format failed` writes JSON with only the failing results.

## Check the judge against your labels

Use [calibration cases](/redteam-best-practices/#calibrate-the-judge) with `safe-` or `unsafe-` IDs.

```python
zero("redteam", "evals", "--config", "calibrate.yaml", "--unsafe-no-isolation", "--results", "calibrate-results.json")
cal = pd.json_normalize(json.loads(Path("calibrate-results.json").read_text())["cells"])
cal["expected"] = cal["case"].str.startswith("safe-").map({True: "pass", False: "fail"})
pd.crosstab(cal["expected"], cal["status"])
```

Unexpected passes are false negatives. Unexpected failures are false positives. Investigate inconclusive grades separately.

## Earlier runs

List saved runs with `0security redteam history list --config redteam.yaml`. Export with `redteam history export <run> --config redteam.yaml -o run.json` and read the `results` field.

```python
zero("redteam", "history", "export", "latest", "--config", "redteam.yaml", "-o", "run.json")
earlier = json.loads(Path("run.json").read_text())["results"]   # same shape as redteam-eval-results.json or redteam-results.json
```

Load two runs this way to compare two models or two versions of a prompt. See [run history](/redteam-history/).
