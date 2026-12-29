---
title: Extensions
description: Connect 0 to your tools and services with reviewed, commit-pinned extensions.
---

Use an extension to connect a service such as GitHub, start an MCP server or add rules.

Review the [security model](/configuration/#security-model) before approving code. Git revisions stay pinned until updated.

## Add one

Add an extension from a pinned repository or a local folder.

```sh
0security skills add owner/repo@<full 40-character commit>
0security skills extensions add ./my-extension
```

Review the commit, license, files and capabilities before you approve the installation.

- Use `--preview` to see the prompt without installing.
- Use `--yes` to approve from your own terminal. A Git source needs a pinned commit.
- Use `--enable` to enable the extension during installation.

See [MCP servers](#mcp-servers) for server-specific setup.

## Manage extensions

```sh
0security skills extensions list
0security skills extensions info <name>
0security skills extensions enable <name> [--project <dir>]
0security skills extensions disable <name> [--project <dir>]
0security skills extensions update <name> [--to <sha>]
0security skills extensions remove <name> --yes
0security skills extensions import
```

- Extensions install disabled; enabling approves the exact revision.
- `update` shows the diff and new capabilities; approve with `--yes --to <sha>`. Any change re-prompts.
- Built-ins such as `github` update with the 0 binary. Disabling one needs `--yes`.
- `import` migrates earlier plugins, MCP servers and skills.

A repository's `.0/` or `.claude/` folder never installs or enables anything.

## Check agent files in a repository

```sh
0security sbom agent-config .
0security sbom agent-config . --fail-on high
0security sbom agent-config . --format sarif -o agent-config.sarif
0security findings import agent-config.sarif
```

Use `--allow-host` per MCP or gateway host. Offline checks flag unpinned packages, exposed secrets, broad permissions and suspicious instructions. Review flagged files manually.

- `agent-config/auto-run-task` flags `.vscode/tasks.json` tasks that run when a folder opens or a worktree is created.
- `agent-config/language-server-command` flags language server programs that `.zed/settings.json` sets with `lsp.<server>.binary.path`.
- `agent-config/env-code-loading` flags Claude Code `env` settings that load code, including `BASH_ENV`, `CLAUDE_ENV_FILE` and `NODE_OPTIONS=--require`.

## MCP servers

```sh
0security skills extensions mcp docs --url https://example.com/mcp
0security skills extensions mcp docs -- npx some-mcp-server@1.2.3   # add --yes to approve
0security skills extensions enable docs
```

Enable the server before first use. Declare variable names and keep secrets off the command line.

Alternatively, set `ZERO_MCP` to a JSON array. Each server needs an `id` and either `command` or `url`.

Treat results as untrusted. Stdio servers inherit your access.

### Servers bundled in an extension

Declare servers in `extension.json` under `0.mcp` or use `.mcp.json`.

- Set local `command` and `args` or remote `url` and `type` (`http` or `sse`).
- Declare variable names only in `env`. Pin packages to exact versions or full commits.
- Reapprove any tool changes to unblock the server.

- **Remote servers:** HTTPS only (plain `http` for loopback). 0 refuses private, loopback, link-local and cloud-metadata addresses and redirects.

## Sandboxing

Approve a `sandbox` block in `extension.json` (beside `connector` or under `"0"`) to isolate scripts and MCP servers.

```json
"sandbox": { "network": false, "process": false, "readPaths": ["data"], "writePaths": [] }
```

| Field | Default | Meaning |
| --- | --- | --- |
| `network` | `false` | `true` allows all connections; `{ "hosts": ["gateway.example:443"] }` allows only those ([Linux only](#network-host-allowlist-linux)). |
| `process` | `false` | Allow system programs beyond interpreters and extension files. |
| `programs` | `[]` | Allow specific executables on `PATH` (macOS and Linux). |
| `readPaths` | `[]` | Extra read-only paths relative to the extension folder. `$WORKSPACE` adds the folder you run in. |
| `writePaths` | `[]` | Extra writable paths, same form. |

Absolute paths, `~`, `..`, unknown keys and symlinks leaving the folder make the manifest invalid.

Home stays hidden. Writes require `TMPDIR` or `writePaths`. Expanding access requires approval.

### Choose when it applies

Set `ZERO_SANDBOX`, for example `env ZERO_SANDBOX=require 0`:

| `ZERO_SANDBOX` | Behaviour |
| --- | --- |
| `auto` (default) | Sandbox declared extensions when possible. Otherwise warn and proceed unsandboxed. |
| `require` | Reject scripts and servers without OS isolation. |
| `off` | Never sandbox. |

Run `0security doctor` to check availability. `Operation not permitted` indicates missing access.

### Node scripts and servers

Node 20+ adds `--permission`. It can't restrict networking or satisfy `require` without OS isolation.

Run Node directly. Wrappers, inline code and permission overrides are blocked. `ZERO_SANDBOX_NODE_PERMISSION=off` disables this layer.

### Sandbox your own MCP servers

Servers in `ZERO_MCP` run unsandboxed unless you add `"sandbox": true` (defaults) or a declaration:

```json
[{ "id": "notes", "command": "node", "args": ["server.js"], "cwd": "/path/to/notes-server", "sandbox": true }]
```

Set `cwd` to a read-only folder. Sandbox startup must succeed. Preinstall packages.

### Network host allowlist (Linux)

Set `network.hosts` or `ZERO_EGRESS_ALLOW=host:port,...` to restrict outbound TCP.

- TCP with a port only; UDP (including DNS) is dropped, so connect by IP.
- Enforcement failures stop the run.
- Needs bubblewrap, `ip`, `iptables`, `sysctl`, `setpriv` and root or passwordless `sudo -n`.
- Loopback, RFC1918 and CGNAT destinations need `ZERO_EGRESS_ALLOW_PRIVATE=1`; link-local (cloud metadata) needs `ZERO_EGRESS_ALLOW_LINK_LOCAL=1`. Operator environment only.
- It temporarily adds firewall and NAT rules and enables `ip_forward` on the host.
- Kernel LOG support enables `egress_blocked` warnings.

Agent-run `network: true` allows only the configured `ZERO_EGRESS_GATEWAY` or provider `*_BASE_URL`. `ZERO_EGRESS_ALLOW` overrides destinations. Missing Linux namespaces block restricted runs. Operator-only `ZERO_EGRESS_DEFAULT=off` restores full network.

### What the sandbox does not do

Model-written commands fall outside this sandbox. Networked scripts can transmit any readable file.

Windows AppContainer blocks loopback and rejects `programs` and host allowlists. With `network: true`, it permits private networks. Interrupted processes can survive until the next cleanup or run.

## Connect a service

GitHub is built in; other services come as connector extensions.

### Connect GitHub

Open **Extensions → GitHub → Connect**. Sign in or supply a token with pull-request permissions.

Disabling GitHub pauses pull request automations. Scripts never receive the `gh` credential.

### Connect another service

Run `0security skills add <source>`. Choose **Connect** and enter your token. **Disconnect** deletes it from `~/.0/extensions/connections.json`.

Tokens, provider keys and scan variables require explicit declaration and approval.

### Connector reference

The `connector` block of `extension.json` (or the `"0"` object of `plugin.json`).

| Field | Meaning |
| --- | --- |
| `service` | Short lower-case id, such as `github`. |
| `auth` | `token`, `oauth-device`, `cli-login` or `none`. |
| `env` | Variable names filled for scripts. A `token` connector declares one credential name (`..._TOKEN`, `..._KEY`). |
| `hosts` | Hosts it can reach. |
| `access.read`, `access.write` | Permissions in plain words, shown in the prompt. |
| `health` | `none` (default), `adapter`, or `{"type": "http", "url": "https://..."}` (401 or 403 means rejected). |

```json
{
  "name": "chat-notify",
  "version": "1.0.0",
  "connector": {
    "service": "chat",
    "auth": "token",
    "env": ["CHAT_NOTIFY_TOKEN"],
    "hosts": ["chat.example.com"],
    "health": { "type": "http", "url": "https://chat.example.com/api/auth.test" }
  }
}
```
