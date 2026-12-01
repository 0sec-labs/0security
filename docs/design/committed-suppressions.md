# Committed suppressions

Status: implemented (first slice). Gap closed: `findings accept`, `suppress` and false-positive marks live in a local SQLite database, so a fresh CI runner loses them.

## File

`.0security/suppressions.yaml`, committed to the repository. Entries: `path`, `line`, `category`, `reason`, `approver`, `created`, `expires`, all required. Unknown fields, a missing reason, approver or expiry, an absolute or `..` path, an expiry not after `created`, and an expiry more than 90 days after `created` each make the whole file invalid: nothing is suppressed and a scan with `--suppressions` exits 2.

## Matching

Same file (the whole path, not the suffix match `--known` allows), within 5 lines of `line`, same flaw kind (`matchesKnown`, as for the baseline). An entry is active from the start of its `created` day, so a future date does not activate early. No fingerprint field: the fingerprint is derived from the line, so it adds nothing a line window does not.

## Trust

A pull request must not suppress its own findings, so the scan reads nothing by itself. `--suppressions <file>` takes a copy from the base checkout; `--suppressions-ref <ref>` runs `git show <ref>:.0security/suppressions.yaml` and never looks at the working tree. The GitHub action input `suppressions` goes through `trust_check`, which refuses files inside the pull request's checkout, for same-repository pull requests too (`scope` only warns there). This mirrors the baseline recipe in ci.md.

## Effect

A covered finding is relabelled `triageStatus: accepted` with the reason, approver and expiry, the same state a local `findings accept` produces. That reuses existing behaviour: it stays in JSON (`triage` object) and in SARIF (`suppressions`, justification, `expiresAt`, `approver`), is counted under `dismissed` apart from the findings, and `--fail-on` and the exit code ignore it through the one counting definition. A decision already stored on the finding wins. An entry past its expiry day (UTC) stops matching and the scan warns once per entry.

## Decisions taken conservatively

- 90 days is the maximum, measured from `created`. There is no default expiry: it is required.
- `approver` is required and, as for `findings accept`, a typed label, not an authenticated identity. Git history of the base branch is the audit trail.
- `findings suppress <id> --write [file]` rewrites the file with the YAML library, so comments in it are lost.
- Entries by rule id and a glob over paths were left out to keep the surface small.
