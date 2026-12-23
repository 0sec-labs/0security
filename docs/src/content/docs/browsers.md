---
title: Browsers and 0security
description: Connect your browser through an MCP extension and review its permissions.
---

## Add a browser server

Preview the pinned Playwright server.

```bash
0security skills extensions mcp pw -- npx -y @playwright/mcp@0.0.86 --headless --isolated
```

Add `--yes` to install and `--enable` to activate. See [MCP servers](/extensions/#mcp-servers).

This setup hasn't been tested end to end.

## Risks

- Use only your own loopback apps (`http://127.0.0.1:3000`). Avoid real accounts and public sites.
- The server runs outside the [sandbox](/extensions/#sandboxing) with your network access.
- Treat page content and tool results as untrusted. A page can contain prompt injection.
