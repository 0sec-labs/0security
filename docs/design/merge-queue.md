# Merge queue and required checks

Two pull requests can each pass CI against their own base and still break `main`
when combined (a renamed vocabulary in one, the old names in the other; a
hard-coded registry count; conflicting edits to one file). The merge queue closes
that gap: GitHub builds a temporary branch (`gh-readonly-queue/main/pr-N-<sha>`)
holding the PR merged onto the latest `main` plus every PR ahead of it, runs CI
on that, and merges only if it is green.

## What the repository already does

- `.github/workflows/main.yml` has a `merge_group` trigger (`checks_requested`).
  The queue runs the same jobs and the same single gate, `verify`.
- Under `merge_group` the `changes` job diffs against the queue's
  `merge_group.base_sha`, so path gating still selects the right test groups for
  the merged result. Everything else (build, tests, docs build) is unchanged.
- There is no `pull_request` trigger on Main. A PR branch is tested by the
  `push` trigger at its own head, which is NOT the merge ref. Fork PRs only get
  the policy-only lane in `public-pr.yml` and never execute code. The queue is
  therefore the only place the merged result is tested before it lands on `main`.
  (Adding `pull_request` would double every run and add nothing the queue does
  not already cover.)

## Turning it on (repository admin, Settings in the GitHub UI)

This is a repository setting and is not changed by any file in the repo.

1. Settings, Rules, Rulesets (or Branches, Branch protection rules), edit the rule
   that targets `main`, or create a new one.
2. Enable "Require status checks to pass" and add the check `verify`
   (job `verify` of workflow `0: Main`). It is the only required check: it
   aggregates every other job and treats path-skipped jobs as passing. Do not add
   the individual jobs, they are skipped on docs-only diffs.
3. Enable "Require merge queue". Suggested values: merge method Squash, build
   concurrency 3, minimum group size 1, maximum group size 5, "Only merge
   non-failing pull requests" on, status check timeout 60 minutes (the longest
   job is 60 minutes for the Rust job, which only runs for crate changes).
4. Keep "Require branches to be up to date before merging" off; the queue
   replaces it.
5. Contributors then press "Merge when ready" instead of "Merge". The queue
   result shows as a `0: Main` run on a `gh-readonly-queue/...` branch.

To verify: open a PR, add it to the queue, and confirm a `0: Main` run with the
event `merge_group` starts and that `verify` is reported on the queue entry.
If the queue never starts a run, the workflow on `main` lacks the `merge_group`
trigger (it must be on the default branch to take effect).
