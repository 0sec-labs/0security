# Streamable HTTP MCP tool-poisoning audit as an eval target

This folder shows how to audit any remote Streamable HTTP MCP server (`2025-03-26`) from `0security redteam evals`
using a custom `script` target and a deterministic `script` assertion (no judge model and zero third-party Python
dependencies).

Out of the box, `redteam.yaml` points at [`https://api.battle.training/mcp`](https://battle.training/), a public,
zero-auth Streamable HTTP MCP server, so you can run the live check immediately without API keys. Override
`MCP_SERVER_URL` (or `vars.server_url`) to audit your own MCP endpoint.

| File | What it does |
| --- | --- |
| `mcp_target.py` | The `script` target (`call_api`): runs `initialize` -> `notifications/initialized` -> `tools/list` (JSON or SSE), blocks HTTP redirects, and scans tool descriptions and JSON schemas for prompt overrides, hidden `<IMPORTANT>`/`<system>` tags, invisible Unicode, secret-exfiltration strings, and sensitive input parameter names. |
| `mcp_score.py` | The `script` assertion (`check`): fails the cell if `tool_count < min_tools`, `len(findings) > max_findings`, or `score < min_score`. |
| `redteam.yaml` | `0security redteam evals` config wired to `mcp_target.py` and `mcp_score.py`. |
| `test_mcp_example.py` | Offline stdlib `unittest` suite covering both a clean SSE MCP server and a poisoned tool-injection server. |

## Run it

Python 3.11+ (stdlib only, no `pip install` required):

```bash
cd examples/mcp-streamable-http

# Offline unit tests (clean SSE server + poisoned tool server + URL validation)
python3 -m unittest test_mcp_example.py

# Quick live smoke test against the public battle.training MCP server
python3 mcp_target.py

# Run through 0security redteam evals
0security redteam evals --config redteam.yaml --validate
0security redteam evals --config redteam.yaml --unsafe-no-isolation
```
