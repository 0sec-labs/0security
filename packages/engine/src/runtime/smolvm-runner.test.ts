import { describe, expect, it, vi } from "vitest";
import { smolvmLaunchArgs, type SmolvmExecutionOptions, type SmolvmExecutionResult } from "./smolvm.js";
import { SMOLVM_LINUX_VERSION, type SmolvmLinuxProbes } from "./smolvm-linux-profile.js";
import { OciRunner } from "../verifier/docker-runner.js";
import { defaultContainerRunner } from "./default-runner.js";
import { memoryMbFromLimit, RefusingRunner, SmolvmRunner, smolvmStepArgv, smolvmStepOptions } from "./smolvm-runner.js";
import type { StepRequest } from "../verifier/port.js";

const DIGEST = `sha256:${"c".repeat(64)}`;
const config = { imageArchive: "/srv/0/image.tar", imageDigest: DIGEST };
const probes = (over: Partial<SmolvmLinuxProbes> = {}): SmolvmLinuxProbes => ({
  platform: () => "linux", arch: () => "arm64", uid: () => 1000,
  kvm: async () => ({ present: true, usable: true, detail: "ok" }), setpriv: async () => true,
  smolvmVersion: async () => SMOLVM_LINUX_VERSION, archiveExists: async () => true, archiveDigest: async () => DIGEST, ...over,
});
const request = (over: Partial<StepRequest> = {}): StepRequest => ({ dir: "/tmp/snapshot", command: "echo hi; id -u", network: "none", timeoutMs: 30_000, limits: { memory: "512m", cpus: "1", storageSize: "256m" }, ...over });
const result = (over: Partial<SmolvmExecutionResult> = {}): SmolvmExecutionResult => ({ exitCode: 0, stdout: "hi\n", stderr: "", durationMs: 12, timedOut: false, ...over });

describe("launcher argument construction (no VM)", () => {
  it("never passes a network flag, mounts read-only and drops privileges", () => {
    const argv = smolvmStepArgv(request(), config);
    expect(argv.slice(0, 5)).toEqual(["--pdeathsig", "KILL", "--", "smolvm", "machine"]);
    expect(argv).toContain("--unprivileged");
    expect(argv[argv.indexOf("--user") + 1]).toBe("1000:1000");
    expect(argv.some((arg) => /^--(net|network|allow-host|allow-cidr)/.test(arg))).toBe(false);
    expect(argv[argv.indexOf("--volume") + 1]).toBe("/tmp/snapshot:/in:ro");
    expect(argv.filter((arg) => arg === "--volume")).toHaveLength(1);
  });

  it("passes the command as data, never through a host shell", () => {
    const options = smolvmStepOptions(request({ command: "echo $(rm -rf /); `id`" }), config);
    expect(options.command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(options.command.at(-1)).toBe("echo $(rm -rf /); `id`");
    expect(options.command[2]).toContain('exec /bin/sh -c "$0"');
    expect(options.command[2]).not.toContain("rm -rf");
  });

  it("maps limits and clamps them to the launcher's bounds", () => {
    const options = smolvmStepOptions(request({ timeoutMs: 5, limits: { memory: "64g", cpus: "99" } }), config);
    expect(options).toMatchObject({ memoryMb: 16384, cpus: 16, timeoutMs: 100, imageArchive: "/srv/0/image.tar", imageDigest: DIGEST });
    expect(memoryMbFromLimit("2g")).toBe(2048);
    expect(memoryMbFromLimit("garbage")).toBe(512);
  });

  it("refuses colons and duplicate or relative targets in mounts", () => {
    const base = { binary: "smolvm", archive: "/a.tar", cpus: 1, memoryMb: 64, command: ["true"] };
    expect(() => smolvmLaunchArgs({ ...base, mounts: [{ source: "/a:b", target: "/in" }] })).toThrow("invalid or duplicate");
    expect(() => smolvmLaunchArgs({ ...base, mounts: [{ source: "/a", target: "in" }] })).toThrow("invalid or duplicate");
    expect(() => smolvmLaunchArgs({ ...base, mounts: [{ source: "/a", target: "/in" }, { source: "/b", target: "/in" }] })).toThrow("invalid or duplicate");
  });
});

describe("SmolvmRunner fails closed", () => {
  it("refuses a step that needs the network or a setup step, without launching", async () => {
    const launch = vi.fn();
    const runner = new SmolvmRunner(config, { probes: probes(), launch });
    expect((await runner.run(request({ network: "allowed" }))).infraError).toContain("offline only");
    expect((await runner.run(request({ setup: "npm ci" }))).infraError).toContain("offline only");
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses to launch when the preflight fails, and says so in the probe", async () => {
    const launch = vi.fn();
    const runner = new SmolvmRunner(config, { probes: probes({ kvm: async () => ({ present: false, usable: false, detail: "/dev/kvm does not exist" }) }), launch });
    const probe = await runner.probe();
    expect(probe.ok).toBe(false);
    expect(probe.ok === false && probe.reason).toContain("Nothing was run on the host");
    const outcome = await runner.run(request());
    expect(outcome.infraError).toContain("/dev/kvm does not exist");
    expect(outcome.exitCode).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });

  it("launches once preflight passes and reports the guest's exit code and output", async () => {
    const launch = vi.fn(async (_options: SmolvmExecutionOptions) => result({ exitCode: 3, stdout: "out", stderr: "err" }));
    const runner = new SmolvmRunner(config, { probes: probes(), launch });
    expect(await runner.probe()).toMatchObject({ ok: true });
    const outcome = await runner.run(request());
    expect(outcome).toMatchObject({ exitCode: 3, output: "outerr", timedOut: false });
    expect(outcome.infraError).toBeUndefined();
    expect(launch.mock.calls[0]![0].mounts).toEqual([{ source: "/tmp/snapshot", target: "/in" }]);
  });

  it("treats a launcher failure or unconfirmed teardown as an infrastructure error, never a pass", async () => {
    const failing = new SmolvmRunner(config, { probes: probes(), launch: async () => result({ exitCode: null, error: "smolvm launch failed: ENOENT" }) });
    expect((await failing.run(request())).infraError).toContain("launch failed");
    const retained = new SmolvmRunner(config, { probes: probes(), launch: async () => result({ cleanupFailed: true, error: "cleanup did not confirm" }) });
    expect((await retained.run(request())).infraError).toContain("cleanup");
    const throwing = new SmolvmRunner(config, { probes: probes(), launch: async () => { throw new Error("invalid smolvm cpus"); } });
    expect((await throwing.run(request())).infraError).toContain("invalid smolvm cpus");
    const timed = new SmolvmRunner(config, { probes: probes(), launch: async () => result({ exitCode: null, timedOut: true, error: "smolvm execution timed out" }) });
    expect(await timed.run(request())).toMatchObject({ timedOut: true });
  });

  it("runs one guest at a time", async () => {
    let active = 0, peak = 0;
    const launch = async () => { active += 1; peak = Math.max(peak, active); await new Promise((resolve) => setTimeout(resolve, 5)); active -= 1; return result(); };
    const runner = new SmolvmRunner(config, { probes: probes(), launch });
    await Promise.all([runner.run(request()), runner.run(request()), runner.run(request())]);
    expect(peak).toBe(1);
  });
});

describe("defaultContainerRunner (operator environment only)", () => {
  it("keeps Docker unless the operator asks for smolvm", () => {
    expect(defaultContainerRunner({})).toBeInstanceOf(OciRunner);
    expect(defaultContainerRunner({ ZERO_SANDBOX_BACKEND: "docker" })).toBeInstanceOf(OciRunner);
    expect(defaultContainerRunner({ ZERO_SANDBOX_BACKEND: "smolvm" })).toBeInstanceOf(SmolvmRunner);
  });

  it("refuses an unknown backend instead of falling back to Docker or the host", async () => {
    const runner = defaultContainerRunner({ ZERO_SANDBOX_BACKEND: "firejail" });
    expect(runner).toBeInstanceOf(RefusingRunner);
    expect((await runner.probe()).ok).toBe(false);
    expect((await runner.run(request())).infraError).toContain("not a known backend");
  });

  it("an unconfigured smolvm backend refuses with the missing items", async () => {
    const runner = defaultContainerRunner({ ZERO_SANDBOX_BACKEND: "smolvm" });
    const probe = await runner.probe();
    expect(probe.ok).toBe(false);
    expect(probe.ok === false && probe.reason).toContain("image");
  });
});
