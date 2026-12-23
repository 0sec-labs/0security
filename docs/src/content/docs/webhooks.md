---
title: Outbound webhooks
description: Send signed finding and red-team run events to your own SIEM, ticket tool or script.
---

Subscribe to signed JSON notifications. Webhooks default to off.

## Events

| Event | When |
| --- | --- |
| `finding.created` | First API ingestion (up to 200 events per upload) |
| `finding.status_changed` | Transition between open, fixed and suppressed |
| `finding.severity_changed` | Upload changes severity |
| `finding.comment_added` | Red-team review comment |
| `redteam.run_finished` | [Run results](#red-team-runs) saved |
| `redteam.regression` | New failures since the previous saved run |

## Add an endpoint in the console

As workspace owner, open **Settings → Notifications → Webhooks** or call the console API. Use HTTPS without credentials. HTTP requires `localhost`.

```http
POST /api/console/outbound-webhooks
{ "name": "SIEM", "url": "https://siem.example.com/0security", "events": ["finding.created", "finding.status_changed"] }
```

Save the response `secret` immediately. It appears once.

| Route | Action |
| --- | --- |
| `GET /api/console/outbound-webhooks` | List subscriptions without secrets |
| `PATCH /api/console/outbound-webhooks/<id>` | Update `name`, `url`, `events` or `enabled` |
| `DELETE /api/console/outbound-webhooks/<id>` | Unsubscribe |
| `POST /api/console/outbound-webhooks/<id>/rotate` | Replace the secret immediately |
| `POST /api/console/outbound-webhooks/<id>/test` | Send `webhook.test` |
| `GET /api/console/outbound-webhooks/deliveries?webhook=<id>` | Inspect recent attempts |

## Red-team runs

For `redteam run --config`, reference environment variables in `redteam.yaml`.

```yaml
webhooks:
  - urlEnv: REDTEAM_WEBHOOK_URL
    secretEnv: REDTEAM_WEBHOOK_SECRET
    events: [redteam.run_finished, redteam.regression]   # the default
    attempts: 4                                          # tries per event, 1 to 8 (default 4)
    timeoutSeconds: 10                                   # per try, 1 to 60 (default 10)
```

Regressions require [history](/redteam-history/). Delivery errors appear on stderr without affecting exit codes.

## Delivery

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

Read [finding details](/findings-events/) in `data.finding` or run totals in `data.run`. Payloads include up to 50 failures and 100 regressions.

| Header | Value |
| --- | --- |
| `X-0-Event` | The event type. |
| `X-0-Delivery` | Stable ID for deduplicating retries |
| `X-0-Timestamp` | Unix seconds when this try was signed. |
| `X-0-Signature-256` | `sha256=` and the hex HMAC-SHA256 of `<timestamp>.<raw body>` under the endpoint's secret. |

Return 2xx. Network errors, timeouts, 408, 425, 429 and 5xx trigger retries after 1, 4 and 16 seconds (`Retry-After` up to one minute). Redirects stop delivery.

## Verify the signature

Verify the timestamp and HMAC against the raw body before parsing JSON.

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

Use `verifyWebhookSignature` from `@0/engine`. [Inbound webhooks](/sentinels/) accept the same signature in `X-0-Signature-256`.
