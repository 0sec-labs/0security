# Linux microVM execution profile for CI and Sentinel runs

Design for issue #821. Status: proposal, nothing here is built. Claims marked
(unverified) were not tested by us.

## What exists today

- `executionProfile` is `local` or `smolvm`; a project cannot set it
  (`docs/src/content/docs/configuration.md:21-27`, `:143`).
- The full workbench (guest, broker, provider credentials held by the host) is
  macOS Apple Silicon only. `assertSmolvmWorkbenchPlatform` throws on anything
  else, with "no host or Docker fallback"
  (`packages/engine/src/runtime/smolvm-provision.ts:28-29`).
- A separate Linux launcher, `runSmolvm`, runs one argv in one guest. It needs
  non-root Linux, KVM and `setpriv` (`packages/engine/src/runtime/smolvm.ts:77-78`),
  pins `smolvm 1.14.6` (`:116`), launches with `--unprivileged --user 1000:1000`
  and read-only mounts (`:183-197`), and never passes `--net`, so the guest is
  offline. It has no broker, so no model call can be made from inside it.
- The broker admission code is already Linux-shaped: it requires a non-root
  guest with immutable virtiofs admission mounts and an `allowHttp` grant that
  the operator, not the guest, controls
  (`packages/engine/src/runtime/smolvm-broker.ts:118`, `:249-250`). The host side
  that supplies the grant is `packages/engine/src/runtime/smolvm-workbench.ts:221`,
  `:237` (`--net` only when the operator asked).
- Only one guest at a time: `packages/engine/src/runtime/smolvm-admission-preflight.ts`.
- Sentinels take an `executionProfile` callback
  (`packages/cli/src/web/sentinels.ts:38`), but the docs say they fall back to the
  host when no sandbox is available (`docs/src/content/docs/sentinels.md:149`).
- The GitHub Action has no sandbox. Redteam mode says so and demands
  `redteam-unsafe-no-isolation` (`action.yml:83-84`). `ci/` templates use plain
  `node:22` containers (`deploy/ci/gitlab-ci.yml:8`, `deploy/ci/bitbucket-pipelines.yml:4`).
- The enterprise no-egress mode is gone (#862). Egress control must be built on
  the broker grant, not on a global switch.

## Target properties

1. **MicroVM isolation**: agent shell and file tools run in a KVM guest, non-root.
2. **Gateway-only egress**: the guest reaches the 0 gateway and nothing else;
   package registries only by explicit operator grant.
3. **Credential never in the guest**: the provider key stays on the host side of
   the broker; the guest holds at most a short-lived, run-scoped token.
4. **No repository-controlled settings**: profile, allowlist and image digest come
   from operator config or action inputs, never from files in the checked-out
   (untrusted) repo, matching the existing `executionProfile` rule.
5. **No silent downgrade**: if the profile is requested and unavailable, fail
   closed. Do not fall back to host execution.

## Findings from research

**KVM on GitHub-hosted runners.** Not guaranteed, not supported.
- GitHub's runner docs: "While nested virtualization is technically possible while
  using runners, it is not officially supported", "experimental and done at your
  own risk" ([docs](https://docs.github.com/en/actions/concepts/runners/github-hosted-runners)).
  The macOS arm64 page says nested virtualization is not supported
  ([reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)).
- GitHub's changelog of 2 April 2024 extends hardware acceleration "for Android
  testing" to 2-vCPU Linux runners (previously 4+ vCPU) and shows a udev step to
  make `/dev/kvm` usable by the runner user
  ([changelog](https://github.blog/changelog/2024-04-02-github-actions-hardware-accelerated-android-virtualization-now-available/)).
  So `/dev/kvm` has existed on x64 Linux standard and larger runners since then,
  by observation of GitHub's own guidance. It is not a contract.
- `ubuntu-slim` runs in an unprivileged container
  ([reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)),
  so we expect no KVM there (inference). Linux arm64 runners: no statement found
  (unverified). We did not run a probe job; do that first (see slice 0).

**Other CI.** GitLab.com hosted Linux runners are ephemeral Google Cloud VMs
running privileged for Docker-in-Docker; no KVM statement found
([docs](https://docs.gitlab.com/ci/runners/hosted_runners/linux/)); microVM job
isolation is only a proposal ([gitlab#578317](https://gitlab.com/gitlab-org/gitlab/-/issues/578317)).
Bitbucket and Jenkins: no vendor statement found; self-hosted runners and agents
depend on the host (unverified). Cloud nested virtualization needs specific
instance types (AWS `.metal`, per the
[Firecracker guide](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md)).

**Hypervisors.** Firecracker needs `/dev/kvm`, x86_64 or aarch64 Linux, and is
tested on bare metal; it does not address nested virt. SmolVM (libkrun based) lists
Linux x86_64 and aarch64 with KVM, Apache-2.0, networking off by default, with
`--allow-host`, `--allow-cidr` and `--block-private`
([repo](https://github.com/smol-machines/smolvm)); production maturity is not
stated. Cloud Hypervisor, gVisor and Kata: from general knowledge, not re-verified
here. gVisor needs no KVM (user-space kernel, weaker than a VM boundary); Kata
needs KVM like the others.

**Hosted sandboxes (vendor docs only).**
- Vercel Sandbox: `allow-all` default, `deny-all`, or domain/CIDR allowlists by
  TLS SNI; "credentials brokering injects credentials into egressing traffic. The
  secrets never enter the sandbox". Warns about domain fronting and open DNS with
  CIDR allows ([docs](https://vercel.com/docs/vercel-sandbox/concepts/firewall)).
- E2B: internet on by default; allow/deny lists with domains on ports 80/443 only;
  header-injection rules with stored secrets (public beta), via an intercepting
  CA ([docs](https://docs.e2b.dev/sandbox/internet-access)).
- Modal: `block_network`, `outbound_cidr_allowlist`; DNS unrestricted unless all
  traffic is blocked; no secrets-injection feature on that page
  ([docs](https://modal.com/docs/guide/sandbox-networking)).
- All three send the code and repo content off the machine.

## Options

| Option | Effort | Security | Availability | Cost |
| --- | --- | --- | --- | --- |
| A. Self-hosted KVM runner, existing SmolVM Linux launcher plus broker | Small to medium: launcher exists; needs broker transport and egress grant on Linux | KVM boundary, all four target properties reachable | Bare metal, or nested-virt cloud VMs the operator picks | Operator hardware or `.metal`/nested instances |
| B. Firecracker directly | Large: own rootfs, vsock, jailer, networking | Strongest, mature | Needs `/dev/kvm`, same hosts as A | Same as A, plus long-term maintenance |
| C. Hosted sandbox, opt-in | Medium: adapter per vendor | Vendor boundary; code leaves the machine; credential brokering varies | Anywhere with network | Per-second vendor billing, new subprocessor |
| D. gVisor or netns interim | Medium | Not a VM; egress and credential properties only. A kernel bug is not contained | Any Linux with container tooling; no KVM | Free |

B duplicates A. SmolVM is already pinned, qualified on macOS and half-wired on
Linux; Firecracker is the fallback if SmolVM's Linux path fails qualification.

## Recommended plan

**Slice 0 (days 1-2): measure.** A workflow that probes `/dev/kvm` on
`ubuntu-latest`, 2-vCPU private, the arm64 label and a larger runner, and runs
`smolvm --version` plus one guest command. Record results in this doc with dates.

**Slice 1 (about two weeks, smallest shippable): fail-closed Linux profile for
self-hosted Sentinel and CI runs, offline only.**
- Accept `executionProfile: smolvm` on Linux when `runSmolvm` preconditions hold
  (KVM, non-root, `setpriv`, pinned version, approved image digest), set only by
  operator config or an Action input, never read from the repo.
- Route the Sentinel shell and Action scan tool commands through `runSmolvm`
  (offline, read-only checkout mount). Model calls stay on the host process, so no
  credential enters the guest. No egress exists, so gateway-only holds trivially.
- If unavailable: fail the run with a clear error; never silently run on the host.
- Docs: a "Linux runners" section with a support matrix from slice 0.

**Slice 2: gateway egress.** Port the broker admission mounts to the Linux launcher
and grant `--net` with `--allow-host` for the gateway only, `--block-private` on.
Credential stays host-side behind the broker.

**Slice 3: no-KVM interim (D)**, only if hosted-runner demand is real: network
namespace plus allowlist. Label it as weaker; it must not reuse the name `smolvm`.

**Slice 4: hosted backends**, opt-in per run, with a visible "code leaves this
machine" notice. Prefer vendors with documented credential injection.

## Test strategy

Without KVM (every CI run): unit tests for the config gate (repo files cannot set
the profile, unavailable profile fails closed, no host fallback), launcher argv
construction with a fake `smolvm` binary (no `--net` in slice 1, allowlist flags
in slice 2), env scrubbing, and admission preflight. With KVM: a separate job on
a self-hosted or KVM-capable runner, allowed to be skipped but reported when
skipped, asserting a guest cannot read the host home, cannot see provider keys in
its environment or mounts, and that only the gateway is reachable (slice 2; check
DNS and literal-IP bypasses, as vendor docs warn). Never claim isolation from the
skipped job.

## Risks

- SmolVM 1.14.6 Linux path has no qualification record here; expect surprises
  (virtiofs admission, `setpriv`, image size).
- One guest at a time limits Sentinel concurrency.
- Hosted-runner KVM is unsupported by GitHub and could vanish; do not build the
  product promise on it.
- Domain allowlists by SNI can be fronted; allow narrow hostnames.
- Image supply chain: the guest image digest must stay operator-approved.

## Open questions for the maintainers

1. Is slice 1 (offline, self-hosted only) enough value to ship alone?
2. Do we accept KVM on GitHub-hosted runners as best effort, documented as
   unsupported, or only support self-hosted?
3. Should the Action get an input for the profile, given repo-controlled workflow
   files can set inputs? Likely only for reusable operator-owned workflows.
4. SmolVM-only, or keep Firecracker as a second backend behind one interface?
5. Which hosted vendor, if any, is acceptable as a subprocessor?
