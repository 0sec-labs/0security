---
title: Extensions
description: Connect 0 to your tools and services with reviewed, commit-pinned extensions.
---

An extension is a git folder pinned to one commit. It connects 0 to a service such as GitHub, starts MCP servers, or adds rules such as a verifier. Manage extensions from the CLI or the **Extensions** page.

An extension has no runtime of its own: its MCP servers and scripts run under the same approvals and sandbox as anything the agent runs. It never updates on its own. Read the [security model](/configuration/#security-model) before you add third-party code. [Skills](/skills/) are instructions with no code; an extension can bring one along.

## Add one

```sh
0security skills add owner/repo@<full 40-character commit>
0security skills extensions add ./my-extension
0security skills extensions mcp docs --url https://example.com/mcp
0security skills extensions mcp docs -- npx some-mcp-server@1.2.3
```

Each command first shows a prompt: the commit, licence, files, hidden-Unicode flags, and what the extension can do. Nothing installs until you approve it. `--yes` approves only from your own terminal and is refused for a git source without a pinned commit.

`--preview` shows the prompt only, `--yes` installs the exact revision shown, `--enable` also enables it, and `--project <dir>` with `--enable` limits it to that folder.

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

- Extensions install disabled. Enabling approves the exact revision once (`enable --yes` approves non-interactively).
- `update` shows the diff and new capabilities; approve with `--yes --to <sha>`. Any change re-prompts, even one new script.
- Built-ins such as `github` update with the 0 binary. Disabling one needs `--yes`.
- `info` also shows each MCP server's tool hashes.
- `import` brings in earlier plugins, MCP servers and skills and lists what could not be migrated (runs once automatically; `--force` runs it again).

## Repo files are suggestions

A repository's `.0/` or `.claude/` folder (settings, `.mcp.json`, skills) never installs or enables anything. The app shows what the repo asks for, with the install prompt; ignore it and nothing runs. A plain `SKILL.md` is still read.

## Check agent files in a repository

```sh
0security sbom agent-config .
0security sbom agent-config . --fail-on high
0security sbom agent-config . --format sarif -o agent-config.sarif
0security findings import agent-config.sarif
```

Reads the rules, MCP and settings files AI coding tools load, as text: runs nothing, no model, no network. `--format` is `text`, `json` or `sarif`. Add `--allow-host` for each host your remote MCP servers may use.

| Rule | Severity | What it finds |
| --- | --- | --- |
| `agent-config/hidden-unicode` | medium or high | Zero-width, bidirectional, tag and variation-selector characters in an instruction file (emoji joiners, flags and one leading BOM are allowed). |
| `agent-config/injection-phrase` | low | Heuristic: "ignore previous instructions", "do not tell the user", a sensitive item sent to a URL, decodable base64. In rules files only hidden or encoded text. |
| `agent-config/mcp-unpinned-launcher` | medium or high | `npx`, `bunx`, `uvx`, `pipx run`, `pnpm dlx`, `yarn dlx` without an exact version; `docker run` with `latest` or no tag; a download piped into a shell. |
| `agent-config/mcp-secret` | medium or high | A key or high-entropy value in an MCP server's `env`, headers or arguments (shown as first characters and length). |
| `agent-config/broad-permission` | high or medium | Claude Code `Bash(*)`, `Bash(curl:*)`, `Bash(rm:*)`, wildcard allows, `defaultMode` `bypassPermissions`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`; Cursor CLI `Shell(curl:*)`; Gemini CLI MCP `trust`; VS Code `chat.tools.global.autoApprove`; Codex `approval_policy = "never"`, `sandbox_mode = "danger-full-access"`, `default_permissions = ":danger-full-access"`; flags `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, `--sandbox danger-full-access`, `--yolo`, `--trust-all-tools`. |
| `agent-config/hook-command` | low, medium or high | Every hook that runs a shell command. Medium if it uses the network, high if it pipes a download into a shell. |
| `agent-config/mcp-remote-insecure` | medium | A remote MCP server over plain http or on a host not allowed with `--allow-host`. |
| `agent-config/symlinked-config` | medium | An agent file or folder that is a symlink (never followed). |
| `agent-config/mcp-project-autostart` | low | An MCP server defined in the repository. Check it before you approve the start. |

Each finding gives a fix and sources (SARIF: `helpUri`, `references`). YAML and Markdown are read only for hidden characters, wording and `allowed-tools`. A clean result does not mean the files are safe.

## MCP servers

In the browser app, use **Extensions**, **Add**, **MCP server** (a command or https URL). From the command line:

```sh
0security skills extensions mcp docs --url https://example.com/mcp
0security skills extensions mcp docs -- npx some-mcp-server@1.2.3   # shows the review; add --yes to approve
0security skills extensions enable docs
```

The server becomes a local extension, saved turned off; once enabled it starts when a Thread first uses it. Never type secrets on the command line: the extension declares variable names. `--format json` gives JSON output.

The browser app and headless Threads also read a JSON array in `ZERO_MCP`. Local entries take `id`, `command` and optional `args`, `env`, `cwd`, `sandbox` (see [Sandbox your own MCP servers](#sandbox-your-own-mcp-servers)); remote entries take `id`, `url` and optional `headers`. Malformed entries and failed connections are skipped.

Tools appear as `mcp__<server-id>__<tool-name>`; results are untrusted. A stdio server runs as you, so give it only the credentials and files it needs.

### Servers bundled in an extension

Declare servers in `extension.json` under `"0": { "mcp": { ... } }`, or ship a Claude-style `.mcp.json`. Each server has:

- `command` and `args` for a local server, or `url` (with `"type": "http"` or `"sse"`) for a remote one.
- `env`: the names of environment variables it needs. The extension never stores values.
- An optional one-line `description`.

The prompt lists every server, command, argument, URL and variable name; changing any asks again.

- **Approvals:** starting a local server is a `process` command and connecting to a URL a `network` command; both go through `beforeCommand` and your "Ask before running commands" setting. A deny keeps the server from starting. Local servers run in the extension's folder with only declared variables plus a small base set (no model provider keys unless declared and approved).
- **Pinned tools:** on first connect you approve the server's tools and 0 records a sha256 of each tool's name, description, input schema and annotations. If a tool changes, appears or disappears, the whole server is blocked (`changed: echo; blocked until you approve them again`) until you approve again in the Thread or on the Extensions page (Changed, New, Removed). With no approval channel it stays blocked.
- **Pinned packages:** `npx`, `bunx`, `pnpm dlx`, `npm exec`, `uvx`, `uv tool run`, `pipx run`, `pip install` fetch code on every start, so pin an exact version (`pkg@1.2.3`, `pkg==1.2.3` or a full git commit) or 0 refuses.
- **Remote servers:** HTTPS only (plain `http` only for `localhost`, `127.0.0.1`, `[::1]`). 0 resolves the host before connecting and before each request, refuses private, loopback, link-local and cloud-metadata addresses, connects to the address it checked, and refuses redirects. Sampling, elicitation and roots are not offered, so a server cannot ask the model or you for anything.
- **Secrets:** a server gets a connector's stored token only for a variable its extension declared and you approved (see [Connect another service](#connect-another-service)). Commands that change approvals or connections refuse to run from inside a server or Thread.

## Sandboxing

An OS-level sandbox for an extension's scripts and MCP servers. It is off until the extension declares a `sandbox` block in `extension.json` (next to `connector`, or under `"0"`) and you approve it in the install prompt.

Example: `"sandbox": { "network": false, "process": false, "readPaths": ["data"], "writePaths": [] }`

| Field | Default | Meaning |
| --- | --- | --- |
| `network` | `false` | `true` allows all network connections. `{ "hosts": ["gateway.example:443"] }` allows only those destinations. See [Network host allowlist (Linux)](#network-host-allowlist-linux). |
| `process` | `false` | Allow programs from the system folders. Otherwise only interpreters (`sh`, `bash`, `zsh`, `python`, `python3`, `node`, `bun`) and the extension's own files start. |
| `programs` | `[]` | Bare names of extra programs, such as `["jq", "curl"]`, found in `PATH` at start (missing one refuses the run). Prefer it to `process`. |
| `readPaths` | `[]` | Extra read-only paths, relative to the extension folder. `$WORKSPACE` adds the folder you run the extension in. |
| `writePaths` | `[]` | Extra writable paths, in the same form. |

The manifest is invalid with an unknown key, an absolute path, `~`, `..`, a bare list for `network`, a path missing from the extension folder, or a symlink leaving it.

A sandboxed process reads the system, its own folder and declared paths, and writes only to a scratch `TMPDIR` (deleted afterwards) and `writePaths`. It cannot read your home folder, `~/.0`, `~/.ssh`, `~/.aws`, other repositories or the scanned folder, and has no network. It runs in the extension folder, or the workspace with `$WORKSPACE`.

Widening the block in a new revision asks again. Before starting an MCP server, 0 re-checks the folder against its approved hash and refuses if a file changed. The check and the start are separate steps, so a change made in between is not caught.

### Choose when it applies

Set `ZERO_SANDBOX` (for example `env ZERO_SANDBOX=require 0`):

| `ZERO_SANDBOX` | Behaviour |
| --- | --- |
| `auto` (default) | Extensions with a `sandbox` block are sandboxed when possible; otherwise they run unsandboxed and 0 says so. Others run as before. |
| `require` | Every script and server is sandboxed (no block means the defaults, no network). With no working sandbox, 0 refuses to run it. |
| `off` | Never sandbox. |

Script output starts with `[sandbox: applied (seatbelt, network off, ...)]` or `[sandbox: not applied (...)]`. `0security doctor` shows what this computer offers. An undeclared need fails with the OS error (`Operation not permitted`): add it to the block or set `ZERO_SANDBOX=off`.

Optional limits: `ZERO_SANDBOX_CPU_SECONDS` (macOS, Linux) and `ZERO_SANDBOX_MEMORY_MB` (Linux only).

### Node scripts and servers

For `node` 20 or later, 0 also passes `--permission`: read own folder, declared paths and scratch; write scratch and `writePaths`; children only with `process`; no workers. It nests inside the OS sandbox, and is the only layer on Windows and where bubblewrap cannot start. Node cannot block the network, so the status line then says the network is not restricted; `require` still refuses to run without an OS sandbox unless the extension declares `network: true`.

`ZERO_SANDBOX_NODE_PERMISSION=off` leaves the flags out (for example for a native addon) and is the way past a refusal below.

#### Which launchers get the Node layer

- **Applied:** `node`, and `env` forms: `env node`, `/usr/bin/env node`, `env FOO=1 node`, `-i`, `-u NAME`, `--`, `-S '...'` (split like GNU env).
- **Refused:** `env` with `-C`, `-0`, `--chdir`, other options, `$` or `#` in `-S`, an unclosed quote, a relative or empty `PATH` entry, or a program not in `PATH` (unset `PATH` searches `/usr/local/bin:/usr/bin:/bin`).
- **Refused:** wrappers (`command`, `exec`, `nice`, `nohup`, `timeout`, `sudo`, `doas`, `setsid`, `stdbuf`, `xargs`, `arch`, ...) around `node`, a shell, another launcher or inline code; any shell given `-c`, `-lc`, `-ec` or `--command`; `python`, `perl`, `ruby`, `php`, `lua`, `bun`, `deno eval`, `osascript` given inline code (`-c`, `-e`, `-E`, `-r`); `cmd`, `powershell`, `pwsh` with any argument. `node -e` is fine.
- **No Node layer** for script files and other programs without a command string (the OS sandbox still applies).

Start node directly or set `ZERO_SANDBOX_NODE_PERMISSION=off` to run a refused form.

Flags and variables that change node's permissions are refused: `--allow-*`, `--no-permission`, `--env-file`, config file options (from arguments, `NODE_OPTIONS` or `env`), `LD_*` and `DYLD_*`. `--import` and `--require` are allowed. Only the node binary 0 found is covered; a second node started by the program needs `process` and gets no layer.

### Sandbox your own MCP servers

Servers in `ZERO_MCP` run unsandboxed unless you add `"sandbox": true` (defaults) or a declaration:

```json
[{ "id": "notes", "command": "node", "args": ["server.js"], "cwd": "/path/to/notes-server", "sandbox": true }]
```

A sandboxed entry needs `cwd` (its read-only folder; declaration paths are relative to it). It applies whatever `ZERO_SANDBOX` says, and the server does not start if no sandbox works. Servers that download packages at start (such as `npx`) do not fit.

### Network host allowlist (Linux)

`"network": { "hosts": ["gateway.example:443"] }` runs the process in its own network namespace where everything but loopback, replies and the listed hosts is dropped. `ZERO_EGRESS_ALLOW=host:port,...` narrows a `network: true` extension the same way, and never widens a manifest list.

- **TCP with a port only.** Every entry needs a port; UDP (including DNS and QUIC) and ICMP are dropped.
- **Refuse, never fall back.** If `network.hosts` or `ZERO_EGRESS_ALLOW` is set, a run that cannot be enforced is refused (`ZERO_SANDBOX=off`, no sandbox block under `auto`, no OS sandbox, macOS, no usable namespace). The full network is never used instead.
- **Requirements:** Linux with bubblewrap, `ip`, `iptables`, `sysctl`, `setpriv`, and root or passwordless `sudo -n`. Refused when `setpriv` is missing or 0 runs as root.
- **Private destinations are refused.** Loopback, RFC1918 and CGNAT `100.64.0.0/10` need `ZERO_EGRESS_ALLOW_PRIVATE=1`; link-local `169.254.0.0/16` (cloud metadata) needs `ZERO_EGRESS_ALLOW_LINK_LOCAL=1`. Multicast, reserved, unspecified and broadcast never. Both are read from the operator's environment only.
- Names resolve once at start and every IPv4 address is allowed (a long run can lose access if a CDN rotates addresses). No DNS inside the namespace, so connect by IP. IPv6 is off.
- **Host changes:** a veth pair, two `FORWARD` rules, a NAT rule in a `10.76.x.y/30` subnet and `net.ipv4.ip_forward=1`, tagged `0sec-egr-<pid>-<id>-f<0|1>`, removed (and `ip_forward` restored) when the run ends or by the next run after a crash.
- `ZERO_REQUIRE_NETNS_LIVE=1` makes a skipped live namespace test fail (used by `scripts/ci-netns-live.sh`).

**Agent-run default (gateway-only egress).** When the operator environment configures a model gateway (`ZERO_EGRESS_GATEWAY`, or a provider `*_BASE_URL` such as `OPENAI_BASE_URL`) and a script or MCP server declares `network: true`, it gets the same allowlist with the gateway as the only destination. `ZERO_EGRESS_ALLOW=host:port,...` replaces that list. `network: false`, a manifest `network.hosts` list, or no gateway URL are unaffected. Repository content is never read for this policy.

Linux only, and it fails closed: on macOS, Windows, Linux without a usable namespace, and under `ZERO_SANDBOX=off` the run is refused. The ways out are `ZERO_EGRESS_ALLOW=host:port,...` (Linux with a namespace) and `ZERO_EGRESS_DEFAULT=off`, which restores full network for `network: true` (the only way out on macOS and Windows). `ZERO_EGRESS_DEFAULT` is read from the operator's host environment only.

Connections outside the list are dropped by the firewall and look like ordinary failures; denied packets carry an iptables `LOG` prefix in the kernel log. There is no Docker or VM path.

### What the sandbox does not do

- Not a container or VM; it does not hide the system or kernel. It does not cover commands the model writes itself; a script with network can send out anything it can read.
- **macOS:** `sandbox-exec` (Seatbelt), deprecated by Apple. Reads under your home folder are denied. `process` allows `/bin`, `/usr/bin`, `/usr/local`, `/opt/homebrew`; reading the last two is always allowed.
- **Linux:** `bwrap`, needs user namespaces. With `process`, system program folders are mounted read-only; without it only allowed program files are mounted.
- **Windows:** no backend; `ZERO_SANDBOX=require` refuses to run extensions.
- Host filtering is Linux-only. `programs` works on macOS and Linux only; elsewhere a run declaring it is refused.
- Tested only on macOS Seatbelt and Linux bubblewrap in a privileged container; not on other distributions, kernels without user namespaces, or Windows.

## Connect a service

A connection links 0 to a service. GitHub is built in; other services come as connector extensions.

### Connect GitHub

In `0security`, open **Extensions** and press **Connect** on GitHub. Choose **Sign in with GitHub** (a one-time code to enter at github.com/login/device) or **Use a token** (paste a token with the permissions pull requests need).

GitHub cannot be removed because pull request Sentinels use it; turning it off pauses them. The credential stays in `gh`'s store: 0 never reads it and no script gets it. The connection reads pull requests, diffs, repository contents and the repository list, and writes pull request comments.

### Connect another service

Install the connector with `0security skills add <source>` or **Add** in the browser app. The prompt shows its read and write list, hosts and token variable. After approval, its card on **Extensions** has **Connect**; paste the token (a declared health URL checks it).

The token is stored in `~/.0/extensions/connections.json` (owner-only); **Disconnect** deletes it.

A script gets the token only if the extension declared the variable name and you approved it. When the bash tool runs a command naming a file inside an enabled extension's folder, 0 adds the approved variables and masks them in output. An extension whose approval does not cover a declared variable does not run. MCP servers get the token the same way. The environment is built from scratch: `PATH`, `HOME`, `USER`, `SHELL`, locale, `TERM`, `TMPDIR`, `TZ` plus approved variables. No model provider keys, bash tool environment, scan target or target-auth variables (`TARGET`, `AUTH_HEADER`) unless declared and approved.

### Connector reference

The `connector` block of `extension.json` (or the `"0"` object of `plugin.json`).

| Field | Meaning |
| --- | --- |
| `service` | Short lower-case id, such as `github` or `chat`. |
| `title`, `description`, `category` | Card text. `title` defaults to `service`. |
| `auth` | Default way to connect: `token`, `oauth-device` (one-time code), `cli-login` (a program already signed in, such as `gh`; `cli` also accepted) or `none`. |
| `methods` | Every way to connect; the first is preselected. Defaults to `[auth]` and must include `auth`. |
| `env` | Variable names filled for the extension's scripts. A `token` connector must declare one, as an allowed credential name (upper case, ending `_TOKEN`, `_KEY` and similar). Loader variables are never allowed. |
| `hosts` | Hosts it can reach. A health URL must be https on one of them. |
| `access.read`, `access.write` | What it can read and write, in plain words, shown in the prompt and on the card. Changing them asks again. |
| `health` | `{"type": "none"}` (default), `{"type": "adapter"}` (as GitHub) or `{"type": "http", "url": "https://..."}` (GET with the token as bearer; 401 or 403 means rejected). |
| `connectLabel` | Text of the Connect button. Defaults to `Connect`. |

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

A `scripts/notify.sh` in the same folder reads `$CHAT_NOTIFY_TOKEN`.
