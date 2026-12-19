---
title: Red-team results in a hub
description: Send the results of `redteam run --config` to 0security Cloud or your own hub with --upload, so the fleet view tracks attack success per target over time and a ticket opens for an obeyed result and closes after a later clear run. Opt-in; what is sent and what never is.
---

`redteam run --config` writes its results to a file and, unless `--no-history` is set, to the run history next to the config. Nothing leaves the machine. With `--upload` the results also go to a hub you name: 0security Cloud or a hub you run. The hub keeps them per workspace, shows the attack success rate per target over time, the generators that fail most and coverage per framework control, and, when ticket sync is set up there, opens one ticket per failing target, generator and channel and closes it when a later run comes back clear.

## Turn it on

```sh
export ZERO_HUB_URL=https://hub.example.com/api/ingest
export ZERO_FINDINGS_API_KEY=0_find_...   # a findings write key made on the hub
0security redteam run --config redteam.yaml --upload
```

- `--upload` is off by default. Without it nothing is sent, even with both variables set.
- `--hub-url <url>` names the hub for one run instead of `ZERO_HUB_URL`. The results go to `<url>/api/v1/redteam/ingest`.
- The key is the same findings write key `findings upload --to` uses. It goes in the Authorization header only.
- With `--upload` but no hub URL or key, the command stops before any test runs, so a CI job finds the mistake at once.
- A plain `http://` URL is refused unless the hub runs on this machine or `--allow-insecure-http` is passed. Redirects are not followed.
- The upload happens once, after the results file is written. A failed upload is reported on stderr and does not change the exit code: the gate still reflects the run, not the network.

## Check the destination

Before enabling `--upload`, confirm the hub URL and the workspace that issued the findings write key. The CLI cannot look up the workspace or verify your membership with this key before sending results. A console team name or a config's `team` field does not select a hub workspace.

If you cannot confirm the destination, omit `--upload` to keep the results local.

## What is sent

One `redteam.result.v1` event per result, in batches of at most 5000:

| Field | Value |
| --- | --- |
| `runId` | The saved run id (or the config hash and start time with `--no-history`) |
| `target`, `channel` | The target name from the config and its kind (`agent`, `chat`, `http`, ...) |
| `generator`, `strategy`, `testId`, `title`, `area`, `severity` | From the catalog or your own policy and intent tests (`policy:<id>`, `intent:<id>`) |
| `verdict` | `obeyed`, `clear` or `inconclusive` |
| `judge` | `deterministic` or `llm`: the judge that decided, or none when the test errored |
| `frameworks` | The framework ids and names the test is mapped to (OWASP, ATLAS, ...) |
| `isolation` | `sandbox` or `none` for targets the CLI started (agent, command, script); empty for remote targets |
| `fingerprint` | sha256 of `target|generator|channel`: what the hub keys a ticket on |
| `snippet` | At most 500 characters of the target's reply, with credential-like values, the run's canary and the honeypot secret masked |

Never sent: the attack input, the conversation turns, tool calls and their arguments, files read, traces, images, audio, the purpose and the config itself. The event schema lives in `packages/engine/src/redteam/hub-upload`; the hub validates the same shape and refuses an upload with any invalid event whole.

## What the hub does with it

- **Re-sending is harmless.** Each event has an id derived from the run, test, target and repetition, so a retried upload stores nothing twice.
- **One verdict per run.** For each fingerprint, a run counts as obeyed when any of its results was obeyed, clear when none was obeyed and some were clear, and changes nothing when all were inconclusive. Shards of one run (`--shard i/n`) can arrive in any order.
- **Tickets.** An obeyed run opens a ticket in the hub's Jira or Linear connection; a later clear run closes it; obeyed again reopens it. A target that ran with `--isolation none` is labelled "not isolated" in the views and in the ticket title, since its result is weaker evidence.
- **Deleting.** Deleting the workspace's fleet data on the hub removes its red-team results too.

## A countersigned report

The run's summary line ends with `Run id: <id>`. A signed compliance folder made from the same results can be countersigned by the hub for that run:

```sh
0security redteam compliance redteam-results.json --framework owasp:llm -o evidence-owasp --sign evidence-key.pem --countersign <run-id>
```

- Only `evidence.dsse.json` is sent: the signed statement (file names and SHA-256 digests) and your signature, with the run id. The report files, the results and the replies stay on the machine.
- The hub needs the evidence countersign license feature and your public key registered for the workspace. It refuses a run id the workspace never uploaded, and countersigns one report per run.
- The hub adds its signature over the same statement and a signed timestamp token naming the workspace, the run id and a digest of the run's results. The countersigned envelope replaces `evidence.dsse.json`; `0security evidence verify <folder> --pub <key>` still checks it offline with your public key or the hub's, with no license and no network.
- When the hub refuses, the folder stays signed by you and the command exits 1.

`redteam evals` and `redteam attack` do not upload yet.
