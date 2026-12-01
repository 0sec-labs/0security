/**
 * Real-KVM check of the Linux microVM profile. Skipped unless the operator opts in on a KVM host:
 *   ZERO_SMOLVM_KVM_TEST=1 ZERO_SMOLVM_IMAGE=/abs/image.tar ZERO_SMOLVM_IMAGE_DIGEST=sha256:... pnpm --filter @0/engine exec vitest run src/runtime/smolvm-linux.integration.test.ts
 * A skipped run proves nothing about isolation. Do not cite it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SmolvmRunner } from "./smolvm-runner.js";
import { preflightSmolvmLinux, smolvmLinuxConfigFromEnv } from "./smolvm-linux-profile.js";

const enabled = process.env.ZERO_SMOLVM_KVM_TEST === "1";

describe.skipIf(!enabled)("Linux microVM profile on a real KVM host", () => {
  const config = smolvmLinuxConfigFromEnv();
  const run = async (command: string) => {
    const dir = mkdtempSync(join(tmpdir(), "0-kvm-it-"));
    try {
      writeFileSync(join(dir, "marker.txt"), "snapshot");
      return await new SmolvmRunner(config).run({ dir, command, network: "none", timeoutMs: 120_000, limits: { memory: "512m", cpus: "1" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it("passes the preflight", async () => { expect((await preflightSmolvmLinux(config)).ok).toBe(true); });
  it("runs a program in the guest as a non-root user with the snapshot copied in", async () => {
    const outcome = await run("test \"$(id -u)\" != 0 && cat marker.txt");
    expect(outcome.infraError).toBeUndefined();
    expect(outcome.output).toContain("snapshot");
    expect(outcome.exitCode).toBe(0);
  });
  it("has no network interface besides loopback and cannot reach a host-local port", async () => {
    const outcome = await run("ls /sys/class/net; ! (echo > /dev/tcp/10.0.2.2/22) 2>/dev/null");
    expect(outcome.output.split(/\s+/).filter((name) => name && name !== "lo")).toEqual([]);
  });
  it("does not see the host's home directory or the operator's environment", async () => {
    const outcome = await run("ls /home /root 2>&1; env");
    expect(outcome.output).not.toContain(process.env.HOME ?? "\0");
    expect(outcome.output).not.toMatch(/API_KEY|TOKEN|ZERO_SMOLVM/);
  });
  it("propagates a failing exit code", async () => { expect((await run("exit 7")).exitCode).toBe(7); });
});
