import { describe, expect, it } from "vitest";
import { assertSmolvmLinuxReady, preflightSmolvmLinux, smolvmLinuxConfigFromEnv, smolvmLinuxRefusal, SMOLVM_LINUX_VERSION, SmolvmLinuxUnavailableError, type SmolvmLinuxProbes } from "./smolvm-linux-profile.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const config = { imageArchive: "/srv/0/image.tar", imageDigest: DIGEST };
const good = (over: Partial<SmolvmLinuxProbes> = {}): SmolvmLinuxProbes => ({
  platform: () => "linux", arch: () => "x64", uid: () => 1000,
  kvm: async () => ({ present: true, usable: true, detail: "/dev/kvm is present and read-write for this user" }),
  setpriv: async () => true, smolvmVersion: async () => SMOLVM_LINUX_VERSION,
  archiveExists: async () => true, archiveDigest: async () => DIGEST, ...over,
});
const failed = (result: Awaited<ReturnType<typeof preflightSmolvmLinux>>) => result.checks.filter((check) => !check.ok).map((check) => check.name);

describe("Linux microVM preflight (fake probes, no KVM needed)", () => {
  it("passes only when every precondition holds", async () => {
    const result = await preflightSmolvmLinux(config, good());
    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.name)).toEqual(["platform", "non-root", "kvm", "setpriv", "smolvm-binary", "image"]);
  });

  it.each([
    ["not Linux", { platform: () => "darwin" }, "platform"],
    ["an unsupported cpu", { arch: () => "ia32" }, "platform"],
    ["root", { uid: () => 0 }, "non-root"],
    ["no KVM device", { kvm: async () => ({ present: false, usable: false, detail: "/dev/kvm does not exist" }) }, "kvm"],
    ["an unreadable KVM device", { kvm: async () => ({ present: true, usable: false, detail: "/dev/kvm exists but this user cannot read and write it" }) }, "kvm"],
    ["a KVM probe that throws", { kvm: async () => { throw new Error("boom"); } }, "kvm"],
    ["no setpriv", { setpriv: async () => false }, "setpriv"],
    ["no smolvm", { smolvmVersion: async () => { throw new Error("spawn smolvm ENOENT"); } }, "smolvm-binary"],
    ["another smolvm version", { smolvmVersion: async () => "smolvm 1.15.0" }, "smolvm-binary"],
    ["a missing archive", { archiveExists: async () => false }, "image"],
    ["a different archive digest", { archiveDigest: async () => `sha256:${"b".repeat(64)}` }, "image"],
    ["an unreadable archive", { archiveDigest: async () => { throw new Error("EACCES"); } }, "image"],
  ] as Array<[string, Partial<SmolvmLinuxProbes>, string]>)("refuses %s", async (_name, probes, check) => {
    const result = await preflightSmolvmLinux(config, good(probes));
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain(check);
    await expect(assertSmolvmLinuxReady(config, good(probes))).rejects.toBeInstanceOf(SmolvmLinuxUnavailableError);
  });

  it.each([
    ["no image", {}],
    ["a relative image path", { imageArchive: "image.tar", imageDigest: DIGEST }],
    ["no digest", { imageArchive: "/srv/0/image.tar" }],
    ["a malformed digest", { imageArchive: "/srv/0/image.tar", imageDigest: "sha256:abc" }],
  ])("refuses an unpinned image: %s", async (_name, partial) => {
    const result = await preflightSmolvmLinux(partial, good());
    expect(failed(result)).toEqual(["image"]);
  });

  it("reports every failure at once, with an actionable fix and the fail-closed statement", async () => {
    const result = await preflightSmolvmLinux({}, good({ uid: () => 0, kvm: async () => ({ present: false, usable: false, detail: "/dev/kvm does not exist" }) }));
    const text = smolvmLinuxRefusal(result);
    expect(failed(result)).toEqual(["non-root", "kvm", "image"]);
    expect(text).toContain("/dev/kvm does not exist");
    expect(text).toContain("usermod -aG kvm");
    expect(text).toContain("GitHub-hosted runners are not qualified");
    expect(text).toContain("Nothing was run on the host");
  });

  it("passes the configured binary to the version probe and never needs a probe to run the guest", async () => {
    const seen: string[] = [];
    await preflightSmolvmLinux({ ...config, binary: "/opt/smolvm/smolvm" }, good({ smolvmVersion: async (binary) => { seen.push(binary); return SMOLVM_LINUX_VERSION; } }));
    expect(seen).toEqual(["/opt/smolvm/smolvm"]);
  });

  it("reads the operator's choices from the environment only", () => {
    expect(smolvmLinuxConfigFromEnv({ ZERO_SMOLVM_IMAGE: " /a.tar ", ZERO_SMOLVM_IMAGE_DIGEST: DIGEST, ZERO_SMOLVM_BIN: "/b/smolvm" })).toEqual({ imageArchive: "/a.tar", imageDigest: DIGEST, binary: "/b/smolvm" });
    expect(smolvmLinuxConfigFromEnv({})).toEqual({ imageArchive: undefined, imageDigest: undefined, binary: undefined });
  });
});
