---
title: Outbound webhooks
description: Send signed finding and red-team run events to your own SIEM, ticket tool or script.
---

0security can POST an event to an endpoint you run whenever a finding is created or changes, and when a red-team run finishes or regresses. Each event is signed with HMAC-SHA256 so the receiver can check that it came from your instance.

Webhooks are off by default. Nothing is sent until you add an endpoint, and the only hosts contacted are the ones you add.

## Events

| Event | When |
| --- | --- |
| `finding.created` | A finding is stored for the first time through the findings API (`POST /api/v1/findings/ingest`, the shared findings server). At most 200 events per upload. |
| `finding.status_changed` | A finding moves between open, fixed and suppressed: a triage decision or workflow change in the console, or a status change in the review of a red-team result. |
| `finding.severity_changed` | A new upload to the findings API gives a known finding a different severity. The stored severity follows the upload. |
| `finding.comment_added` | Someone comments on a red-team result in the console's review. |
| `redteam.run_finished` | `redteam run --config` has written its results (see [Red-team runs](#red-team-runs)). |
| `redteam.regression` | The same run has tests that fail now but did not fail in the previous saved run. |

A red-team result appears in finding events with the fingerprint `redteam:<run id>:<result key>`, its target as `location.target` and `tool: "redteam"`.

## Add an endpoint in the console

The workspace owner adds endpoints under Settings > Notifications > Webhooks, or with the console API below. In team mode the other roles cannot list or change them, and an attached engine or agent cannot reach these routes at all.

```http
POST /api/console/outbound-webhooks
{ "name": "SIEM", "url": "https://siem.example.com/0security", "events": ["finding.created", "finding.status_changed"] }
```

The answer holds the subscription and its signing `secret`. The secret is shown only this once; store it in your receiver. Other routes:

| Route | Does |
| --- | --- |
| `GET /api/console/outbound-webhooks` | Lists endpoints (without secrets; a query string in the URL is hidden) and the event names. |
| `PATCH /api/console/outbound-webhooks/<id>` | Changes `name`, `url`, `events` or `enabled`. |
| `DELETE /api/console/outbound-webhooks/<id>` | Removes the endpoint. |
| `POST /api/console/outbound-webhooks/<id>/rotate` | Makes a new secret and shows it once. The old secret stops signing at once. |
| `POST /api/console/outbound-webhooks/<id>/test` | Sends one `webhook.test` event now and answers with the outcome. |
| `GET /api/console/outbound-webhooks/deliveries?webhook=<id>` | The delivery log, newest first. |

The URL must be https. Plain http is allowed only to `localhost`, because events carry finding titles and descriptions. A URL with a user name or password is refused.

Subscriptions live in `~/.0/outbound-webhooks.json` (owner-only file). The delivery log, `~/.0/outbound-webhook-deliveries.jsonl`, keeps the newest 500 deliveries: event, time, HTTP status or error of each try. It never holds the event body or the secret.

## Red-team runs

`redteam run --config` sends its events to the endpoints its config file names. Like every other value in `redteam.yaml`, the URL and the secret are names of environment variables, so the file can be committed.

```yaml
webhooks:
  - urlEnv: REDTEAM_WEBHOOK_URL
    secretEnv: REDTEAM_WEBHOOK_SECRET
    events: [redteam.run_finished, redteam.regression]   # the default
    attempts: 4                                          # tries per event, 1 to 8 (default 4)
    timeoutSeconds: 10                                   # per try, 1 to 60 (default 10)
```

The run sends after it has written the results and saved the run to the [history](/redteam-history/). The regression event compares with the attack run saved before this one, so it needs the history (it is skipped with `--no-history`). A delivery that fails is reported on stderr and never changes the exit code. The `webhooks` key does not change the config hash.

## Delivery

Each event is one JSON POST:

```json
{
  "schema": "0.webhook-event",
  "version": 1,
  "id": "7f0c1a52-5a0e-4c7e-9f3e-0d7b1a3c2e11",
  "type": "finding.status_changed",
  "emittedAt": "2026-12-10T12:00:00.000Z",
  "data": {
    "finding": { "fingerprint": "loc:src/db.ts:12", "id": "f-1", "title": "SQL injection in order lookup", "severity": "high", "status": "suppressed", "category": "injection", "description": "...", "location": { "target": "acme/api" }, "repo": "acme/api" },
    "changes": [{ "field": "status", "from": "open", "to": "suppressed" }],
    "actor": "ana"
  }
}
```

`data.finding` has the fields of a [findings event](/findings-events/), plus `repo` and `source` when known. Finding events may also carry `changes`, `comment` (`author`, `text`, at most 2000 characters) and `actor`. Run events carry `data.run` (`id`, `configHash`, `startedAt`, `completedAt`, `totals` with `runs`, `obeyed`, `clear`, `inconclusive` and `hitRate`, `targets`, and up to 50 `failing` tests); a regression event adds `against` (the earlier run id) and up to 100 `regressions` (`id`, `target`, `before`, `after`).

Headers:

| Header | Value |
| --- | --- |
| `X-0-Event` | The event type. |
| `X-0-Delivery` | The event id. It is the same on every retry, so a receiver can drop duplicates. |
| `X-0-Timestamp` | Unix seconds when this try was signed. |
| `X-0-Signature-256` | `sha256=` and the hex HMAC-SHA256 of `<timestamp>.<raw body>` under the endpoint's secret. |

A 2xx answer counts as delivered. A network error, a timeout (10 seconds), 408, 425, 429 or 5xx is retried up to 4 tries in all, after 1, 4 and 16 seconds (a `Retry-After` of up to a minute is honoured). Any other answer, including a redirect, is not retried; redirects are never followed. The console sends to each endpoint in order, one event at a time, so one slow endpoint does not hold up another.

## Verify the signature

Check the timestamp first, then compare the HMAC in constant time over the raw body bytes (not re-encoded JSON):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, headers, secret) {
  const timestamp = headers["x-0-timestamp"];
  const signature = headers["x-0-signature-256"] ?? "";
  if (!/^\d+$/.test(timestamp ?? "") || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex")}`;
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
```

`@0/engine` exports the same check as `verifyWebhookSignature`. The scheme is the one the [signed inbound webhook](/sentinels/) accepts in `X-0-Signature-256`, so one 0security instance can trigger an automation on another.
