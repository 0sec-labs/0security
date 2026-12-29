---
title: Changelog
description: Release notes and migration steps for 0.36.
---

See [GitHub Releases](https://github.com/0sec-labs/0security/releases) or browse the [changelog since v0.11.0](https://github.com/0sec-labs/0security/blob/main/docs/CHANGELOG.md).

## Moving to extensions (0.36)

Version 0.36 replaces plugins with [extensions](/extensions/). The first launch imports your data and keeps the originals.

Run `0 skills extensions import` to review the migration report.

- **GitHub and model-written plugins** marked “could not migrate” stay disabled. Replace them with scripts or MCP servers.
- **Custom MCP servers** need approval as local extensions.
- **Token-only connections** need approval and a new token.
