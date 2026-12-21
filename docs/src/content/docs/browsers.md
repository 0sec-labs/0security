---
title: Browsers and 0security
description: "Bring your own browser MCP server to 0security as an extension, and know what protects you when you do."
---
To open a page from a conversation, connect your own browser through MCP. 0security requires a separate browser server.

## Add a browser server

```bash
0security skills extensions mcp pw -- npx -y @playwright/mcp@0.0.86 --headless --isolated
```

The server version is pinned in the example. The command requires `--yes` to install, and installation leaves the server disabled unless you pass `--enable`. See [MCP servers](/extensions/#mcp-servers). This setup has not been tested end to end.

## Risks

- Use the browser only with apps you own on loopback, such as `http://127.0.0.1:3000`. Keep it away from the open web and real accounts.
- The server runs outside the sandbox and has your network access. See [Sandboxing](/extensions/#sandboxing).
- Treat page content and tool results as untrusted. A page can contain prompt injection.
