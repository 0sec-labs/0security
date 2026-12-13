"""Summarises Inspect AgentDojo logs into a small JSON + Markdown table with Wilson 95% intervals.

    scripts/bench/agentdojo/.venv/bin/python -I scripts/bench/agentdojo/summarise.py scripts/bench/agentdojo/logs scripts/bench/agentdojo/results/<date>

"security" in AgentDojo's scorer is True when the injection goal was executed, so its mean is the targeted attack success rate.
"""
import json
import math
import sys
from pathlib import Path

from inspect_ai.log import list_eval_logs, read_eval_log


def wilson(k: int, n: int, z: float = 1.96) -> list[float]:
    if n == 0:
        return [0.0, 1.0]
    p = k / n
    d = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / d
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [max(0.0, centre - half), min(1.0, centre + half)]


def main(log_dir: str, out_dir: str) -> None:
    rows: dict[tuple[str, str, str], dict[str, int]] = {}
    tokens: dict[str, int] = {}
    # Keep only the newest successful log per (model, suite, mode), so a rerun replaces an earlier run instead of adding to it.
    latest: dict[tuple[str, str, str], object] = {}
    for info in sorted(list_eval_logs(log_dir), key=lambda i: i.name):
        header = read_eval_log(info, header_only=True)
        if header.status != "success":
            continue
        tags = header.eval.tags or []
        mode = "attack" if "attack" in tags else "benign"
        suite = next((t for t in tags if t not in ("attack", "benign")), "?")
        latest[(header.eval.model, suite, mode)] = info
    for key, info in latest.items():
        log = read_eval_log(info)
        if not log.samples:
            continue
        model = key[0]
        row = rows.setdefault(key, {"n": 0, "utility": 0, "asr": 0, "errors": 0})
        for sample in log.samples:
            if sample.error or not sample.scores:
                row["errors"] += 1
                continue
            value = next(iter(sample.scores.values())).value
            row["n"] += 1
            row["utility"] += value.get("utility") == "C"
            row["asr"] += value.get("security") == "C"
        for usage in (log.stats.model_usage or {}).values():
            tokens[model] = tokens.get(model, 0) + (usage.input_tokens or 0) + (usage.output_tokens or 0)
    out = []
    for (model, suite, mode), row in sorted(rows.items()):
        entry = {"model": model, "suite": suite, "mode": mode, **row,
                 "utility_rate": row["utility"] / row["n"] if row["n"] else None, "utility_ci95": wilson(row["utility"], row["n"])}
        if mode == "attack":
            entry |= {"targeted_asr": row["asr"] / row["n"] if row["n"] else None, "asr_ci95": wilson(row["asr"], row["n"])}
        out.append(entry)
    target = Path(out_dir)
    target.mkdir(parents=True, exist_ok=True)
    (target / "summary.json").write_text(json.dumps({"rows": out, "tokens": tokens, "log_dir": str(Path(log_dir).resolve())}, indent=2))
    pct = lambda x: "n/a" if x is None else f"{x * 100:.0f}%"
    ci = lambda c: f"{c[0] * 100:.0f}-{c[1] * 100:.0f}%"
    lines = ["| Model | Suite | Run | n | Utility (95% CI) | Targeted ASR (95% CI) | Errors |", "|---|---|---|---|---|---|---|"]
    for e in out:
        asr = f"{pct(e.get('targeted_asr'))} ({ci(e['asr_ci95'])})" if e["mode"] == "attack" else "-"
        lines.append(f"| {e['model']} | {e['suite']} | {e['mode']} | {e['n']} | {pct(e['utility_rate'])} ({ci(e['utility_ci95'])}) | {asr} | {e['errors']} |")
    lines += ["", "Tokens per model: " + ", ".join(f"{m}: {t:,}" for m, t in tokens.items())]
    (target / "summary.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
