import { describe, expect, it } from "vitest";
import { detectSandbox, sandboxedCommand, type DetectHost } from "../../../sandbox/backend.js";
import { windowsSandboxArgs } from "../../../sandbox/windows.js";
import type { ResolvedSandbox } from "../../../sandbox/policy.js";

function makePolicy(overrides: Partial<ResolvedSandbox> = {}): ResolvedSandbox {
  return {
    extensionDir: "C:\\ext",
    scratchDir: "C:\\scratch",
    workspace: null,
    readPaths: [],
    writePaths: [],
    homeVisible: false,
    network: false,
    process: false,
    programs: [],
    interpreters: [],
    limits: {},
    ...overrides,
  };
}

describe("windows sandbox backend", () => {
  it("detects powershell.exe on win32 when probe succeeds", () => {
    const host: DetectHost = {
      platform: "win32",
      pathEnv: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
      exists: f => f.endsWith("powershell.exe"),
      probe: () => ({ ok: true, detail: "works" }),
    };
    const status = detectSandbox(host, {});
    expect(status.backend).toBe("windows");
    expect(status.windows?.usable).toBe(true);
  });

  it("builds Win32 Job Object arguments with ActiveProcessLimit=1 when process is false", () => {
    const args = windowsSandboxArgs(makePolicy({ limits: { memoryMb: 256 } }), ["python", "server.py"]);
    expect(args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
    const script = args[5] ?? "";
    expect(script).toContain("CreateJobObjectW");
    expect(script).toContain("ActiveProcessLimit = 1");
    expect(script).toContain("ProcessMemoryLimit");
  });

  it("wraps command with powershell.exe without /bin/sh ulimit", () => {
    const cmd = sandboxedCommand("windows", makePolicy(), ["node", "index.js"], "C:\\ext", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(cmd.file).toContain("powershell.exe");
    expect(cmd.args[0]).toBe("-NoProfile");
  });
});
