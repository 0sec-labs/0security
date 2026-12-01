# Findings push: one view across every run

Status: implemented in `0security findings push`. This note records the gap it closes, the contract it uses, and what it does not do.

## The gap

A company runs the harness in many places: CI jobs, developer laptops, clusters. Each run produces its own results. The security team needs one list, de-duplicated, with status and coverage. The shared findings server (ingest endpoint) exists, as an open stub in `enterprise/src/findings-server.ts` with the real implementation in the closed edition. What was missing was the runner side.

What existed before this change:

- `findings upload --to URL` (`packages/cli/src/commands/findings-upload.ts`) sends one POST. No batching, no retry, no spool. Any failure exits 1. The key comes from `ZERO_FINDINGS_API_KEY`.
- Labels were taken only from GitHub variables. There was no configuration from the environment alone, no coverage record, and the CI templates did not push to the server.

## What `findings push` does

- Configuration is `ZERO_FINDINGS_URL` and `ZERO_FINDINGS_API_KEY`. The key is sent only in the `Authorization` header and is stripped from any server text that is printed or logged.
- Labels (repo, source, ref, commit) come from GitHub, GitLab, Bitbucket, Azure and Jenkins variables, then from git.
- Results are cut into requests under the server's ingest limits (20 MiB, 5000 findings). A 413 halves the batch.
- A failed request is retried with exponential backoff and jitter, honouring `Retry-After`. When retries are exhausted the remaining batches are written to a spool (`~/.0/findings-spool`, or `ZERO_FINDINGS_SPOOL_DIR`) and re-sent on the next run.
- A 401 or 403 stays in the spool and is not retried. A body the server refuses moves to `rejected/`. A 2xx reply that is not an ingest reply stays spooled.
- A local ledger skips exact re-sends.
- Exit codes suit CI: a failed push exits 0 unless `--strict`. With `--strict`, 1 means something was not delivered and 2 means a configuration problem.
- A coverage record is sent with every push: repository, scan time, tool and scanner versions, scope, status. A clean scan is pushed too.

## De-duplication

The client collapses duplicates inside one push only. It does not skip findings already sent in an earlier push, because the server has to see a finding again to keep it open and to notice when it is fixed. Cross-run de-duplication is the server's job, using the stable fingerprint (scan JSON carries a location-hash `fingerprint`; SARIF carries `partialFingerprints`).

## CI wiring

`ci/scripts/0-ci-publish.sh` runs the push when `ZERO_FINDINGS_URL` is set, so the Bitbucket Pipe, the Jenkins library, and the Azure and Bitbucket templates use it through that script. The GitHub Action (`findings-url`, `findings-key`, `findings-strict`) and the GitLab template call it directly. The pinned scripts in the templates predate the command, so every caller first checks that the CLI has `findings push`; an older release prints one line and carries on, and fails only in strict mode.

## Not done, or not verified

- Nothing was run against the closed server. How it stores the coverage record, whether it accepts a push with zero findings, and whether it accepts a `local-<host>` source label are all undefined.
- The "which repositories were never tested" view needs a repository inventory from the git host. The push supplies only the "tested" half.
- On ephemeral runners the default spool is lost with the runner. Point `ZERO_FINDINGS_SPOOL_DIR` at a persistent folder.
- No live Jenkins, Bitbucket, Azure or GitLab run has been done.
