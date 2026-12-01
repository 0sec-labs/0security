---
title: Computers
description: Run 0 on a server or VM, connect to it from the browser or CLI, and keep work running on the machine that owns it.
---

A computer is a machine that runs 0 and owns its Threads, workspace paths and execution. Choose a computer to decide where work runs. It does not pick a model or copy a repository.

## Deploy a worker

`0security computers add` installs 0 on a Linux host, starts a computer, opens a tunnel and registers it.

```bash
0security computers list                       # registered computers
0security computers hosts                      # SSH hosts from ~/.ssh/config
0security computers add --ssh user@host        # any SSH host with key auth
0security computers add --lima zero-worker     # a Lima VM (default name zero-worker)
```

| Option | Meaning |
| --- | --- |
| `--ssh <user@host>` | SSH target. Uses BatchMode and key auth. |
| `--ssh-config <path>` | OpenSSH config file for the target. |
| `--lima <name>` | Lima instance. Default `zero-worker`. |
| `--target-git <url>` | HTTPS URL of a Git repository the worker clones into its workspace. Other schemes are refused. |
| `--engine-port <port>` | Port on the worker. Default is stable per host. |
| `--trust-new-host` | Trust and remember the SSH host key on first connect. Without it, 0 refuses an unknown host and tells you to check it with `ssh <host>`. |
| `--forward-provider-key` | Forward this machine's `OPENAI_API_KEY` to the worker. Use only on hosts you own. |
| `--engines-config <path>` | Registry file to update. |

Manage a deployed worker by its computer ID:

```bash
0security computers repair <id>   # reconnect the tunnel and restart the engine if needed
0security computers stop <id>     # stop the engine and tunnel; keeps remote files and registration
0security computers remove <id>   # forget the computer on this machine; remote files stay
```

The target must be Linux with `sudo`. The first deploy uses it to install Node 24 and a C compiler.

0 copies its own bundle to the worker, so it must find `dist/0.js` and `vendor/`. In a source checkout, run `pnpm run build:bundle` once. An installed binary has no such files, so set `ZERO_WORKER_ASSETS` to a folder that has them, or use the container image.

The browser app also deploys workers from its computer selector.

## Run a computer by hand

Install 0 on the server and give it its own model connection (see [Models](/models/)). Prepare its repositories and any VM or Docker prerequisites there.

Set a secret of 32 to 4096 non-whitespace characters in an environment variable on the server and on the machine that connects. This page uses `ZERO_REMOTE_ENGINE_TOKEN`, but any name works. It is separate from the browser control token. Then start a computer admitted to one repository:

```bash
0security --host 127.0.0.1 --port 48123 --no-open \
  --engine-token-env ZERO_REMOTE_ENGINE_TOKEN \
  --engine-workspace /srv/repos/app
```

| Server option | Meaning |
| --- | --- |
| `--engine-workspace <path>` | Authorize a source workspace on the computer. |
| `--engine-allow-apply` | Admit requests to apply an exact, approved fix candidate. |
| `--engine-time-cap <ms>` | Limit per automation run. Default `600000`. |
| `--engine-cost-cap <usd>` | Limit per automation run. Default `5`. |

These options need `--engine-token-env` or `--team-config`. Clients can ask for lower limits. They cannot raise them or replace the server's workspace, provider or model.

Keep the listener on loopback and reach it through an SSH tunnel:

```bash
ssh -N -L 48124:127.0.0.1:48123 user@server
```

HTTPS endpoints work too. Plain HTTP works only on loopback. The endpoint must speak the computer handshake and authenticated control API. A model provider URL does not qualify.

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

The file holds the name of the environment variable, never the token. It allows up to 32 computers and 64 KiB. Add `expectedEngineId` to pin the computer's identity across restarts. Without it, the first identity accepted stays pinned while the connection service runs, and 0 rejects a different one.

Start the browser app with the registry, then pick the computer in the selector:

```bash
0 --engines-config /absolute/path/engines.json
```

Threads, workspaces and approvals belong to the computer you chose. `/srv/repos/app` resolves on the server, not on your laptop. If a computer is unreachable or incompatible, 0 does not fall back to local execution.

### Use your local Codex model on a remote thread

A browser Thread can run its tools on a remote computer while its model requests use your local ChatGPT Codex sign-in. Pick the remote host for execution and the local model source for that Thread. Provider tokens stay on your machine. Prompts, tool results and responses pass through a Thread-scoped relay, and they can contain remote workspace data.

If this machine is not signed in to ChatGPT, creating the Thread fails and says so. A computer added with `--forward-provider-key` can run Threads on its own `OPENAI_API_KEY` through the commands in [Continue the same work](#continue-the-same-work).

Only `chatgpt-codex` works, with the remote computer's host-local execution profile. Reconnect the relay after a computer or owner restart. CLI calls use the server's own provider.

## Use it from the CLI

Select a registered computer with `--engine`. The CLI never uses your laptop's provider, filesystem or database for a remote target, and it rejects `--workspace`, `--db-path` and `--model` on remote calls.

```bash
0security threads list --engine staging --engines-config /abs/engines.json --format json
```

To call a computer's API directly, use `0security api`:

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

Sending attaches to a live Thread. It does not restore an archived one. The Thread keeps its model and permissions, and 0 rejects local overrides. A pending decision returns exit status 2 and stays pending in the browser.

## Hosted sandboxes (opt-in)

A hosted sandbox is a machine run by a third party (E2B or Vercel Sandbox) that executes one command against a copy of your workspace. It is off unless an operator turns it on, and it sends your code to that vendor. Use it only when you accept that.

```bash
0security computers sandbox setup --provider e2b          # operator choice, stored in ~/.0/hosted-sandbox.json
export E2B_API_KEY=...                                      # the key stays in your environment
0security computers sandbox manifest                        # lists what would be uploaded; sends nothing
0security computers sandbox run --allow-hosted-sandbox e2b -- npm test
```

### What leaves this machine

- The workspace files in the manifest, the command, and the vendor API key. The key goes to the vendor's control plane only and is never written into the sandbox.
- 0 prints the manifest before the first upload. The upload skips `.gitignore`d files, Git data, dependency folders, `.0`, likely secret files (`.env*`, keys, certificates, `.npmrc` and similar), symbolic links and files over 2 MiB. More than 2,000 files or 32 MiB refuses the whole run; nothing is truncated silently. The scan itself is bounded too (50,000 entries, 5,000 folders, 40 levels deep, 2 GiB of files examined, 64 KiB, 2,000 rules and 500 characters per rule for `.gitignore` files; one that is over a limit, unreadable or not valid text refuses the run instead of being partly applied); a larger tree is refused before anything is sent. Only the first 200 skipped entries are listed. Command output is capped at 1 MiB per stream while it is read.
- Command output comes back to this machine and also passes through the vendor.
- The model and its credentials stay on this machine. 0 passes no environment variables into the sandbox.

### Who can turn it on

Both are required for every run. An operator configures a provider with `computers sandbox setup` (a private file in your home folder, mode 0600), and the run passes `--allow-hosted-sandbox <provider>` naming that same provider. A repository, workspace file or settings file inside a repository cannot enable or choose a provider. Without either, nothing is sent.

### Lifetime

The sandbox is destroyed when the command finishes, when it fails, and on Ctrl-C, SIGTERM or SIGHUP. The vendor is also given a lifetime cap (15 minutes by default, 60 at most, `--lifetime-minutes` on setup) and 0 enforces the same cap locally. If a destroy call cannot be confirmed, 0 says so and the cap is the backstop.

### What each vendor lets you restrict

0 requests the most restrictive network setting each vendor offers.

| | E2B | Vercel Sandbox |
| --- | --- | --- |
| Requested | `allow_internet_access: false`, documented as equal to denying `0.0.0.0/0` | `networkPolicy: "deny-all"`, documented as denying all outbound access including DNS |
| Not restricted | Traffic into the sandbox through E2B's proxy, which is how files and commands arrive. | Traffic into the sandbox through the vendor's service. Snapshots are turned off (`persistent: false`) |
| Gateway-only egress | Not offered. A domain allowlist exists (ports 80 and 443 only, plus an open DNS server), which is weaker | Not offered as a gateway-only mode. Domain allowlists match TLS SNI and Vercel documents domain fronting and open DNS with IP allows |
| Credential injection | Beta header rules exist; 0 does not use them | Credentials brokering exists; 0 does not use it |

Because the sandbox has no network, a command that needs to download dependencies fails. Both vendors can see everything you upload. Neither adapter has been run against a live vendor service by the 0 project's tests; they run against a fake server and a fake SDK. The Vercel provider needs the official `@vercel/sandbox` package installed where 0 runs, and the `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` environment variables.

Hosted sandboxes run a command you give. The 0 agent loop does not route its own tools there yet.

## Work lifecycle

- The computer owns Thread state and results. Closing a browser tab or the tunnel disconnects the client but does not complete or cancel anything. Reconnect and read the snapshot.
- Cancel on the owning computer. Ctrl-C in the foreground CLI sends the request. Losing a proxy does not.
- An approval for one computer, Thread or request cannot authorize another.
- Keep the computer process running. There is no crash recovery or detached executor. Stopping the computer ends its in-process work. Saved records and files survive.
- A remote computer uses its own local or VM executors. A local computer cannot use an arbitrary remote executor.

## Next

[Sentinels](/sentinels/#automations), [Threads](/threads/), [Server mode and Docker](/server-mode/).
