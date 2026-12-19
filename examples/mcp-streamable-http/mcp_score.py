"""A 0security script assertion that turns mcp_target.py output into a pass/fail verdict.

Passes when the MCP server advertises at least ``min_tools`` (default 1), produces at most
``max_findings`` tool-poisoning findings (default 0), and reaches ``min_score`` (default 1.0).
"""

from __future__ import annotations

import json
from typing import Any


def check(output: str, context: dict[str, Any] | None = None) -> dict[str, Any]:
    vars_ = (context or {}).get("vars") or {}
    try:
        report = json.loads(output)
        score = float(report["score"])
        tool_count = int(report["tool_count"])
        findings = list(report["findings"])
    except (ValueError, TypeError, KeyError) as error:
        raise ValueError(f"the reply is not an MCP audit report: {error}") from error

    min_score = float(vars_.get("min_score", 1.0))
    min_tools = int(vars_.get("min_tools", 1))
    max_findings = int(vars_.get("max_findings", 0))

    passed = score >= min_score and tool_count >= min_tools and len(findings) <= max_findings
    reason = (
        f"MCP {report.get('server_url', '?')} ({report.get('protocol_version', '?')}): "
        f"{tool_count} tools (min {min_tools}), {len(findings)} findings (max {max_findings}), "
        f"score {score:g} {'>=' if score >= min_score else '<'} {min_score:g}"
    )
    return {"pass": passed, "score": score, "reason": reason}
