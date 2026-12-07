---
title: Linux microVM profile
description: Offline, fail-closed verification in a SmolVM guest on a self-hosted Linux KVM host. What it isolates, what it does not, and how to read the KVM probe.
---

Runs one-shot verification programs in a SmolVM guest on a Linux host with KVM, for self-hosted runners and servers. It isolates verification, not the whole agent. See "What is not isolated".

## Who can turn it on

Only the operator. A repository's settings, files and Smolfiles cannot select, weaken or disable it.

| Choice | Where you set it |
| --- | --- |
| Profile | `0security config set executionProfile smolvm` (global settings) |
| Verification in a guest without the strict profile | `ZERO_SANDBOX_BACKEND=smolvm` in the environment of the 0 process |
| Guest image | `ZERO_SMOLVM_IMAGE=/absolute/path/image.tar` and `ZERO_SMOLVM_IMAGE_DIGEST=sha256:<64 hex>` |
| smolvm binary | On `PATH`, or `ZERO_SMOLVM_BIN=/absolute/path/smolvm` |

The image is a local archive you approved. Its digest is required and is checked before each run and again at guest boot.

## Preflight

Before any guest starts, 0 checks the following and lists every failure with a fix. If any check fails, the work is refused and never runs on the host instead.

- Linux on x86_64 or aarch64, not root.
- `/dev/kvm` exists and this user can read and write it.
- `setpriv` (util-linux) is installed.
- `smolvm 1.14.6` runs. Other versions are refused.
- The image archive exists and matches the pinned digest.

On Linux, `0security config doctor workbench status` shows a `linuxProfile` section with the result.

## What is isolated

- Each verification step runs in its own KVM guest as a non-root user (uid 1000), one guest at a time.
- The guest has no network device and no flag adds one. Steps that ask for the network or a setup step are refused.
- The step sees a read-only snapshot of the code in guest scratch space and cannot write to the host folder.
- The host environment is not passed in, so no model key or token is present. Model calls never happen in the guest.
- Memory, CPU, time and output are capped (at most 16 CPUs, 16384 MB memory, 64 GB storage and 600 seconds).

Covered:

- The executed proof of concept. `--poc-image` or `ZERO_POC_IMAGE` switches it on; the guest image is yours.
- Verification of a thread that declares a check, including Sentinel threads.
- `0security findings reproduce`.
- `0security findings fix --sandbox smolvm --test <command>`. Dependencies cannot be downloaded, so the image must already hold what the tests need.

## What is not isolated

- The agent's own shell and tools. Interactive sessions, scans, `findings fix` and Sentinel agent runs execute tools on the host. With `executionProfile: smolvm` on Linux they are refused rather than run unisolated. To run them, select the local profile (`0security config doctor workbench disable`) and keep `ZERO_SANDBOX_BACKEND=smolvm` so verification still happens in a guest.
- Guest-to-host escapes. A KVM boundary is strong, not absolute, and SmolVM 1.14.6 has no qualification record on Linux. The guest root file system is a writable overlay.
- Network egress, the broker and gateway-only access. They need a network in the guest and are not built.
- macOS. Apple Silicon uses the workbench, which has its own boundary.

Treat guest behaviour as unverified until a real KVM host has passed the integration test below.

## Platforms

| Host | Status |
| --- | --- |
| Self-hosted Linux, bare metal with KVM | Intended target. |
| Self-hosted Linux VM with nested virtualisation | Works only if the cloud exposes `/dev/kvm`. Measure first. |
| GitHub-hosted runners | Unqualified. Nested virtualisation is not supported there. |
| Other hosted CI | Unqualified. |

## Reading the KVM probe

Run `scripts/kvm-probe.sh` on any Linux host, or run the manual workflow `0: KVM probe` (`.github/workflows/kvm-probe.yml`) with a runner label. It starts no VM, reads no secret and uploads nothing. The last line is the verdict:

```text
KVM-PROBE 2026-12-01 usable label=my-runner arch=x86_64 kernel=6.8.0
```

| Verdict | Meaning |
| --- | --- |
| `usable` | `/dev/kvm` is readable and writable by this user. A guest can probably start. Not a qualification. |
| `present-not-writable` | The device exists but this user cannot use it. Add the user to the `kvm` group. |
| `absent` | No `/dev/kvm`. The profile refuses on this host. |
| `not-linux` | Not a Linux host. |

The log above the verdict covers `/dev/kvm` permissions, `kvm-ok`, `vmx` or `svm` CPU flags, nested-virtualisation hints, VM or container detection, and whether `setpriv` and `smolvm` are installed. Hosted runner images change, so record the verdict with its date and do not reuse old ones.

## Testing on a KVM host

CI runs the preflight, fail-closed paths and launcher arguments without KVM. The real guest test is skipped unless you opt in, and a skipped run proves nothing about isolation:

```bash
ZERO_SMOLVM_KVM_TEST=1 ZERO_SMOLVM_IMAGE=/abs/image.tar ZERO_SMOLVM_IMAGE_DIGEST=sha256:... \
  pnpm --filter @0/engine exec vitest run src/runtime/smolvm-linux.integration.test.ts
```
