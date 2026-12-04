import { spawnSync } from "node:child_process";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { detectSandbox, sandboxedCommand, type DetectHost } from "../../../sandbox/backend.js";
import { windowsSandboxArgs } from "../../../sandbox/windows.js";
import type { ResolvedSandbox } from "../../../sandbox/policy.js";

function makePolicy(overrides: Partial<ResolvedSandbox> = {}): ResolvedSandbox {
  return {
    extensionDir: os.tmpdir(),
    scratchDir: os.tmpdir(),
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
  it("detects powershell.exe on win32 when probe succeeds and keeps Windows in reason when missing", () => {
    const okHost: DetectHost = {
      platform: "win32",
      pathEnv: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
      exists: f => f.endsWith("powershell.exe"),
      probe: () => ({ ok: true, detail: "works" }),
    };
    const status = detectSandbox(okHost, {});
    expect(status.backend).toBe("windows");
    expect(status.windows?.usable).toBe(true);

    const missingHost: DetectHost = { platform: "win32", pathEnv: "", exists: () => false, probe: () => ({ ok: false, detail: "" }) };
    expect(detectSandbox(missingHost, {}).reason).toMatch(/Windows/);
  });

  it("passes argv as base64 in $args[0] without splicing into PowerShell source", () => {
    const evil = 'a" ; calc ; "b';
    const args = windowsSandboxArgs(makePolicy({ limits: { memoryMb: 256 } }), ["node", "-e", evil]);
    expect(args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
    const script = args[5] ?? "";
    expect(script).not.toContain("calc");
    expect(script).toContain("CreateProcessW");
    expect(script).toContain("AssignProcessToJobObject");
    expect(args[6]).toBe(Buffer.from(JSON.stringify(["node", "-e", evil]), "utf8").toString("base64"));
  });

  it("wraps command with powershell.exe without /bin/sh ulimit", () => {
    const cmd = sandboxedCommand("windows", makePolicy(), ["node", "index.js"], os.tmpdir(), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(cmd.file).toContain("powershell.exe");
    expect(cmd.args[0]).toBe("-NoProfile");
  });

  it.skipIf(process.platform !== "win32")("actually parses and runs a process suspended-then-assigned on Windows", () => {
    const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.exit(42)"]);
    const res = spawnSync(cmd.file, cmd.args, { encoding: "utf8", timeout: 15_000 });
    expect(res.status, res.stderr).toBe(42);
  });
});
