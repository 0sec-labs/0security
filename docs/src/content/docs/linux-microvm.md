---
title: Linux microVM profile
description: Offline, fail-closed verification in a SmolVM guest on a self-hosted Linux KVM host.
---

Checks run in the guest. The agent stays on the host.

## Turn it on

Only the operator can enable this profile. Repository files can’t select it or weaken its restrictions.

```bash
0security config set executionProfile smolvm
export ZERO_SMOLVM_IMAGE=/absolute/path/image.tar
export ZERO_SMOLVM_IMAGE_DIGEST=sha256:<64 hex>
```

- `ZERO_SANDBOX_BACKEND=smolvm` puts verification in a guest without the strict profile.
- Put `smolvm` on `PATH`, or set `ZERO_SMOLVM_BIN` to its absolute path.
- The image is a local archive, digest-checked before each run and at boot.

## Preflight

Run `0security config doctor workbench status` to check the host. If a check fails, verification stops and suggests a fix. It never falls back to the host.

- Run as a non-root user on Linux x86_64 or aarch64.
- Check that the user can read and write `/dev/kvm`.
- Install `setpriv` (util-linux) and exactly `smolvm 1.14.6`.
- Check that the image matches the configured digest.

## What is isolated

- One KVM guest per step, as a non-root user.
- No network. Steps that need it are refused.
- A read-only snapshot of the target; no writes to the host folder.
- No host environment: no model key or token.
- Capped at 16 CPUs, 16384 MB, 64 GB storage, 600 seconds.

Covered: the executed proof of concept (`--poc-image` or `ZERO_POC_IMAGE`), conversations that declare a check, `0security findings reproduce`, and `0security findings fix --sandbox smolvm --test <command>`. The image must already hold what the tests need.

## What is not isolated

- Sessions, scans, `findings fix` and profile agent runs use tools on the host. Under `executionProfile: smolvm` they are refused. To run them, use `0security config doctor workbench disable` and keep `ZERO_SANDBOX_BACKEND=smolvm`.
- Guest escapes: SmolVM 1.14.6 is unqualified on Linux, and the guest root file system is a writable overlay.
- Network egress and gateway-only access are not built.
- macOS uses the workbench instead.
- Guest behaviour is unverified until a KVM host passes the test below.

## Reading the KVM probe

Hosted CI, including GitHub-hosted runners, is unqualified.

```bash
scripts/kvm-probe.sh
```

Or run the workflow `0: KVM probe`. It starts no VM and uploads nothing. The last line is the verdict:

```text
KVM-PROBE 2026-12-01 usable label=my-runner arch=x86_64 kernel=6.8.0
```

- `usable`: a guest can probably start.
- `present-not-writable`: add the user to the `kvm` group.
- `absent`: no `/dev/kvm`; the profile refuses.
- `not-linux`: not Linux.

## Testing on a KVM host

CI skips the real guest test. Opt in:

```bash
ZERO_SMOLVM_KVM_TEST=1 ZERO_SMOLVM_IMAGE=/abs/image.tar ZERO_SMOLVM_IMAGE_DIGEST=sha256:... \
  pnpm --filter @0/engine exec vitest run src/runtime/smolvm-linux.integration.test.ts
```
