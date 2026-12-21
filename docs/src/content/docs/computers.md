---
title: Computers
description: Run 0 on a server or VM, connect to it from the browser or CLI, and keep work running on the machine that owns it.
---

A registered computer runs work where its Threads and files live.

## Deploy a worker

```bash
0security computers add --ssh user@host        # any Linux SSH host with key auth
0security computers add --lima zero-worker     # a Lima VM
0security computers list
0security computers repair <id>                # reconnect the tunnel
0security computers stop <id>                  # files and registration stay
0security computers remove <id>                # remote files stay
```

The worker needs Linux and `sudo`. The first deployment installs Node 24 and a C compiler. When deploying from a source checkout, run `pnpm run build:bundle` or point `ZERO_WORKER_ASSETS` at a folder containing `dist/0.js`.

- `--target-git <url>` clones an HTTPS repository in place of the bundled demo target.
- `--ssh-config <path>` uses an OpenSSH configuration file, such as a Lima instance’s `ssh.config`.
- `--engine-port <port>` sets the engine port on the worker.

See all [worker flags](/commands/#computers).

:::caution[SSH trust and credentials]
0 refuses unknown SSH hosts unless you pass `--trust-new-host`. Use `--forward-provider-key` only on hosts you own. It sends your `OPENAI_API_KEY` to the worker.
:::

## Run a computer by hand

1. Install 0 on the server and [connect a model](/models/).
2. Set `ZERO_REMOTE_ENGINE_TOKEN` on both machines to the same secret. Use 32 to 4096 non-whitespace characters and keep it separate from the browser control token.
3. Start the listener on the server, then open the SSH tunnel from the client.

```bash
0security --host 127.0.0.1 --port 48123 --no-open \
  --engine-token-env ZERO_REMOTE_ENGINE_TOKEN \
  --engine-workspace /srv/repos/app
ssh -N -L 48124:127.0.0.1:48123 user@server
```

Keep the listener on loopback. 0 allows plain HTTP only on loopback.

| Server option | Meaning |
| --- | --- |
| `--engine-workspace <path>` | Authorize a workspace. |
| `--engine-allow-apply` | Admit requests to apply an approved fix candidate. |
| `--engine-time-cap <ms>` | Per automation run. Default `600000`. |
| `--engine-cost-cap <usd>` | Per automation run. Default `5`. |

Clients can only lower limits; they cannot replace the server's workspace, provider or model.

## Register the computer

Create `~/.0/engines.json`, or pass `--engines-config <path>`:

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

Store the environment variable name in this file. Limits are 32 computers and 64 KiB. Use `expectedEngineId` to pin the engine identity across restarts.

Pick the computer in the selector. Workspace paths such as `/srv/repos/app` resolve on the server. If the computer is unreachable, execution stops.

### Use your local Codex model on a remote thread

Pick the remote host and the local model source (only `chatgpt-codex`; you must be signed in to ChatGPT here). Provider tokens stay here, but prompts, tool results and responses pass through a Thread-scoped relay and can contain remote workspace data.

## Use it from the CLI

```bash
0security threads list --engine staging --engines-config /abs/engines.json --format json
0security api <path> --method POST --data @body.json --engine-url http://127.0.0.1:48124 --engine-token-env ZERO_REMOTE_ENGINE_TOKEN
```

Remote calls reject `--workspace`, `--db-path` and `--model`. `--data` takes JSON or `@file`, up to 1 MB. Commands that start work (`threads start`, `findings fix`, `findings verify`, `findings burndown`) take `--computer <id>` to use a registered computer, and `--computers-config <path>` names an operator registry file.

### Continue the same work

```bash
0security threads send <session-id> "Summarize the retained evidence" --engine staging
```

`send` attaches to a live Thread, not an archived one. A pending decision returns exit status 2 and stays pending in the browser.

## Hosted sandboxes (opt-in)

E2B, Vercel Sandbox, and boxd can each run a command on a copy of selected workspace files. Hosted sandboxes are off by default.

:::caution[Third-party file upload]
The sandbox vendor receives the files listed in the upload manifest. Review the manifest before running a command.
:::

```bash
0security computers sandbox setup --provider e2b          # stored in ~/.0/hosted-sandbox.json
export E2B_API_KEY=...
0security computers sandbox manifest                      # lists what would be uploaded; sends nothing
0security computers sandbox run --allow-hosted-sandbox e2b -- npm test
```

Every run needs an operator `setup` (private 0600 file) and `--allow-hosted-sandbox <provider>`. A repository cannot enable it.

- Uploaded: the manifest files, the command and the vendor API key (to the vendor's control plane only). Output returns capped at 1 MiB per stream. The model, credentials and environment variables stay here.
- Skipped: `.gitignore`d files, Git data, dependency folders, `.0`, symlinks, likely secret files (`.env*`, keys, certificates, `.npmrc`) and files over 2 MiB. Over 2,000 files or 32 MiB refuses the run before anything is sent.
- Network: 0 requests deny-all outbound, so dependency downloads fail. Inbound traffic through the vendor is not restricted.
- Lifetime: destroyed on finish, failure or interrupt; cap 15 minutes by default, max 60.
- Vercel needs `@vercel/sandbox` plus `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`.
- boxd needs `@boxd-sh/sdk` plus `BOXD_API_KEY`; `BOXD_ORG` and `BOXD_REGION` (a boxd region such as `fra`) are optional. Each run gets a new isolated machine with the egress allowlist set to `none` and a delete timer at the lifetime cap, all set in the create call; a machine without both is deleted before anything is uploaded. `--image` names a boxd snapshot to start from; the machine then starts with that snapshot's disk.
- Only the command you give runs there; agent tools do not. The E2B and Vercel adapters have not been tested against a live vendor. The boxd adapter has a gated live test against boxd in the engine package.

## Work lifecycle

- Closing a tab or the tunnel cancels nothing; reconnect and read the snapshot. Cancel on the owning computer.
- An approval for one computer, Thread or request cannot authorize another.
- Stopping the computer ends in-process work; saved records and files survive.

Next: [Sentinels](/sentinels/#automations), [Server mode](/server-mode/).

### Use local model credentials for an attached scan

Pass `--local-model` to run a bounded Pi review on the attached engine while the CLI makes provider requests with its local credentials. Keep the CLI running for the duration of the scan. OpenAI Responses is the default. Use `--provider azure` with a configured Azure Responses connection.

```sh
0security scan /path/on/engine --computer my-engine --local-model --provider openai --model gpt-6-luna --diff HEAD~1 --batches off
```

If the attached engine cannot admit the bounded review, the CLI stops. Remote-only batches can use a separate triage model on the same Responses connection.

`findings verify` and `findings fix` also accept `--local-model` for their bounded attached workflows. Verification uses `--folder` for the engine checkout and returns an advisory verdict. Remediation uses `--engine-workspace` for the pinned engine checkout and applies a validated proposal in a separate local Git worktree.
