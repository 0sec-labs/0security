---
title: Browsers and 0security
description: "Bring your own browser MCP server to 0security as an extension, and know what protects you when you do."
---

0 has no built-in browser. Add a browser MCP server as an extension so a Thread can open pages. Use it only on apps you own.

## Add a browser server

```bash
0security skills extensions mcp pw -- npx -y @playwright/mcp@0.0.86 --headless --isolated
```

This shows the install prompt with the exact command and installs nothing until you add `--yes`. Pin the version. The server is saved turned off (add `--enable` to turn it on at install) and starts when a Thread first uses it. See [MCP servers](/extensions/#mcp-servers).

This recipe has not been run end to end. The command shape comes from the CLI help.

## What protects you

Approvals still apply. Starting the server goes through your "Ask before running commands" setting, and you approve the exact command first.

## What does not protect you

- The server runs without a sandbox, with your network access. The operating system sandbox does not fit this server, which downloads its package at start (`npx`), and host-level network filtering is Linux only. See [Sandboxing](/extensions/#sandboxing).
- A page can contain prompt injection that tries to steer the Thread. Tool results are untrusted.

## Keep it to your own apps

Point the browser at apps you own on loopback, such as `http://127.0.0.1:3000`. Do not browse the open web or sign in to real accounts with it.
