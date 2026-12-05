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

/** Port of the PowerShell Quote-WinArg logic so tests can run it without Windows. */
function quoteWinArg(a: string): string {
  if (a === "") { return '""' }
  if (!/[\\s"]/.test(a)) { return a }
  const sb: string[] = [];
  sb.push('"');
  let bs = 0;
  for (const ch of a) {
    if (ch === "\\") { bs++; }
    else if (ch === '"') { sb.push("\\".repeat(bs * 2 + 1)); sb.push('"'); bs = 0; }
    else { if (bs > 0) { sb.push("\\".repeat(bs)); bs = 0; }; sb.push(ch); }
  }
  if (bs > 0) { sb.push("\\".repeat(bs * 2)); }
  sb.push('"');
  return sb.join("");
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

  it("quotes backslashes before quotes per CommandLineToArgvW rules", () => {
    expect(quoteWinArg(`foo\\"bar`)).toBe(`"foo\\\\\\"bar"`);
    expect(quoteWinArg(`a\\b"`)).toBe(`"a\\\\\\"b"`);
    expect(quoteWinArg(`\\"`)).toBe(`"\\\\\\""`);
  });

  it("quotes percent-VAR-env expansions so they are not expanded", () => {
    expect(quoteWinArg("%TEMP%")).toBe(`"%TEMP%"`);
    expect(quoteWinArg(`%USERPROFILE%\\foo`)).toBe(`"%USERPROFILE%\\\\foo"`);
  });

  it("quotes newlines, dollar-parens, and backticks so PowerShell does not interpret them", () => {
    expect(quoteWinArg(`a\nb`)).toBe(`"a\nb"`);
    expect(quoteWinArg(`$(Get-ChildItem)`)).toBe(`"$(Get-ChildItem)"`);
    expect(quoteWinArg(```echo x```)).toBe(`"``echo x``"`);
  });

  it("handles very long arguments", () => {
    const long = "x".repeat(10000);
    const q = quoteWinArg(long);
    expect(q).toBe(`"${long}"`);
  });

  it("end-to-end: adversarial argv survives base64 round-trip and quoting", () => {
    const argv = ["node", "-e", `$(Get-ChildItem)`, `%TEMP%`, `a\\"b`, "x".repeat(5000)];
    const args = windowsSandboxArgs(makePolicy({ limits: { memoryMb: 256 } }), argv);
    const script = args[5] ?? "";
    const argvB64 = args[6] ?? "";
    // base64 round-trips exactly
    expect(JSON.parse(Buffer.from(argvB64, "base64").toString("utf8"))).toEqual(argv);
    // nothing hostile is spliced raw into PowerShell source
    expect(script).not.toContain("calc");
    expect(script).not.toContain("Get-ChildItem");
    expect(script).toContain("Quote-WinArg");
    expect(script).toContain("CreateProcessW");
    expect(script).toContain("AssignProcessToJobObject");
    // scratchDir and cwd go through base64 args too, never interpolated raw
    expect(args[7]).toBeDefined();
    expect(args[8]).toBeDefined();
  });

  it.skipIf(process.platform !== "win32")("actually parses and runs a process suspended-then-assigned on Windows", () => {
    const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.exit(42)"]);
    const res = spawnSync(cmd.file, cmd.args, { encoding: "utf8", timeout: 15_000 });
    expect(res.status, res.stderr).toBe(42);
  });
});
