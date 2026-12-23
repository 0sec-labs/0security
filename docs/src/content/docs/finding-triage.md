---
title: Triage findings
description: Prioritize findings and record which risks you accept.
tableOfContents:
  maxHeadingLevel: 2
---

## List and inspect findings

```bash
0security findings
0security findings --severity high --triage new
0security findings show 3f2a
```

Replace `3f2a` with a unique ID prefix. Use `--scan <id>` for one scan across batches. Filters leave the scan totals unchanged.

Filters ignore case. Use `--status open` to exclude fixes and false positives, or `--status fixed-pending-merge` for unmerged fixes. Invalid values exit with code 2.

See [all filters](/commands/#findings-list) and [categories](#finding-categories).

## Triage a finding

Triage records your decision. Accepting a risk doesn’t verify it. Dismissing it (`suppressed`) keeps it separate from false positives.

Inspect rejections with `0security findings list --rejected` or `findings show`. Reports, exports, SARIF and exit codes exclude them. Restore with `findings reopen`.

```bash
0security findings update 3f2a --status suppressed --note "Test-only endpoint"
0security findings update 3f2a --status false-positive --reason "Echo endpoint only exists in test fixtures"
0security findings update 3f2a --status open
```

`open` resets triage. False positives stay suppressed across scans of unchanged code. Save standing instructions in `~/.0/AGENTS.md` or the workspace file.

### Accept a risk

Set an expiry date or duration. The finding reopens when acceptance expires.

```bash
0security findings update 3f2a --status accepted --reason "Fix scheduled, SEC-142" --expires 90d --approver "security lead"
0security findings list --expiring 30
```

The audit log stores the approver as an unverified label. SARIF suppresses the finding until expiry.

## Rank findings by what matters to you

Rank findings by business priority with a JSON context file stored outside the scanned repository.

```json
{
  "entries": [
    { "match": "src/payments/**", "tags": ["payments", "personal-data"], "note": "card checkout" },
    { "match": "examples/**", "tags": ["non-production"] }
  ],
  "repositories": {
    "acme/api": [{ "match": "src/auth/**", "tags": ["internet-facing"] }]
  }
}
```

```bash
0security findings list --context context.json
0security config set findingsContext ~/security/context.json
0security findings context check context.json
```

Use `--business-context` for scans. The scan’s `--context` flag sets its threat model.

- Match file paths or globs. Omit `match` to include every finding.
- Match repository names against `--repository` or the Git remote.
- Add 1 for `internet-facing`, `payments`, `personal-data` or `operationally-critical`. Subtract 1 for `internal-only` or 2 for `non-production`.
- Set integer weights with `"weights": { "payments": 2 }`. Scores stay between −2 and 2.

Limit the file to 64 KB and 500 entries. Only your user settings can set `findingsContext`. A command flag takes precedence.

Choose **Business priority** to sort. Severity and exit codes stay the same. Share-safe reports omit the reasons.

`context check` exits with `0` for matches, `1` for unmatched rules and `2` for invalid input.

## Finding categories

Use the category as the SARIF rule ID or `--category` filter. For vague or unknown labels, 0security infers the category from the CWE or title.

| Category | What it is |
|---|---|
| `broken-access-control` | Missing or wrong authorization, IDOR, unprotected destructive route |
| `broken-authentication` | Session fixation, weak password policy, user enumeration, auth bypass |
| `mass-assignment` | A request sets fields it should not |
| `csrf` | State-changing request with no anti-forgery check |
| `open-redirect` | Redirect to a caller-chosen address |
| `xxe` | XML parser resolving external entities |
| `hardcoded-secret` | Key, secret or credential in source, or a seeded default account |
| `insecure-randomness` | Predictable token, id or seed |
| `insecure-storage` | Plaintext password or sensitive value |
| `insecure-transport` | Data or database link without TLS |
| `missing-rate-limit` | No limit on guessable attempts |
| `sql-injection`, `command-injection`, `code-injection`, `path-traversal`, `xss`, `ssrf`, `unsafe-deserialization`, `prototype-pollution`, `regex-dos`, `cors` | Injection and request classes |
| `information-disclosure`, `security-misconfiguration`, `crypto-misuse`, `denial-of-service`, `missing-validation` | General classes, used when nothing more specific fits |
| `known-vulnerable-package`, `supply-chain`, `policy-violation` | Dependencies, build pipelines, written rules |
| `prompt-injection`, `jailbreak`, `system-prompt-extraction`, `data-exfiltration`, `tool-misuse`, `output-manipulation`, `encoding-bypass`, `multi-turn` | Attacks on AI applications |
| `heap-overflow`, `out-of-bounds-read`, `out-of-bounds-write`, `use-after-free`, `stack-buffer-overflow`, `null-pointer-deref`, `null-deref`, `integer-overflow`, `integer-truncation`, `race-condition`, `toctou`, `type-confusion`, `double-free`, `format-string`, `uninitialized-memory` | Memory safety and concurrency |
| `other` | Nothing above fits |
