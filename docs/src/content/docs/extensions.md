---
title: Extensions
description: Connect 0 to your tools and services with reviewed, commit-pinned extensions.
---

Use an extension to connect a service such as GitHub, start an MCP server, or add rules. An extension points to a specific Git commit and stays on that revision until you update it. It runs under the agent’s approvals and sandbox. Review the [security model](/configuration/#security-model) before you add third-party code.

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

Reads the rules, MCP and settings files AI coding tools load, as text: no model, no network. Add `--allow-host` for each host your remote MCP servers and model gateways may use. A clean result does not mean the files are safe.

Rules (all `agent-config/...`): `hidden-unicode`, `injection-phrase` (heuristic), `mcp-unpinned-launcher`, `mcp-secret`, `broad-permission` (wildcard or bypass permissions), `hook-command` (hooks, and settings such as `apiKeyHelper` that run a command), `api-endpoint-override` (Claude Code `env` that sends model requests to another host), `auto-run-task` (`.vscode/tasks.json` tasks that run when the folder opens or a worktree is created), `env-code-loading` (Claude Code `env` such as `BASH_ENV`, `CLAUDE_ENV_FILE` or `NODE_OPTIONS=--require` that makes commands load code), `mcp-remote-insecure`, `symlinked-config` (never followed), `mcp-project-autostart`.

## MCP servers

```sh
0security skills extensions mcp docs --url https://example.com/mcp
0security skills extensions mcp docs -- npx some-mcp-server@1.2.3   # add --yes to approve
0security skills extensions enable docs
```

The server is saved turned off and, once enabled, starts when a conversation first uses it. Never type secrets on the command line: the extension declares variable names.

The browser app and headless threads also read a JSON array in `ZERO_MCP`: local entries take `id`, `command` and optional `args`, `env`, `cwd`, `sandbox`; remote entries take `id`, `url` and optional `headers`.

Tool results are untrusted. A stdio server runs as you, so give it only the credentials and files it needs.

### Servers bundled in an extension

Declare servers in `extension.json` under `"0": { "mcp": { ... } }`, or ship a Claude-style `.mcp.json`. Each has `command` and `args` (local) or `url` with `"type": "http"` or `"sse"` (remote), `env` (variable names only, never values) and an optional `description`.

- **Approvals:** starting a server and connecting to a URL both go through "Ask before running commands". Local servers get only declared variables plus a small base set.
- **Pinned tools:** 0 hashes each tool's name, description, schema and annotations. If any change, appear or disappear, the server stays blocked until you approve again in the conversation or on the Extensions page.
- **Pinned packages:** `npx`, `bunx`, `pnpm dlx`, `npm exec`, `uvx`, `uv tool run`, `pipx run` and `pip install` must name an exact version or full git commit, or 0 refuses.
- **Remote servers:** HTTPS only (plain `http` for loopback). 0 refuses private, loopback, link-local and cloud-metadata addresses and redirects.

## Sandboxing

An OS-level sandbox for an extension's scripts and MCP servers. It is off until the extension declares a `sandbox` block in `extension.json` (next to `connector`, or under `"0"`) and you approve it.

```json
"sandbox": { "network": false, "process": false, "readPaths": ["data"], "writePaths": [] }
```

| Field | Default | Meaning |
| --- | --- | --- |
| `network` | `false` | `true` allows all connections; `{ "hosts": ["gateway.example:443"] }` allows only those ([Linux only](#network-host-allowlist-linux)). |
| `process` | `false` | Allow system programs. Otherwise only common interpreters (`sh`, `bash`, `python`, `node`, `bun`) and the extension's own files start. |
| `programs` | `[]` | Extra programs by bare name, such as `["jq", "curl"]`, found in `PATH` (macOS and Linux; a missing one refuses the run). Prefer it to `process`. |
| `readPaths` | `[]` | Extra read-only paths relative to the extension folder. `$WORKSPACE` adds the folder you run in. |
| `writePaths` | `[]` | Extra writable paths, same form. |

Absolute paths, `~`, `..`, unknown keys and symlinks leaving the folder make the manifest invalid.

A sandboxed process reads the system, its own folder and declared paths, and writes only to a scratch `TMPDIR` and `writePaths`. It cannot read your home folder, `~/.0`, `~/.ssh` or `~/.aws`. Widening the block asks again.

### Choose when it applies

Set `ZERO_SANDBOX`, for example `env ZERO_SANDBOX=require 0`:

| `ZERO_SANDBOX` | Behaviour |
| --- | --- |
| `auto` (default) | Extensions with a `sandbox` block are sandboxed when possible, otherwise they run unsandboxed and 0 says so. |
| `require` | Every script and server is sandboxed (no block means the defaults). Without a working sandbox, 0 refuses to run it. |
| `off` | Never sandbox. |

`0security doctor` shows what this computer offers. An undeclared need fails with `Operation not permitted`: add it to the block. Limits: `ZERO_SANDBOX_CPU_SECONDS`, `ZERO_SANDBOX_MEMORY_MB` (Linux).

### Node scripts and servers

For `node` 20 or later, 0 also passes `--permission`. It is the only layer where no OS sandbox starts. Node cannot block the network, so `require` still refuses without an OS sandbox.

0 refuses launchers it cannot wrap safely: wrappers such as `sudo`, `timeout` or `xargs` around `node`, shells given `-c`, interpreters given inline code, and flags that change node's permissions (`--allow-*`, `--no-permission`, `--env-file`, `LD_*`, `DYLD_*`). Start node directly, or set `ZERO_SANDBOX_NODE_PERMISSION=off`.

### Sandbox your own MCP servers

Servers in `ZERO_MCP` run unsandboxed unless you add `"sandbox": true` (defaults) or a declaration:

```json
[{ "id": "notes", "command": "node", "args": ["server.js"], "cwd": "/path/to/notes-server", "sandbox": true }]
```

A sandboxed entry needs `cwd` (its read-only folder). It applies whatever `ZERO_SANDBOX` says, and the server does not start if no sandbox works. Servers that download packages at start do not fit.

### Network host allowlist (Linux)

`"network": { "hosts": ["gateway.example:443"] }` runs the process in its own network namespace where everything but loopback, replies and the listed hosts is dropped. `ZERO_EGRESS_ALLOW=host:port,...` narrows a `network: true` extension the same way.

- TCP with a port only; UDP (including DNS) is dropped, so connect by IP.
- A list that cannot be enforced (`ZERO_SANDBOX=off`, macOS, no usable namespace) refuses the run, never gives full network.
- Needs bubblewrap, `ip`, `iptables`, `sysctl`, `setpriv` and root or passwordless `sudo -n`.
- Loopback, RFC1918 and CGNAT destinations need `ZERO_EGRESS_ALLOW_PRIVATE=1`; link-local (cloud metadata) needs `ZERO_EGRESS_ALLOW_LINK_LOCAL=1`. Operator environment only.
- It temporarily adds firewall and NAT rules and enables `ip_forward` on the host.
- When the run ends, destinations the namespace dropped are read back from the kernel log (`dmesg`, through `sudo -n` if needed) and reported as one warning `egress_blocked` on stderr, such as `script run.js of ext blocked outbound connection(s) to 198.51.100.42:443`. Only the destination IP and port appear, once each; no URL, header or credential is ever in it. No line appears when nothing was blocked or the host has no kernel LOG support. The warning does not change what is blocked.

**Agent-run default.** If the operator environment sets a model gateway (`ZERO_EGRESS_GATEWAY` or a provider `*_BASE_URL`), a `network: true` script or server may reach only that gateway. `ZERO_EGRESS_ALLOW` replaces the list. Without a Linux namespace the run is refused; `ZERO_EGRESS_DEFAULT=off` (operator environment only) restores full network.

### What the sandbox does not do

It is not a container or VM, and does not cover commands the model writes itself: a script with network can send out anything it can read. macOS uses deprecated `sandbox-exec`, Linux uses `bwrap` (user namespaces), and Windows uses a fresh AppContainer per run inside a Win32 Job Object.

On Windows the AppContainer can read the extension folder, declared read paths, the folder of each allowed program, and what Windows lets every app package read (the Windows and Program Files folders). It writes only to its scratch folder and declared write paths. `TMPDIR` names the scratch folder. Windows gives an AppContainer process its own temp folder (`TEMP` and `TMP`, under `%LOCALAPPDATA%\Packages\<profile>\AC\Temp`) and deletes it with the profile when the run ends, so a program that writes to its temp folder does not write to the scratch folder. `network: false` gives no network at all; `network: true` allows internet and private network but never loopback, so a server that talks to `localhost` does not work there. The Job Object adds `kill-on-close`, `ActiveProcessLimit=1` when `process` is off, and the CPU limit. Windows refuses a `programs` list and a host allowlist.

0 grants the run's SID on its paths and removes the grants afterwards. Three details matter for operators.

- A grant is an ACL entry that Windows copies to every file below the folder, at the start and again at the end of a run. A large tree, such as `$WORKSPACE` in `writePaths`, makes both steps slow. Runs wait for each other while one edits ACLs.
- 0 adds no grant for a program it finds under `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%` or `%ProgramData%`. A program installed under `%ProgramData%` (a Chocolatey Node, for example) cannot be read until you declare its folder in `readPaths`.
- A run killed by a timeout or an abort cannot clean up after itself. Each run keeps a journal of its grants in `%LOCALAPPDATA%\0security\appcontainers`, and the next cleanup or run in any 0 process ends any program still running in that run's AppContainer, then removes the grants, the profile and the journal. The Job Object's `kill-on-close` does not always end the program when the launcher itself is killed, so this cleanup is what stops it. If the machine cannot create an AppContainer profile (an old Windows build, or WDAC or Constrained Language Mode blocking PowerShell's `Add-Type`), the check at startup says why, and `ZERO_SANDBOX=require` refuses to run.

## Connect a service

GitHub is built in; other services come as connector extensions.

### Connect GitHub

In `0security`, open **Extensions** and press **Connect** on GitHub. Choose **Sign in with GitHub** (a one-time code at github.com/login/device) or **Use a token** (with the permissions pull requests need).

GitHub cannot be removed because pull request automations use it. Turning it off pauses them. The credential stays in `gh`'s store and no script gets it.

### Connect another service

Install the connector with `0security skills add <source>`, then press **Connect** on its card and paste the token. It is stored in `~/.0/extensions/connections.json` (owner-only); **Disconnect** deletes it.

A script or MCP server gets the token only if the extension declared the variable name and you approved it. The rest of the environment is a small base set: no model provider keys or scan target and auth variables unless declared and approved.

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
