---
title: Browsers and 0security
description: "Bring your own browser MCP server to 0security as an extension, and know what protects you when you do."
---
0 has no built-in browser. Add a browser MCP server so a Thread can open pages.

## Add a browser server

```bash
0security skills extensions mcp pw -- npx -y @playwright/mcp@0.0.86 --headless --isolated
```

Nothing installs until you add `--yes`. Pin the version. It is saved turned off (`--enable` turns it on). See [MCP servers](/extensions/#mcp-servers). Not run end to end.

## Risks

- It runs unsandboxed with your network access. See [Sandboxing](/extensions/#sandboxing).
- A page can carry prompt injection. Tool results are untrusted.
- Browse only apps you own on loopback, such as `http://127.0.0.1:3000`. Never the open web or real accounts.
