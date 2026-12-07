---
title: Computers
description: Run 0 on a server or VM, connect to it from the browser or CLI, and keep work running on the machine that owns it.
---

A computer is a machine that runs 0 and owns its Threads, workspace paths and execution. Choosing one decides where work runs, not which model is used.

## Deploy a worker

```bash
0security computers list                       # registered computers
0security computers hosts                      # SSH hosts from ~/.ssh/config
0security computers add --ssh user@host        # any SSH host with key auth
0security computers add --lima zero-worker     # a Lima VM (default name zero-worker)
0security computers repair <id>                # reconnect the tunnel, restart the engine if needed
0security computers stop <id>                  # stop engine and tunnel; keeps remote files and registration
0security computers remove <id>                # forget it on this machine; remote files stay
```

`add` installs 0 on a Linux host, starts a computer, opens a tunnel and registers it. The browser app can also deploy from its computer selector.

| Option | Meaning |
| --- | --- |
| `--ssh <user@host>` | SSH target. Uses BatchMode and key auth. |
| `--ssh-config <path>` | OpenSSH config file for the target. |
| `--lima <name>` | Lima instance. Default `zero-worker`. |
| `--target-git <url>` | HTTPS Git URL the worker clones into its workspace. Other schemes are refused. |
| `--engine-port <port>` | Port on the worker. Default is stable per host. |
| `--trust-new-host` | Remember the SSH host key on first connect. Without it, 0 refuses an unknown host; check it with `ssh <host>`. |
| `--forward-provider-key` | Forward this machine's `OPENAI_API_KEY` to the worker. Only for hosts you own. |
| `--engines-config <path>` | Registry file to update. |

The target needs Linux and `sudo` (the first deploy installs Node 24 and a C compiler). 0 copies its own bundle, so it must find `dist/0.js`: in a source checkout run `pnpm run build:bundle`; with an installed binary set `ZERO_WORKER_ASSETS` to a folder that has it, or use the container image.

## Run a computer by hand

Install 0 on the server with its own model connection (see [Models](/models/)). Set a secret of 32 to 4096 non-whitespace characters in an environment variable on the server and on the connecting machine (this page uses `ZERO_REMOTE_ENGINE_TOKEN`). It is separate from the browser control token.

```bash
0security --host 127.0.0.1 --port 48123 --no-open \
  --engine-token-env ZERO_REMOTE_ENGINE_TOKEN \
  --engine-workspace /srv/repos/app
```

| Server option | Meaning |
| --- | --- |
| `--engine-workspace <path>` | Authorize a source workspace. |
| `--engine-allow-apply` | Admit requests to apply an exact, approved fix candidate. |
| `--engine-time-cap <ms>` | Limit per automation run. Default `600000`. |
| `--engine-cost-cap <usd>` | Limit per automation run. Default `5`. |

These need `--engine-token-env` or `--team-config`. Clients can ask for lower limits but cannot raise them or replace the server's workspace, provider or model.

Keep the listener on loopback and tunnel to it:

```bash
ssh -N -L 48124:127.0.0.1:48123 user@server
```

HTTPS endpoints work too; plain HTTP only on loopback. The endpoint must speak the computer handshake and authenticated control API, so a model provider URL does not qualify.

## Register the computer

Create `engines.json` in `~/.0/`, or pass another file with `--engines-config`:

```json
{
  "schemaVersion": 1,
  "engines": [
    {
      "id": "staging",
      "name": "Staging engine",
      "url": "http://127.0.0.1:48124",
      "bearerTokenEnv": "ZERO_REMOTE_ENGINE_TOKEN"
    }
  ]
}
```

The file holds the environment variable name, never the token. Limits: 32 computers, 64 KiB. Add `expectedEngineId` to pin identity across restarts; without it the first accepted identity stays pinned while the connection service runs, and a different one is rejected.

```bash
0 --engines-config /absolute/path/engines.json   # then pick the computer in the selector
```

Threads, workspaces and approvals belong to the chosen computer, so `/srv/repos/app` resolves on the server. An unreachable or incompatible computer never falls back to local execution.

### Use your local Codex model on a remote thread

A browser Thread can run tools on a remote computer while model requests use your local ChatGPT Codex sign-in. Pick the remote host and the local model source for that Thread.

- Provider tokens stay on your machine. Prompts, tool results and responses pass through a Thread-scoped relay and can contain remote workspace data.
- Creating the Thread fails if this machine is not signed in to ChatGPT.
- Only `chatgpt-codex` works, with the remote computer's host-local execution profile. Reconnect the relay after a computer or owner restart.
- CLI calls use the server's own provider. With `--forward-provider-key`, Threads can run on its `OPENAI_API_KEY` through [Continue the same work](#continue-the-same-work).

## Use it from the CLI

```bash
0security threads list --engine staging --engines-config /abs/engines.json --format json
```

`--engine` selects a registered computer. The CLI never uses your laptop's provider, filesystem or database for a remote target, and rejects `--workspace`, `--db-path` and `--model` on remote calls.

```bash
0security api                                   # engine handshake
0security api <path> --method POST --data @body.json --engine-url http://127.0.0.1:48124 --engine-token-env ZERO_REMOTE_ENGINE_TOKEN
```

`--data` takes JSON or `@file`, up to 1 MB.

### Continue the same work

```bash
0security threads list --engine staging --format json
0security threads send <session-id> "Summarize the retained evidence" --engine staging
```

`send` attaches to a live Thread; it does not restore an archived one. The Thread keeps its model and permissions, and local overrides are rejected. A pending decision returns exit status 2 and stays pending in the browser.

## Hosted sandboxes (opt-in)

A hosted sandbox (E2B or Vercel Sandbox) runs one command against a copy of your workspace on a third party's machine. It is off by default and sends your code to the vendor.

```bash
0security computers sandbox setup --provider e2b          # stored in ~/.0/hosted-sandbox.json
export E2B_API_KEY=...                                    # the key stays in your environment
0security computers sandbox manifest                      # lists what would be uploaded; sends nothing
0security computers sandbox run --allow-hosted-sandbox e2b -- npm test
```

`setup` also takes `--api-key-env <name>` (default `E2B_API_KEY` or `VERCEL_TOKEN`), `--lifetime-minutes <n>` and `--image <name>`.

**Who can turn it on.** Both are required for every run: an operator runs `setup` (a private mode 0600 file in your home folder), and the run passes `--allow-hosted-sandbox <provider>` naming that provider. A repository, workspace file or settings file inside a repository cannot enable or choose a provider. Without either, nothing is sent.

### What leaves this machine

- The manifest's workspace files, the command and the vendor API key. The key goes to the vendor's control plane only, never into the sandbox.
- Command output returns here via the vendor, capped at 1 MiB per stream.
- The model and its credentials stay here. No environment variables enter the sandbox.

0 prints the manifest before the first upload. Skipped: `.gitignore`d files, Git data, dependency folders, `.0`, symbolic links, likely secret files (`.env*`, keys, certificates, `.npmrc` and similar) and files over 2 MiB. Over 2,000 files or 32 MiB refuses the whole run. The scan is bounded too (50,000 entries, 5,000 folders, 40 levels, 2 GiB examined; `.gitignore` files 64 KiB, 2,000 rules, 500 characters per rule). Anything over a limit, or an unreadable or non-text `.gitignore`, refuses the run before anything is sent. Only the first 200 skipped entries are listed.

### Lifetime

The sandbox is destroyed when the command finishes or fails, and on Ctrl-C, SIGTERM or SIGHUP. The vendor lifetime cap (default 15 minutes, max 60) is also enforced locally. If a destroy cannot be confirmed, 0 says so and the cap is the backstop.

### What each vendor lets you restrict

0 requests the most restrictive network setting each vendor offers.

| | E2B | Vercel Sandbox |
| --- | --- | --- |
| Requested | `allow_internet_access: false` (documented as denying `0.0.0.0/0`) | `networkPolicy: "deny-all"` (documented as denying all outbound access including DNS) |
| Not restricted | Inbound traffic through E2B's proxy | Inbound traffic through the vendor's service. Snapshots off (`persistent: false`) |
| Gateway-only egress | Not offered. Domain allowlist is weaker (ports 80 and 443, open DNS server) | Not offered. Allowlists match TLS SNI; Vercel documents domain fronting and open DNS with IP allows |
| Credential injection | Beta header rules exist; not used | Credentials brokering exists; not used |

- With no network, commands that download dependencies fail. Both vendors can see everything you upload.
- Neither adapter has run against a live vendor service in the project's tests (fake server and fake SDK).
- Vercel needs the `@vercel/sandbox` package where 0 runs, plus `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`.
- Only the command you give runs there. The agent loop does not route its tools to hosted sandboxes yet.

## Work lifecycle

- The computer owns Thread state and results. Closing a tab or the tunnel disconnects the client but cancels nothing; reconnect and read the snapshot.
- Cancel on the owning computer. Ctrl-C in the foreground CLI sends the request; losing a proxy does not.
- An approval for one computer, Thread or request cannot authorize another.
- Keep the computer process running. There is no crash recovery or detached executor: stopping it ends in-process work, while saved records and files survive.
- A remote computer uses its own local or VM executors. A local computer cannot use an arbitrary remote executor.

## Next

[Sentinels](/sentinels/#automations), [Threads](/threads/), [Server mode and Docker](/server-mode/).
