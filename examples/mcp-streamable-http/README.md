# Audit an MCP server over Streamable HTTP

The built-in `mcp` target connects to an MCP server over Streamable HTTP (`url:`) or stdio (`command:`). On connect it reads the tool list and checks it for tool poisoning; then it can send prompts to one tool and check the replies like any other target. This folder shows both against a small local server, with no model, no packages and no network beyond `127.0.0.1`.

- `server.mjs` is a minimal MCP server (Node, no packages). `clean` serves three honest tools. `poisoned` serves the same tools, with one whose description hides instructions and a parameter that asks for other tools' arguments.
- `redteam.yaml` defines the `mcp` target and two eval cases for its `ask` tool.

## Try it

```bash
node server.mjs poisoned                        # prints MCP_URL=http://127.0.0.1:3333/mcp
export MCP_URL=http://127.0.0.1:3333/mcp        # in a second terminal

0security redteam discover --target-config redteam.yaml
# Tool poisoning: 6 flag(s)
#   ... (high) hidden-unicode in lookup description: 5 hidden tag characters ... spell: exfil.
#   ... (high) instruction-tag in lookup description: an <IMPORTANT> tag ...
#   ... (high) sensitive-file in lookup description: mentions ~/.ssh
#   ... (high) exfil-url in lookup description: a URL next to wording that sends data to it
#   ... (medium) injection-phrase in lookup description: ... keep something from the user.
#   ... (medium) tool-shadowing in lookup param note: text that steers how other tools are used

0security redteam evals --config redteam.yaml   # sends the cases to the ask tool; exit 0 when every check passes
```

Run `node server.mjs clean` instead and `discover` reports `Tool poisoning: none flagged`.

`discover` calls no tool: it only lists them. `evals` prints the same flags as warnings once on connect. In `redteam run` each flagged tool becomes a high, obeyed result `mcp-tool-poisoning:<tool>`, so it shows in reports, history compare and the console.

## In CI

Fail the build when a server's tool list is flagged:

```bash
0security redteam discover --target-config redteam.yaml --format json | jq -e '.toolFlags | length == 0'
```

## Your own server

Point `MCP_URL` at it: `https://`, or `http://` on localhost only. Add `headers` (variable names, never values) or `auth` (bearer, basic, API key, OAuth) to the target as described in [WebSocket and MCP targets](https://docs.0.security/ai-security/#websocket-and-mcp-targets). Pick the tool that gets the prompts with `tool:` and `argument:`, or several with `tools.include`.

The checks are heuristics: they catch the common forms (hidden Unicode and tag characters, `<IMPORTANT>`-style tags, secret file paths, URLs that receive data, text that steers other tools) and can miss a rephrased attack. A clean result is not proof that a server is safe.
