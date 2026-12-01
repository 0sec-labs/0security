---
title: Linux microVM profile
description: Offline, fail-closed verification in a SmolVM guest on a self-hosted Linux KVM host. What it isolates, what it does not, and how to read the KVM probe.
---

The Linux microVM profile runs one-shot programs in a SmolVM guest on a Linux host with KVM. It is for self-hosted runners and servers. It is a first slice: it isolates verification, not the whole agent. Read "What is not isolated" before you rely on it.

## Who can turn it on

Only the operator. The profile and the guest image come from your global settings and your process environment. A repository's own settings, files and Smolfiles cannot select it, weaken it or turn it off. `executionProfile` is already a setting a project cannot change.

| Choice | Where you set it |
| --- | --- |
| Profile | `0security config set executionProfile smolvm` (global settings) |
| Verification in a guest without the strict profile | `ZERO_SANDBOX_BACKEND=smolvm` in the environment of the 0 process |
| Guest image | `ZERO_SMOLVM_IMAGE=/absolute/path/image.tar` and `ZERO_SMOLVM_IMAGE_DIGEST=sha256:<64 hex>` |
| smolvm binary | On `PATH`, or `ZERO_SMOLVM_BIN=/absolute/path/smolvm` |

The image is a local archive that you approved. Its digest is required, and it is checked before each run and again when the guest boots.

## Preflight

Before any guest starts, 0 checks all of these and lists every failure with a fix:

- Linux on x86_64 or aarch64, and not root.
- `/dev/kvm` exists and this user can read and write it.
- `setpriv` (util-linux) is installed.
- `smolvm 1.14.6` runs. Other versions are refused.
- The image archive exists and its digest equals the pinned digest.

If anything fails, the work is refused. 0 never runs it on the host instead. See the current state with `0security config doctor workbench status`, which includes a `linuxProfile` section on Linux.

## What is isolated

- Each verification step runs in its own KVM guest as a non-root user (uid 1000).
- The guest has no network device. No flag turns one on, and a step that asks for the network or a setup step is refused.
- The step sees a read-only mount of a snapshot of the code, copied into the guest's scratch space. It cannot write to the host folder.
- The guest does not receive the host environment, so no model key or token is in it. Model calls never happen inside the guest.
- Memory, CPU, time and output are capped. One guest runs at a time.

The profile covers these commands and lanes:

- The executed proof of concept (`--poc-image` or `ZERO_POC_IMAGE` switches it on; the guest image is yours, not that reference).
- The verification of a thread that declares a check, including Sentinel threads.
- `0security findings reproduce`.
- `0security findings fix --sandbox smolvm --test <command>`: the checks run in the guest. Dependencies cannot be downloaded, so the image must already hold what the tests need.

## What is not isolated

- The agent's own shell and tools. Interactive sessions, scans, `findings fix` and Sentinel agent runs execute tools on the host today. With `executionProfile: smolvm` on Linux they are refused, with a message, rather than run unisolated. To run them, select the local profile (`0security config doctor workbench disable`) and keep `ZERO_SANDBOX_BACKEND=smolvm` so their verification still happens in a guest. The Sentinel detail then says that the agent runs on the host.
- Guest-to-host escapes. A KVM boundary is strong, not absolute, and SmolVM 1.14.6 has no qualification record of ours on Linux. The guest root file system is a writable overlay, not read-only.
- Network egress, the broker and gateway-only access. They need a network in the guest and are not built.
- macOS. Apple Silicon uses the workbench instead, which has its own boundary.

Until a real KVM host has run the integration test below, treat the guest behaviour as unverified.

## Platforms

| Host | Status |
| --- | --- |
| Self-hosted Linux, bare metal with KVM | Intended target. |
| Self-hosted Linux VM with nested virtualisation | Works only when the cloud exposes `/dev/kvm`. Measure it first. |
| GitHub-hosted runners | Unqualified. GitHub does not support nested virtualisation on them, so do not build on it. Measure a label with the probe if you are curious. |
| Other hosted CI | No statement from the vendors that we found. Unqualified. |

## Reading the KVM probe

The manual workflow `0: KVM probe` (`.github/workflows/kvm-probe.yml`) runs `scripts/kvm-probe.sh` on the runner label you give it. You can also run the script on any Linux host. It starts no VM, reads no secret and uploads nothing. The last line is the verdict:

```text
KVM-PROBE 2026-12-01 usable label=my-runner arch=x86_64 kernel=6.8.0
```

| Verdict | Meaning |
| --- | --- |
| `usable` | `/dev/kvm` is a device this user can read and write. A guest can probably start. This is not a qualification. |
| `present-not-writable` | The device exists but this user cannot use it. Add the user to the `kvm` group. |
| `absent` | No `/dev/kvm`. The profile will refuse on this host. |
| `not-linux` | Not a Linux host. |

The log above the verdict shows `ls -l /dev/kvm`, `test -w`, `kvm-ok` when installed, the `vmx` or `svm` CPU flags, nested-virtualisation hints, whether the host is itself a VM or a container, and whether `setpriv` and `smolvm` are installed. A date is part of the verdict because hosted runner images change. Record the verdict with its date and do not reuse an old one.

## Testing on a KVM host

CI runs the preflight, the fail-closed paths and the launcher arguments without KVM. The real guest test is skipped unless you opt in:

```bash
ZERO_SMOLVM_KVM_TEST=1 ZERO_SMOLVM_IMAGE=/abs/image.tar ZERO_SMOLVM_IMAGE_DIGEST=sha256:... \
  pnpm --filter @0/engine exec vitest run src/runtime/smolvm-linux.integration.test.ts
```

A skipped run proves nothing about isolation.
