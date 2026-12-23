---
title: Findings events
description: Parse finding events in webhooks and ticket integrations.
---

Use `serializeFindingEvent` and `findingEventJsonSchema` from `@0/engine`. [Outbound webhooks](/webhooks/) share the `finding` object.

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
| `id` | Deduplicate by fingerprint and status |
| `type` | `finding.open`, `finding.fixed` or `finding.suppressed`; matches `finding.status`. |
| `finding.fingerprint` | Opaque cross-run key, falling back to `finding.id` |
| `finding.id` | Run-specific occurrence |
| `finding.severity` | `critical`, `high`, `medium`, `low` or `info`. |
| `finding.status` | `fixed`; `suppressed` for a false positive, dismissed finding or unexpired accepted risk; otherwise `open`. |
| `finding.location` | `path`, `startLine`, `endLine`, `target` (what was scanned), all optional. |
| `finding.ruleId`, `tool`, `cvssScore`, `cvssVector` | Optional. |

## Compatibility

Accept `0.findings-event` version `1`. Ignore unknown fields. New severity, status or type values require a version bump. Events exclude credentials, evidence, requests and responses.
