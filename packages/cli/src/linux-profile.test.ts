import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SMOLVM_LINUX_VERSION, SmolvmRunner, defaultContainerRunner, type SmolvmLinuxProbes } from "@0/engine";
import type { ConsoleSessionConfig } from "@0/engine";
import { enforceLinuxProfile, linuxProfileAllowsCommand, LINUX_PROFILE_SCOPE } from "./linux-profile.js";
import { createIsolatedConsoleSession } from "./console-execution.js";
import { launchConfiguredWorkbench } from "./workbench.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "./state/settings.js";
import { projectSettingsFilePath } from "./state/settings.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DIGEST = `sha256:${"e".repeat(64)}`;
const env = (): NodeJS.ProcessEnv => ({ ZERO_SMOLVM_IMAGE: "/srv/0/image.tar", ZERO_SMOLVM_IMAGE_DIGEST: DIGEST });
const probes = (over: Partial<SmolvmLinuxProbes> = {}): SmolvmLinuxProbes => ({
  platform: () => "linux", arch: () => "x64", uid: () => 1000, kvm: async () => ({ present: true, usable: true, detail: "ok" }), setpriv: async () => true,
  smolvmVersion: async () => SMOLVM_LINUX_VERSION, archiveExists: async () => true, archiveDigest: async () => DIGEST, ...over,
});
const roots: string[] = [];
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-linux-profile-")); roots.push(dir); return dir; };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe("Linux microVM profile at the CLI boundary", () => {
  it("passes the preflight and selects the guest backend for this process, overriding the environment", async () => {
    const e = { ...env(), ZERO_SANDBOX_BACKEND: "docker" };
    await expect(enforceLinuxProfile(["findings", "reproduce", "f1"], e, probes())).resolves.toBeUndefined();
    expect(e.ZERO_SANDBOX_BACKEND).toBe("smolvm");
    expect(defaultContainerRunner(e)).toBeInstanceOf(SmolvmRunner);
  });

  it("fails closed with an actionable message when KVM is missing", async () => {
    const e = env();
    await expect(enforceLinuxProfile(["findings", "reproduce", "f1"], e, probes({ kvm: async () => ({ present: false, usable: false, detail: "/dev/kvm does not exist" }) })))
      .rejects.toThrow(/\/dev\/kvm does not exist[\s\S]*Nothing was run on the host/);
  });

  it("fails closed when the image is not configured, even for an allowed command", async () => {
    await expect(enforceLinuxProfile(["findings", "reproduce", "f1"], {}, probes())).rejects.toThrow(/image: no approved image archive/);
  });

  it.each([["scan", "."], ["findings", "fix", "f1"], ["web"], ["verify"], []].map((command) => ({ command })))("refuses what would run agent tools on the host: %j", async ({ command }) => {
    expect(linuxProfileAllowsCommand(command)).toBe(false);
    await expect(enforceLinuxProfile(command, env(), probes())).rejects.toThrow(LINUX_PROFILE_SCOPE);
  });

  it("refuses interactive sessions on Linux instead of running them on the host", () => {
    const home = temp();
    saveSettings({ ...DEFAULT_SETTINGS, executionProfile: "smolvm" }, home);
    expect(() => createIsolatedConsoleSession({ target: "t", workspaceRoot: home } as unknown as ConsoleSessionConfig, { homeDir: home, platform: "linux" })).toThrow(/Linux microVM profile[\s\S]*refused instead of running on this host/);
  });

  it("a command that starts through the real entry point is refused on a Linux host that does not qualify", async () => {
    const home = temp();
    const previousHome = process.env.HOME;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    process.env.HOME = home;
    saveSettings({ ...DEFAULT_SETTINGS, executionProfile: "smolvm" }, home);
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      // No ZERO_SMOLVM_IMAGE in this environment and no KVM on a CI or developer machine: the profile must refuse.
      await expect(launchConfiguredWorkbench(["scan", "."])).rejects.toThrow(/Linux microVM profile is requested/);
    } finally {
      Object.defineProperty(process, "platform", platform);
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      delete process.env.ZERO_SANDBOX_BACKEND;
    }
  });
});

describe("a repository cannot select, weaken or disable the profile", () => {
  const writeProject = (project: string, raw: unknown) => { const path = projectSettingsFilePath(project); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(raw)); };
  it("ignores a project executionProfile in both directions", () => {
    const home = temp(), project = temp();
    saveSettings({ ...DEFAULT_SETTINGS, executionProfile: "local" }, home);
    writeProject(project, { executionProfile: "smolvm" });
    expect(loadSettings(home, project).executionProfile).toBe("local");
    saveSettings({ ...DEFAULT_SETTINGS, executionProfile: "smolvm" }, home);
    writeProject(project, { executionProfile: "local" });
    expect(loadSettings(home, project).executionProfile).toBe("smolvm");
  });
  it("the guest image and the backend come from the operator's process environment, not from files", () => {
    const home = temp();
    expect(defaultContainerRunner({})).not.toBeInstanceOf(SmolvmRunner);
    expect(Object.keys(loadSettings(home, home))).not.toContain("ZERO_SANDBOX_BACKEND");
  });
});
