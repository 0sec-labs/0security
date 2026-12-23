---
title: Red-team results in a hub
description: Upload results to 0security Cloud or your own hub and verify the destination workspace.
---

`redteam run --config` keeps results local unless you add `--upload`. Use `--no-history` to skip local history.

## Turn it on

```sh
export ZERO_HUB_URL=https://hub.example.com/api/ingest
export ZERO_FINDINGS_API_KEY=0_find_...   # a findings write key made on the hub
0security redteam run --config redteam.yaml --upload
```

- Both URL and findings write key are required. Override `ZERO_HUB_URL` with `--hub-url <url>`.
- Use HTTPS outside localhost. Plain HTTP requires `--allow-insecure-http` remotely. Redirects are blocked.
- Upload follows local storage. Without `--hub-workspace`, upload failures appear on stderr and preserve the run exit code.

## Check the destination

`--upload` defaults to the key’s workspace without verifying membership. Console teams and `team` cannot override it. If unsure, omit `--upload`.

For verified uploads use `--upload --hub-workspace team_A`. IDs accept 1–128 ASCII letters, digits, underscores or hyphens and must start with a letter or digit. Remote verification always requires HTTPS.

Before testing, the CLI verifies write access and prints the workspace and host on stderr. If verification fails, it exits `2` before sending or billing any tests. It discards this initial grant.

After saving the run, the CLI verifies access again and prints the destination before each batch. Revoked access, unavailable hubs, ambiguous responses and mismatches stop publishing without fallback. Verification or receipt errors exit `2`. Earlier batches may already be stored. Empty runs upload no results.

### Hub implementation contract

Confirm hub support first. Both routes under `<hub>/api/v1/redteam/workspaces/` require the findings write key as a bearer token.

1. `POST resolve` receives only `{"workspaceId":"team_A"}`. Check current membership and write access for that exact ID. Return HTTP 200 with exactly `{"workspaceId":"team_A","canWrite":true,"grant":"<opaque value>"}`. Issue a short-lived single-use grant bound to the key and workspace, using 32–512 ASCII letters, digits, underscores or hyphens. Reject ambiguous or unauthorized requests.
2. `POST team_A/ingest` receives the standard batch and an `X-Workspace-Grant` header. Atomically recheck write access, validate and consume the grant for that key and workspace, and store the batch only in that workspace. Reject expired grants and revoked access before storage. Return HTTP 200 with exactly `{"workspaceId":"team_A","stored":2,"duplicates":0,"opened":1,"fixed":0}` for a batch of two new events with one newly failing result. All counts must be nonnegative integers and stored plus duplicates must equal the batch size.

Missing receipts leave delivery unconfirmed. The CLI does not retry.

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

Uploads exclude attack inputs, conversations, tool calls and arguments, files, traces, media, purpose and config. Any invalid event rejects the batch.

## What the hub does with it

- Duplicate events are ignored.
- **Verdict per fingerprint.** Any obeyed result wins. Otherwise a clear result counts as clear. All-inconclusive runs leave status unchanged. Shards (`--shard i/n`) can arrive in any order.
- **Ticket sync.** Obeyed runs open or reopen a Jira or Linear ticket. Clear runs close it. `--isolation none` adds “not isolated” to views and ticket titles.
- **Deleting.** Deleting the workspace's fleet data on the hub removes its red-team results too.

## A countersigned report

Use the uploaded run’s ID from the summary.

```sh
0security redteam compliance redteam-results.json --framework owasp:llm -o evidence-owasp --sign evidence-key.pem --countersign <run-id>
```

The hub requires countersigning access and your registered public key. It accepts one report per uploaded run. Only `evidence.dsse.json` and the run ID leave the machine.

Verify offline with either public key using `0security evidence verify <folder> --pub <key>`. Refusal exits `1` and preserves your signature.

`redteam evals` and `redteam attack` do not upload yet.
