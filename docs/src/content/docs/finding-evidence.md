---
title: Check evidence
description: Distinguish a model verdict from a check that actually ran.
tableOfContents:
  maxHeadingLevel: 2
---

## Verified and Not verified

Only a passing offline container check on a copy of your changes earns **Verified**. The agent cannot assign it.

```
Verified by: zizmor passed, 4 findings to 0 (14.2s)
Not verified: no container runtime is available
Not verified: zizmor failed (detector did not run)
```

Without Docker or podman the result is Not verified. A model's own judgment is not a check. Imported findings are discovered and unverified.

### A finding cited at the wrong lines

For `locationMismatch`, review the corrected lines in the triage note. Symbols found outside the cited lines trigger human review (`publishability = needs_verify`).

Findings with the same root cause merge only within the same file and category.

## Check findings for false positives

Experimental `0security findings verify` checks each cited location in a fresh thread. It records confidence, claim match and verdict (true-positive, false-positive, fixed, duplicate or uncertain by default).

```bash
0security findings verify --severity high,medium --folder ~/code/app
0security findings verify --apply --folder ~/code/app
```

Read the reasoning in `findings show`. A model can be wrong. Rerun with `--force` to review an existing verdict.

`--apply` never suppresses high or critical findings. Lower severities require a high-confidence false positive, a matching claim and a cited control at an existing location. Undo with `findings reopen`.

See [verification options](/commands/#findings-verify) and [scanner triage](/triage-any-scanner/).

For policy findings, use the original policy file.

```sh
0security findings verify "$FINDING_ID" --folder ~/code/app --policy ./retention.md
```

Verification checks the saved policy digest before model calls. Older findings may need rescanning. Inspect `policyDigest` and revision with `findings show --json`. Attached engines receive the rule. Recover receipts with the same policy. This mode disables suppression and variant searches.

## Proof by reproduction

- **Proposed steps** come from the model. The app, `findings show`, reports and SARIF label them "Proposed steps, not run".
- **Reproduction results** come only from the container harness. Check the commit, image digest, app hash, canary, timing and redacted logs. A deceptive app can fake results. Unisolated runs never count.

States: `reproduced` (canary appeared), `not-reproduced`, `inconclusive`, `error`. Not reproduced does not mean safe; keep the finding open until you have read the code. A result never changes severity, status or triage.

### Reproduce a path traversal locally

Experimental `0security findings reproduce` requires Docker or Podman, a digest-pinned `--image` and a Node app (`node server.js` or `--start`).

```bash
0security findings reproduce 3f2a --image node:24-bookworm-slim@sha256:<64 hex digits> --folder ~/code/app --start "node app.js"
```

Only HTTP GET traversal is supported. The harness uses your start command and tests a canary outside the served folder over container loopback. `--allow-unbounded-storage` permits and records missing storage limits. Container tests use a stand-in.

## Executed proof of concept

To run high or critical findings’ steps after saving, supply a digest-pinned image and Docker or Podman. Execution defaults to off. Models cannot set results.

```bash
0security scan ~/code/app --poc-image alpine@sha256:<64 hex digits>
0security config set executedPocImage alpine@sha256:<64 hex digits>
```

The flag overrides `ZERO_POC_IMAGE`, which overrides the saved setting.

- `script-matched` means the script produced expected output. It may never have reached the vulnerable code.
- `script-unmatched`: it ran and the output did not appear. The issue may still exist.
- `static-only`: nothing ran to a verdict; the reason is shown.

Only `shell` steps run, on a copy of the scanned folder, with the network off, memory and process limits and no environment variables. A step needs expected output not written into the command. HTTP steps are static-only. Limits: `ZERO_POC_MAX_RUNS` (default 3), `ZERO_POC_TIMEOUT_SEC` per PoC (default 60, max 300), `ZERO_POC_MAX_TOTAL_SEC` (default 300).

Imported reports never restore executed results.

## Replay a finding against a running preview

Experimental `findings verify --live` replays a recipe without model calls or status changes. Results are `confirmed`, `not-reproduced` or `blocked` (inconclusive). Failed reproduction cannot establish safety.

```bash
0security findings verify <finding> --live https://pr-42-acme.vercel.app --targets targets.yaml --recipe recipe.json
0security findings verify --live https://pr-42-acme.vercel.app --targets targets.yaml --acknowledge-host pr-42-acme.vercel.app
```

Only `--recipe` supplies recipes. Omit it to replay saved recipes. Include method, relative path, optional headers and `expect` (`status`, `body-contains` or `header-equals`). Only the test request should match, never optional `baseline` or `control` requests.

```json
{ "path": "/api/debug?user=1", "expect": { "type": "body-contains", "text": "session_secret" }, "control": { "path": "/api/debug" } }
```

List allowed origins in a targets file, each exact, tagged `preview`, `staging`, `local` or `production`, with optional `rateLimit` (at most 5 requests per second) and `requestBudget`:

```yaml
allowEnv: [PREVIEW_BYPASS_TOKEN]   # optional: variables beyond ZERO_LIVE_* that a $NAME header may read
targets:
  - origin: https://pr-42-acme.vercel.app
    kind: preview
    requestBudget: 20
    proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_ACME }
```

Safety rules:

- The URL's origin must equal a listed origin. A public host also needs `--acknowledge-host <host>` for this run.
- `GET`, `HEAD` and `OPTIONS` run by default. `POST`, `PUT`, `PATCH` and `DELETE` need `--allow-mutating <host>`, only on a `preview` or `local` target, and send an empty body. Each is recorded (time, method, host, path without query, status), never a body, header or credential.
- `production` is refused unless you type its host with `--allow-production <host>`, and it always needs the ownership proof.
- Link-local and metadata addresses are always refused. Redirects to another origin block the check. The connection goes to the vetted address, so DNS changes cannot redirect it. Absolute URLs, header injection and oversized values are rejected.
- Reference `ZERO_LIVE_*` or `allowEnv` variables with `$NAME` or `${NAME}`. Credential headers require references, optionally prefixed by a short label like `Bearer `. Never embed secrets.
- Stored evidence removes every value the run sent plus Authorization, Cookie and Set-Cookie values. `findings show --json` and the console show only verdict, origin, time and trimmed evidence; the recipe is never printed, exported or served.
- Serve a fresh `ZERO_LIVE_PROOF_ACME` secret per preview at `<origin>/.well-known/0security-live-verify.txt` (`GET`, 200, ≤256 bytes). Missing, redirected, oversized or mismatched proofs block that origin. Use disposable data. Even `GET` can affect shared production services.
- `local` targets never need a proof. `--skip-ownership-proof` runs a public `preview` or `staging` host with no proof entry for this run only; it never waives the proof for `production` or hides a declared proof that fails.
