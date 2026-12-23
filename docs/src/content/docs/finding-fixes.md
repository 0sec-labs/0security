---
title: Fix findings
description: Run checks on a separate branch before requesting review.
tableOfContents:
  maxHeadingLevel: 2
---

## Fix a finding

Start the local console. By default, tests run with your permissions. [Use a sandbox](#verified-fixes) for isolation.

```bash
0security findings fix 3f2a --test "npm test"
```

0security edits a separate worktree and opens a pull request. Reruns update the same branch. Nothing merges automatically.

Failed or missing checks leave a draft unless you override the draft policy. Check **Recorded by 0** for local results. Review CI separately.

## Fix multiple findings

```bash
0security findings burndown --severity high,critical --test "npm test" --dry-run
```

Preview one pull request per finding. Remove `--dry-run` to start. Reruns skip open pull requests unless you use `--retry`.

See [fix options](/commands/#findings-fix), [batch limits](/commands/#findings-burndown) and [pull request conventions](/commands/#pull-request-conventions).

## Verified fixes

A verified fix is one whose checks ran in a container with no network. The pull request says so only when every check passed there.

```bash
0security findings fix 3f2a --test "mvn -q test" --sandbox docker --sandbox-image maven:3-eclipse-temurin-21
```

By default, `--test` runs with your user privileges and can access your files and network. Use `--sandbox docker` to run checks in a container. The model gets instructions to edit files and leave builds and tests to the sandbox.

- Each command runs on a worktree copy without Git data, host environment variables, network access, Linux capabilities or new privileges.
- Limits per command are 4 GB of memory, 2 CPUs, 1024 processes, 10 minutes and 4 MB of output.
- Look for `Verified in a sandbox: <image>, network off.` A failed check or Docker error leaves the pull request in draft.

The image must hold the tools and dependencies the tests need, since the network is off. Name it by digest to pin it (`docker buildx imagetools inspect <image>`); the pull request says whether it is pinned. `--sandbox-network` lets the container download dependencies, and the pull request then says "network on".

To keep checks offline without a custom image, add a setup step that runs once with the network on and fills a cache:

```bash
0security findings fix 3f2a \
  --sandbox docker --sandbox-image maven@sha256:<digest> \
  --sandbox-setup "mvn -q test" \
  --test "mvn -o test"
```

Use online setup only for trusted builds. Running tests downloads runners missing from `mvn dependency:go-offline`. Setup failure or non-loopback connectivity skips checks and leaves a draft. The cache is temporary. `--sandbox-setup` excludes `--sandbox-network`.

- Docker tests covered single-module Maven and multi-module BOM pins with `--sandbox-profile java`. Gradle 9 ran outside the sandbox. Sandboxed Gradle and private registries remain untested.
- Disk use inside the container is not limited. Files the checks write are not in the commit. Private-repository credentials are not passed in.
- `--sandbox smolvm` runs checks in an offline microVM on a Linux KVM host with the operator-approved image (`ZERO_SMOLVM_IMAGE`) and takes no `--sandbox-image`, `--sandbox-network` or `--sandbox-setup`.
- `findings burndown` does not take `--sandbox`.

## Check a Kubernetes fix

Put [`manifestChecks` rules](/commands/#kubernetes-manifest-checks) in a policy file **outside the repository** and run a Pi fix.

```bash
0security findings fix 3f2a --pi --policy ~/.0/fix-policy.yaml --no-pr --format json
```

Match the full fingerprint, relative YAML path and resource (API version, kind, name, optional namespace). Set one boolean `target` and 1–16 `controls` relative to `spec`. Missing fields require a `default` for comparison.

Read `manifestCheck` in the JSON result or the verdict on stderr. A run with no matching rule has no verdict.

| Verdict | Meaning |
| --- | --- |
| `PASS` | The target changed from the wrong value to the expected one. All controls matched before and after. |
| `FAIL` | The target is still wrong (`UNRESOLVED`), a control changed to the wrong value (`REGRESSION`), or both. Check `failingIds`. |
| `INVALID` | Check for missing fields (`INCOMPLETE`) or an unsuitable baseline (`BASELINE_UNSUITABLE`). |

Only passing published commit pairs appear in PR checks. This compares committed YAML up to 64 KiB without rendering templates or checking clusters or CI. Keep `--test`. Draft state and exit code stay unchanged.
