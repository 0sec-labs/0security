---
title: Findings events
description: The versioned JSON event that describes a finding to a webhook receiver, a ticket tool or any other consumer.
---

One finding as versioned JSON. `@0/engine` exports `serializeFindingEvent` and `findingEventJsonSchema` (draft 2020-12). [Outbound webhooks](/webhooks/) carry the same `finding` object inside a signed event.

## Example

```json
{
  "schema": "0.findings-event",
  "version": 1,
  "id": "loc:src/db.ts:12:open",
  "type": "finding.open",
  "emittedAt": "2026-01-01T00:00:00.000Z",
  "finding": {
    "fingerprint": "loc:src/db.ts:12",
    "id": "f-1",
    "title": "SQL injection in order lookup",
    "description": "User input reaches a query.",
    "severity": "high",
    "category": "injection",
    "status": "open",
    "location": { "path": "src/db.ts", "startLine": 12, "endLine": 14, "target": "github.com/acme/shop" },
    "ruleId": "js.sql-injection",
    "tool": "semgrep",
    "cvssScore": 8.1
  }
}
```

## Fields

| Field | Meaning |
| --- | --- |
| `id` | Fingerprint and status joined by a colon; stable, so a receiver can drop a redelivery. |
| `type` | `finding.open`, `finding.fixed` or `finding.suppressed`; matches `finding.status`. |
| `finding.fingerprint` | Stable key for the same flaw in the same place; falls back to `finding.id`. |
| `finding.id` | This occurrence in its run; not stable across runs. |
| `finding.severity` | `critical`, `high`, `medium`, `low` or `info`. |
| `finding.status` | `fixed`; `suppressed` for a false positive, dismissed finding or unexpired accepted risk; otherwise `open`. |
| `finding.location` | `path`, `startLine`, `endLine`, `target` (what was scanned), all optional. |
| `finding.ruleId`, `tool`, `cvssScore`, `cvssVector` | Optional. |

`schema` is always `0.findings-event`, `version` is `1`. Title, description and `category` are free text and can change.

## Compatibility

- `version` changes only for a breaking change, including a new `severity`, `status` or `type` value.
- Ignore unknown fields. Reject an unknown `schema` or higher `version`.
- Fingerprints are opaque; do not parse them.
- Events carry no evidence, requests, responses or credentials.
