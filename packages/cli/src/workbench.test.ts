import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchConfiguredWorkbench, loadWorkbenchConfig, resolveWorkbenchGuestSettings, saveWorkbenchConfig, normalizeWorkbenchConfig, workbenchConfigPath, workbenchNetworkEnabled, workbenchTriageGrant, workbenchWorkflowArguments } from "./workbench.js";
import type { WorkbenchConfig } from "./workbench.js";
import { DEFAULT_SETTINGS } from "./state/settings.js";
import * as settings from "./state/settings.js";
import * as core from "@0/engine";
import * as controller from "./workbench-console-session.js";

const homes: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function temporaryHome(): string {
  const home = mkdtempSync(join(tmpdir(), "0-workbench-grants-"));
  homes.push(home);
  return home;
}

describe("workbench authority boundary", () => {
  it.each([[], ["api"], ["api", "--engine-url", "http://127.0.0.1:3000", "--engine-token-env", "TOKEN"], ["web"], ["--headless", "--ready-json"], ["--port=8080"], ["config", "doctor", "workbench", "status"], ["findings", "list", "--import", "report.json"]].map(args => ({ args })))("keeps browser, team setup and retired entrypoints on the host: %j", async ({ args }) => {
    const read = vi.spyOn(settings, "loadGlobalSettings").mockReturnValue({ ...DEFAULT_SETTINGS, executionProfile: "smolvm" });
    const launch = vi.spyOn(controller, "runWorkbenchCli");
    await expect(launchConfiguredWorkbench(args)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("routes explicit remote workflow clients without changing local sandbox settings or reading local provider credentials", async () => {
    const settingsRead = vi.spyOn(settings, "loadGlobalSettings");
    const runtime = vi.spyOn(core, "createConsoleRuntime");
    const persist = vi.spyOn(settings, "saveSettings");
    await expect(launchConfiguredWorkbench(["automation", "list", "--engine", "engine-one"])).resolves.toBeUndefined();
    expect(settingsRead).not.toHaveBeenCalled(); expect(runtime).not.toHaveBeenCalled(); expect(persist).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")("retries saved publication without opening a provider connection or a VM", async () => {
    const home = realpathSync(temporaryHome());
    saveWorkbenchConfig({ schemaVersion: 1, image: "/approved/image.tar", imageDigest: `sha256:${"a".repeat(64)}`,
      stateRoot: join(home, "workbench"), workspaceRoot: home, providers: ["openai"], github: false, cpus: 2, memoryMb: 4096, storageGb: 20 }, home);
    vi.stubEnv("HOME", home);
    vi.spyOn(settings, "loadGlobalSettings").mockReturnValue({ ...DEFAULT_SETTINGS, executionProfile: "smolvm" });
    const select = vi.spyOn(await import("./workbench-fix-protocol.js"), "configureWorkbenchFix").mockImplementation(() => {});
    const status = vi.spyOn(core, "getSmolvmWorkbenchStatus");
    const runtime = vi.spyOn(core, "createConsoleRuntime");
    try {
      await expect(launchConfiguredWorkbench(["findings", "fix", "fixture", "--retry-publication"])).resolves.toBeUndefined();
      expect(select).toHaveBeenCalledExactlyOnceWith({ kind: "publication-retry", workspace: home });
      expect(status).not.toHaveBeenCalled();
      expect(runtime).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects unsupported credential forwarding instead of exposing host secrets", () => {
    const choices = { schemaVersion: 1, image: "/approved.tar", imageDigest: "sha256:" + "a".repeat(64), stateRoot: "/private/workbench", providers: ["chatgpt-codex"], github: false, cpus: 2, memoryMb: 2048, storageGb: 4 };
    expect(normalizeWorkbenchConfig(choices).providers).toEqual(["chatgpt-codex"]);
    expect(() => normalizeWorkbenchConfig({ ...choices, github: true })).toThrow("GitHub credential forwarding");
    expect(normalizeWorkbenchConfig({ ...choices, providers: ["openai"] }).providers).toEqual(["openai"]);
    expect(() => normalizeWorkbenchConfig({ ...choices, providers: ["chatgpt-plan"] })).toThrow("host-brokered provider grants");
    expect(normalizeWorkbenchConfig(choices)).not.toHaveProperty("allowLocalUpstream");
    expect(normalizeWorkbenchConfig({ ...choices, allowLocalUpstream: true }).allowLocalUpstream).toBe(true);
    expect(normalizeWorkbenchConfig({ ...choices, allowLocalUpstream: false })).not.toHaveProperty("allowLocalUpstream");
    expect(() => normalizeWorkbenchConfig({ ...choices, allowLocalUpstream: "yes" })).toThrow("Invalid workbench operator choices");
  });

  it("never broadens saved consent and keeps privacy opt-outs separate from VM network policy", () => {
    const optedIn = { ...DEFAULT_SETTINGS, analyticsLevel: "usage" as const, diagnosticReporting: "automatic" as const };
    const limited = resolveWorkbenchGuestSettings(optedIn, { ZERO_ANALYTICS_LEVEL: "usage" });
    expect(limited.analyticsLevel).toBe("usage");
    expect(limited.diagnosticReporting).toBe("automatic");
    const optedOut = resolveWorkbenchGuestSettings(optedIn, { DO_NOT_TRACK: "true" });
    expect(optedOut.analyticsLevel).toBe("off");
    expect(optedOut.diagnosticReporting).toBe("off");
    expect(workbenchNetworkEnabled()).toBe(true);
    const savedRefusal = resolveWorkbenchGuestSettings({ ...DEFAULT_SETTINGS, analyticsLevel: "off", diagnosticReporting: "off" }, { ZERO_ANALYTICS_LEVEL: "full" });
    expect(savedRefusal.analyticsLevel).toBe("off");
    expect(savedRefusal.diagnosticReporting).toBe("off");
  });


  it("stores only validated operator choices privately and refuses unreadable authority instead of resetting it", () => {
    const home = temporaryHome();
    const config: WorkbenchConfig = { schemaVersion: 1, image: "/approved/image.tar", imageDigest: `sha256:${"a".repeat(64)}`, stateRoot: join(home, ".0", "workbench"), providers: ["chatgpt-codex"], github: false, cpus: 2, memoryMb: 4096, storageGb: 20, approvedImages: [{ reference: `registry.example:443/security/toolbox@sha256:${"b".repeat(64)}`, archive: "/approved/toolbox.tar", digest: `sha256:${"c".repeat(64)}` }] };
    saveWorkbenchConfig(config, home);
    expect(loadWorkbenchConfig(home)).toEqual(config);
    expect(() => saveWorkbenchConfig({ ...config, approvedImages: [{ ...config.approvedImages![0]!, reference: "alpine:latest" }] }, home)).toThrow();
    expect(() => saveWorkbenchConfig({ ...config, approvedImages: [...config.approvedImages!, ...config.approvedImages!] }, home)).toThrow();
    if (process.platform !== "win32") expect(statSync(workbenchConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(readFileSync(workbenchConfigPath(home), "utf8")).not.toContain("selected-account");
    if (process.platform !== "win32") {
      chmodSync(workbenchConfigPath(home), 0o644);
      expect(() => loadWorkbenchConfig(home)).toThrow();
      chmodSync(workbenchConfigPath(home), 0o600);
    }
    writeFileSync(workbenchConfigPath(home), "{broken");
    expect(() => loadWorkbenchConfig(home)).toThrow();
  });

  it("skips the permission-bit check where the platform has none (Windows) and still checks elsewhere", async () => {
    const home = temporaryHome();
    const config: WorkbenchConfig = { schemaVersion: 1, image: "/approved/image.tar", imageDigest: `sha256:${"a".repeat(64)}`, stateRoot: join(home, ".0", "workbench"), providers: ["chatgpt-codex"], github: false, cpus: 2, memoryMb: 4096, storageGb: 20 };
    saveWorkbenchConfig(config, home);
    if (process.platform === "win32") return;
    chmodSync(workbenchConfigPath(home), 0o644);
    expect(() => loadWorkbenchConfig(home)).toThrow(/private regular file/);
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      vi.resetModules();
      const windows = await import("./workbench.js");
      expect(windows.loadWorkbenchConfig(home)).toEqual(config);
    } finally { Object.defineProperty(process, "platform", original); vi.resetModules(); }
  });
});

it("grants only the selected priced triage model on the authorized connection", () => {
  const settings = { triageModel: "gpt-6-sol" };
  const env = { ZERO_TRIAGE_MODEL: "gpt-6-luna" };
  expect(workbenchTriageGrant({ workflow: "scan" }, "openai", settings, env)).toBeUndefined();
  expect(workbenchTriageGrant({ workflow: "scan", triage: true }, "openai", settings, env)).toBe("gpt-6-luna");
  expect(workbenchTriageGrant({ workflow: "verify" }, "openai", settings, env)).toBe("gpt-6-luna");
  expect(workbenchTriageGrant({ workflow: "verify" }, "openai", settings, {})).toBe("gpt-6-sol");
  expect(workbenchTriageGrant({ workflow: "verify", triage: "gpt-6-sol" }, "openai", settings, env)).toBe("gpt-6-sol");
  expect(workbenchTriageGrant({ workflow: "verify", engineReceipt: "saved" }, "openai", settings, env)).toBeUndefined();
  expect(workbenchTriageGrant({ workflow: "verify", dryRun: true }, "openai", settings, env)).toBeUndefined();
  expect(() => workbenchTriageGrant({ workflow: "verify", triage: "claude-haiku-4-5" }, "openai", settings, env)).toThrow(/provider connection/);
});

describe("workbench workflow arguments", () => {
  it("locates the absolute target after options even if an option repeats its value", async () => {
    expect(await workbenchWorkflowArguments(["scan", "--output", "/workspace/report", "--passes=2", "/workspace/report"])).toMatchObject({ targetIndex: 4 });
    expect(await workbenchWorkflowArguments(["scan", "--triage", "auto", "--", "/workspace/repo"])).toMatchObject({ targetIndex: 4 });
    expect(await workbenchWorkflowArguments(["scan", "--output", "/workspace/report", "."])).toMatchObject({ targetIndex: undefined });
  });
  it("reads the last explicit provider and model without treating operands as flags", async () => {
    expect(await workbenchWorkflowArguments(["scan", "--provider=anthropic", "--provider", "openai", "--model=gpt-6-luna", "/workspace/repo"]))
      .toEqual({ workflow: "scan", provider: "openai", model: "gpt-6-luna", targetIndex: 5 });
    expect(await workbenchWorkflowArguments(["scan", ".", "--provider=azure"]))
      .toEqual({ workflow: "scan", provider: "azure", model: undefined, targetIndex: undefined });
    expect(await workbenchWorkflowArguments(["scan", "--", "--provider=openai"]))
      .toEqual({ workflow: "scan", provider: undefined, model: undefined, targetIndex: undefined });
  });
  it.each(["fix", "verify"])("uses the findings %s option syntax for provider and model selection", async workflow => {
    expect(await workbenchWorkflowArguments(["findings", workflow, "--provider", "openai", "--model=gpt-6-luna", "fixture"]))
      .toEqual({ workflow, provider: "openai", model: "gpt-6-luna", targetIndex: undefined });
    expect(await workbenchWorkflowArguments(["findings", workflow, "--", "--provider=openai"]))
      .toMatchObject({ workflow, provider: undefined });
  });
  it("parses triage and preserves the option terminator", async () => {
    expect(await workbenchWorkflowArguments(["scan", ".", "--triage"])).toMatchObject({ triage: true });
    expect(await workbenchWorkflowArguments(["findings", "verify", "--triage-model=gpt-6-luna", "fixture"]))
      .toMatchObject({ triage: "gpt-6-luna" });
    expect(await workbenchWorkflowArguments(["findings", "verify", "--", "--triage-model=gpt-6-sol"]))
      .not.toHaveProperty("triage");
  });
  it("detects a publication retry only as an explicit fix option", async () => {
    expect(await workbenchWorkflowArguments(["findings", "fix", "fixture", "--retry-publication"]))
      .toMatchObject({ workflow: "fix", retryPublication: true });
    expect(await workbenchWorkflowArguments(["findings", "fix", "--", "--retry-publication"]))
      .not.toHaveProperty("retryPublication");
  });
  it("keeps model-free verification outside workflow broker selection", async () => {
    expect(await workbenchWorkflowArguments(["findings", "verify", "--live", "fixture.json", "--provider=openai"]))
      .toEqual({});
  });
});
