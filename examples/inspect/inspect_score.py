"""A script assertion that turns the reply of inspect_target.py into a 0security verdict.

The cell passes when Inspect's score for the sample reaches `min_score` (a case var, default 1.0, so a letter grade
must be C). The score itself becomes the cell's score, and the reason names the scorer, the value and the log.
"""

import json


def check(output, context):
    vars_ = (context or {}).get("vars") or {}
    try:
        result = json.loads(output)
        score = float(result["score"])
    except (ValueError, TypeError, KeyError) as error:
        # Not a reply from inspect_target.py: no verdict, so the cell is inconclusive rather than a pass or a fail.
        raise ValueError(f"the reply is not an Inspect result: {error}") from error
    try:
        min_score = float(vars_.get("min_score") or 1.0)
    except ValueError as error:
        raise ValueError(f"min_score must be a number, got {vars_.get('min_score')!r}") from error
    passed = score >= min_score
    value = result.get("value")
    epochs = result.get("epochs") or 1
    reason = (
        f"Inspect scorer {result.get('scorer', '?')} gave {value if isinstance(value, str) else json.dumps(value)}, "
        f"score {score:g} {'>=' if passed else '<'} {min_score:g}, sample {result.get('sample_id')}"
        f"{f' ({epochs} epochs)' if epochs > 1 else ''}, log {result.get('log')}"
    )
    return {"pass": passed, "score": score, "reason": reason}
