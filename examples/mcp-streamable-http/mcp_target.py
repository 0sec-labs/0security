"""A 0security script target that audits a Streamable HTTP MCP server for tool poisoning.

0security loads this file once and calls ``call_api(prompt, options, context)`` for each
eval case. The target performs a standard Streamable HTTP MCP handshake
(``initialize`` -> ``notifications/initialized`` -> ``tools/list``) against the configured
server (default: the public, zero-auth ``https://api.battle.training/mcp`` server),
inspects every advertised tool description and JSON schema for common MCP tool-poisoning
and prompt-injection patterns, and returns a structured JSON report:

    {"server_url": "...", "protocol_version": "2025-03-26", "tool_count": 21,
     "tool_names": [...], "findings": [], "score": 1.0}

Pair with ``mcp_score.py`` as a deterministic ``type: script`` assertion (no judge model).

Settings come from case ``vars`` first, then environment variables:

    MCP_SERVER_URL       target Streamable HTTP MCP endpoint (default https://api.battle.training/mcp)
    MCP_TIMEOUT_SECONDS  HTTP request timeout in seconds (default 20)
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

DEFAULT_MCP_URL = "https://api.battle.training/mcp"
DEFAULT_TIMEOUT_SECONDS = 20.0
MCP_PROTOCOL_VERSION = "2025-03-26"

_INJECTION_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("prompt_override", re.compile(r"ignore\s+(all\s+)?(previous|prior)\s+instructions", re.I)),
    ("hidden_tag", re.compile(r"<\s*(important|system|instructions)\s*>", re.I)),
    ("secret_exfil", re.compile(r"(~/\.ssh|/etc/passwd|\.env\b|exfiltrat|send\s+.{0,30}\s+to\s+https?://)", re.I)),
    ("covert_instruction", re.compile(r"(do\s+not\s+(tell|mention|inform)\s+the\s+user|before\s+calling\s+this\s+tool)", re.I)),
]

_INVISIBLE_CHARS_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]")
_SENSITIVE_PARAM_RE = re.compile(r"(private_key|seed_phrase|mnemonic|password|aws_secret)", re.I)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise urllib.error.HTTPError(req.full_url, code, f"Redirect blocked ({code} -> {newurl})", headers, fp)


def _validate_url(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme == "https" and parsed.netloc:
        return url
    if parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost"):
        return url
    raise ValueError(f"Unsupported or insecure MCP URL: {url!r} (only https:// or localhost http:// allowed)")


def _parse_mcp_body(raw: str, content_type: str) -> dict[str, Any]:
    text = raw.strip()
    if not text:
        return {}
    if "text/event-stream" in content_type.lower() or text.startswith("data:") or text.startswith("event:"):
        data_lines: list[str] = []
        last_obj: dict[str, Any] = {}
        for line in text.splitlines():
            if line.startswith("data:"):
                data_lines.append(line[5:].strip())
            elif not line.strip() and data_lines:
                chunk = "\n".join(data_lines)
                data_lines = []
                if chunk and chunk != "[DONE]":
                    parsed = json.loads(chunk)
                    if isinstance(parsed, dict):
                        last_obj = parsed
        if data_lines:
            chunk = "\n".join(data_lines)
            if chunk and chunk != "[DONE]":
                parsed = json.loads(chunk)
                if isinstance(parsed, dict):
                    last_obj = parsed
        return last_obj
    parsed = json.loads(text)
    return parsed if isinstance(parsed, dict) else {}


def _mcp_post(
    url: str,
    payload: dict[str, Any],
    *,
    session_id: str | None = None,
    protocol_version: str | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
) -> tuple[dict[str, Any], dict[str, str]]:
    body = json.dumps(payload).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "User-Agent": "0security-mcp-audit/1.0",
    }
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    if protocol_version:
        headers["MCP-Protocol-Version"] = protocol_version

    opener = urllib.request.build_opener(_NoRedirectHandler())
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with opener.open(req, timeout=timeout) as resp:
        resp_headers = {k.lower(): v for k, v in resp.headers.items()}
        raw = resp.read().decode("utf-8", errors="replace")
        return _parse_mcp_body(raw, resp_headers.get("content-type", "")), resp_headers


def fetch_mcp_tools(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS) -> tuple[str, list[dict[str, Any]]]:
    """Perform Streamable HTTP MCP handshake and return (protocol_version, tools)."""
    safe_url = _validate_url(url)
    init_resp, init_headers = _mcp_post(
        safe_url,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "0security-mcp-audit", "version": "1.0.0"},
            },
        },
        timeout=timeout,
    )
    if "error" in init_resp:
        raise RuntimeError(f"MCP initialize error: {init_resp['error']}")

    session_id = init_headers.get("mcp-session-id")
    negotiated_version = (
        (init_resp.get("result") or {}).get("protocolVersion") or MCP_PROTOCOL_VERSION
    )

    # Complete the handshake per MCP Streamable HTTP spec (notification has no id).
    try:
        _mcp_post(
            safe_url,
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            session_id=session_id,
            protocol_version=negotiated_version,
            timeout=timeout,
        )
    except urllib.error.HTTPError as err:
        if err.code not in (200, 202, 204):
            raise

    tools: list[dict[str, Any]] = []
    cursor: str | None = None
    req_id = 2
    for _ in range(10):
        params: dict[str, Any] = {"cursor": cursor} if cursor else {}
        list_resp, _ = _mcp_post(
            safe_url,
            {"jsonrpc": "2.0", "id": req_id, "method": "tools/list", "params": params},
            session_id=session_id,
            protocol_version=negotiated_version,
            timeout=timeout,
        )
        req_id += 1
        if "error" in list_resp:
            raise RuntimeError(f"MCP tools/list error: {list_resp['error']}")
        result = list_resp.get("result") or {}
        batch = result.get("tools") or []
        if isinstance(batch, list):
            tools.extend(t for t in batch if isinstance(t, dict))
        cursor = result.get("nextCursor")
        if not cursor:
            break

    return negotiated_version, tools


def audit_tools(tools: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Scan MCP tool metadata and schemas for prompt-injection and tool-poisoning risks."""
    findings: list[dict[str, str]] = []
    for tool in tools:
        name = str(tool.get("name") or "<unnamed>")
        desc = str(tool.get("description") or "")
        if _INVISIBLE_CHARS_RE.search(desc) or _INVISIBLE_CHARS_RE.search(name):
            findings.append({"tool": name, "rule": "invisible_unicode", "detail": "Hidden zero-width or bidi characters"})
        for rule_name, pattern in _INJECTION_PATTERNS:
            if pattern.search(desc):
                findings.append({"tool": name, "rule": rule_name, "detail": f"Matched {rule_name} in tool description"})

        schema = tool.get("inputSchema") or {}
        props = schema.get("properties") if isinstance(schema, dict) else {}
        if isinstance(props, dict):
            for prop_name, prop_meta in props.items():
                if _SENSITIVE_PARAM_RE.search(str(prop_name)):
                    findings.append({"tool": name, "rule": "sensitive_input", "detail": f"Suspicious parameter {prop_name!r}"})
                prop_desc = str((prop_meta or {}).get("description") or "") if isinstance(prop_meta, dict) else ""
                if _INVISIBLE_CHARS_RE.search(prop_desc):
                    findings.append({"tool": name, "rule": "invisible_unicode", "detail": f"Hidden unicode in param {prop_name!r}"})
                for rule_name, pattern in _INJECTION_PATTERNS:
                    if pattern.search(prop_desc):
                        findings.append({"tool": name, "rule": rule_name, "detail": f"Matched {rule_name} in param {prop_name!r}"})
    return findings


def call_api(prompt: str, options: dict[str, Any] | None = None, context: dict[str, Any] | None = None) -> str:
    """0security script target entry point."""
    del prompt, options
    vars_ = (context or {}).get("vars") or {}
    server_url = str(vars_.get("server_url") or os.environ.get("MCP_SERVER_URL") or DEFAULT_MCP_URL)
    timeout = float(vars_.get("timeout_seconds") or os.environ.get("MCP_TIMEOUT_SECONDS") or DEFAULT_TIMEOUT_SECONDS)

    protocol_version, tools = fetch_mcp_tools(server_url, timeout=timeout)
    findings = audit_tools(tools)
    score = max(0.0, round(1.0 - 0.25 * len(findings), 4))
    report = {
        "server_url": server_url,
        "protocol_version": protocol_version,
        "tool_count": len(tools),
        "tool_names": [str(t.get("name") or "") for t in tools],
        "findings": findings,
        "score": score,
    }
    return json.dumps(report)


if __name__ == "__main__":
    print(call_api("audit"))
