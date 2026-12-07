---
title: Findings events
description: The versioned JSON event that describes a finding to a webhook receiver, a ticket tool or any other consumer.
---

One finding as versioned JSON, for a webhook receiver, ticket tool or any other consumer. `@0/engine` exports `serializeFindingEvent` and `findingEventJsonSchema` (JSON Schema draft 2020-12, generated from the definition the serializer checks). This release defines the format only; it does not change how or when webhooks are delivered.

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
| `schema` | Always `0.findings-event`. |
| `version` | Integer, `1` today. |
| `id` | Fingerprint and status joined by a colon. Stable, so a receiver can drop a redelivery. |
| `type` | `finding.open`, `finding.fixed` or `finding.suppressed`. Always matches `finding.status`. |
| `emittedAt` | ISO 8601 time the event was produced. |
| `finding.fingerprint` | Key for your record, stable for the same flaw in the same place; `0security findings list` groups by it. Falls back to `id` if the finding has none. |
| `finding.id` | This occurrence in its run. Not stable across runs. |
| `finding.title`, `finding.description` | Text for people. Can change between runs; do not key on it. |
| `finding.severity` | `critical`, `high`, `medium`, `low` or `info`. |
| `finding.category` | Attack category string. New categories can appear. |
| `finding.status` | `fixed` if fixed. `suppressed` for a false positive, a dismissed finding or an unexpired accepted risk. Otherwise `open`, including an accepted risk past its expiry. |
| `finding.location` | Always present; `path`, `startLine`, `endLine` (when exact lines are cited) and `target` (what was scanned) are each optional. |
| `finding.ruleId`, `finding.tool` | Rule and scanner, when known. |
| `finding.cvssScore`, `finding.cvssVector` | Only when scored. |

## Compatibility rules

- `version` changes only for a breaking change: removing or renaming a field, changing a type or changing a value's meaning. Adding a value to `severity`, `status` or `type` is breaking.
- Adding an optional field or a new `category` or `tool` value keeps the version. Ignore unknown fields.
- Reject an unknown `schema`. Treat a `version` higher than you support as unprocessable.
- Fingerprints are opaque strings; do not parse them.
- Events carry no evidence, requests, responses or credentials.
