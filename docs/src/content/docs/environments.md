---
title: Environments
description: Run jobs on a remote machine and manage them from the console or CLI.
---

Run work on a remote server or VM from your console or CLI.

## Deploy a worker

Use a Linux host with `sudo`. The first deployment installs Node 24 and a C compiler.

For source builds, run `pnpm run build:bundle` or set `ZERO_WORKER_ASSETS` to the folder containing `dist/0.js`.

Connect over SSH with key authentication, or create a Lima VM.

```bash
0security computers add --ssh user@host        # any Linux SSH host with key auth
0security computers add --lima zero-worker     # a Lima VM
```

List your environments to find the worker ID.

```bash
0security computers list
```

Use the worker ID to reconnect its tunnel, stop the worker, or remove its registration.

```bash
0security computers repair <id>                # reconnect the tunnel
0security computers stop <id>                  # files and registration stay
0security computers remove <id>                # remote files stay
```

- `--target-git <url>` clones an HTTPS repository in place of the bundled demo target.
- `--ssh-config <path>` uses an OpenSSH configuration file, such as a Lima instance’s `ssh.config`.
- `--engine-port <port>` sets the engine port on the worker.

See all [worker flags](/commands/#computers).

:::caution[SSH trust and credentials]
Unknown hosts need `--trust-new-host`. Use `--forward-provider-key` only with trusted hosts. It sends `OPENAI_API_KEY`.
:::

## Run an environment by hand

Use a local listener and an SSH tunnel to connect without deploying a worker through the CLI.

1. Install 0 on the server and [connect a model](/models/).
2. Set the same `ZERO_REMOTE_ENGINE_TOKEN` on both machines (32–4096 non-whitespace characters). Never reuse the browser token.

Start the listener on the server. Keep it on loopback. 0 only accepts plain HTTP on loopback.

```bash
0security --host 127.0.0.1 --port 48123 --no-open \
  --engine-token-env ZERO_REMOTE_ENGINE_TOKEN \
  --engine-workspace /srv/repos/app
```

Open the SSH tunnel from your client.

```bash
ssh -N -L 48124:127.0.0.1:48123 user@server
```

| Server option | Meaning |
| --- | --- |
| `--engine-workspace <path>` | Authorize a workspace. |
| `--engine-allow-apply` | Admit requests to apply an approved fix candidate. |
| `--engine-time-cap <ms>` | Per automation run. Default `600000`. |
| `--engine-cost-cap <usd>` | Per automation run. Default `5`. |

Environments can only lower limits; they cannot replace the server's workspace, provider or model.

## Register the environment

Save your environment’s connection in `~/.0/engines.json` or pass `--engines-config <path>` to use a different file.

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

Store the variable name only. Pin identity with `expectedEngineId`. Select an environment to resolve paths remotely. Unreachable hosts stop execution.

<a id="use-your-local-codex-model-on-a-remote-thread"></a>

### Use your local Codex model in a remote conversation

Sign in locally and select `chatgpt-codex`. Tokens stay local. Relayed prompts and responses can include remote data.

## Use it from the CLI

List the conversations on a registered engine.

```bash
0security threads list --engine staging --engines-config /abs/engines.json --format json
```

To call the remote API directly, pass the engine URL and token variable.

```bash
0security api <path> --method POST --data @body.json --engine-url http://127.0.0.1:48124 --engine-token-env ZERO_REMOTE_ENGINE_TOKEN
```

Pass `--computer <id>` to `threads start` or findings jobs. Override the registry with `--computers-config <path>`.

Remote calls reject `--workspace`, `--db-path` and `--model`. Pass JSON or `@file` to `--data` (1 MB maximum).

### Continue the same work

Send a message to a live conversation.

```bash
0security threads send <session-id> "Summarize the retained evidence" --engine staging
```

Archived threads reject messages. Exit 2 leaves pending approvals in the browser.

## Hosted sandboxes (opt-in)

Hosted sandboxes are off by default.

:::caution[Third-party file upload]
Review the manifest. Vendors receive listed files and commands.
:::

```bash
0security computers sandbox setup --provider e2b          # stored in ~/.0/hosted-sandbox.json
export E2B_API_KEY=...
0security computers sandbox manifest                      # lists what would be uploaded; sends nothing
0security computers sandbox run --allow-hosted-sandbox e2b -- npm test
```

Run operator `setup` first. Pass `--allow-hosted-sandbox <provider>` each time.

- Uploads allow 2,000 files, 2 MiB each and 32 MiB total. Model credentials stay local.
- Outbound traffic is blocked by request. Vendor inbound traffic remains open. Lifetime defaults to 15 minutes (maximum 60).
- Vercel needs `@vercel/sandbox`, `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`.
- boxd needs `@boxd-sh/sdk` and `BOXD_API_KEY`. Use `--image` for snapshots. Missing egress or deletion controls block uploads.

E2B and Vercel lack live verification.

## Work lifecycle

Closing the connection leaves work running. Cancel on the owning environment. Approvals apply per request. Stopping the environment preserves saved records.

Next: [Automations](/sentinels/#automations), [Server mode](/server-mode/).

### Use local model credentials for an attached scan

Use `--local-model` for bounded Pi review with local credentials. Keep the CLI running. Choose OpenAI Responses (default) or configured Azure Responses (`--provider azure`).

```sh
0security scan /path/on/engine --computer my-engine --local-model --provider openai --model gpt-6-luna --diff HEAD~1 --batches off
```

Failed admission stops the scan. For `findings verify`, `--folder` selects the engine checkout. For `findings fix`, use `--engine-workspace`. Changes go into a separate local worktree.
