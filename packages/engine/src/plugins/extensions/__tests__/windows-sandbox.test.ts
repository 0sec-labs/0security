import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectSandbox, planSandbox, sandboxedCommand, type DetectHost } from "../../../sandbox/backend.js";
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
  if (!/[\s"]/.test(a)) { return a }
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
  it("detects powershell.exe from SystemRoot only and never from PATH", () => {
    const okHost: DetectHost = {
      platform: "win32",
      pathEnv: "C:\\EvilPath",
      exists: f => f.toLowerCase() === "c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe",
      probe: () => ({ ok: true, detail: "works" }),
    };
    const status = detectSandbox(okHost, { SystemRoot: "C:\\Windows" });
    expect(status.backend).toBe("windows");
    expect(status.windows?.usable).toBe(true);
    expect(status.windows?.path).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");

    const pathOnlyHost: DetectHost = {
      platform: "win32",
      pathEnv: "C:\\EvilPath",
      exists: f => f.toLowerCase() === "c:\\evilpath\\powershell.exe",
      probe: () => ({ ok: true, detail: "works" }),
    };
    const rejected = detectSandbox(pathOnlyHost, { SystemRoot: "C:\\Windows" });
    expect(rejected.backend).toBeNull();
    expect(rejected.windows?.present).toBe(false);
    expect(rejected.reason).toMatch(/Windows/);
  });

  it("refuses ZERO_SANDBOX=require unconditionally on Windows and surfaces escape hatches for gateway-only egress", () => {
    const winStatus = detectSandbox({
      platform: "win32",
      pathEnv: "",
      exists: f => f.toLowerCase() === "c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe",
      probe: () => ({ ok: true, detail: "works" }),
    }, { SystemRoot: "C:\\Windows" });

    const reqNetTrue = planSandbox(
      { argv: [process.execPath, "index.js"], env: {}, workspace: os.tmpdir(), extensionDir: os.tmpdir(), interpreters: [], label: "ext", decl: { network: true, process: false, programs: [], interpreters: [], readPaths: [], writePaths: [], homeVisible: false } },
      { env: { ZERO_SANDBOX: "require" }, status: winStatus },
    );
    expect(reqNetTrue.kind).toBe("refused");
    if (reqNetTrue.kind === "refused") expect(reqNetTrue.error).toContain("ZERO_SANDBOX=require");

    const gatewayDefault = planSandbox(
      { argv: [process.execPath, "index.js"], env: {}, workspace: os.tmpdir(), extensionDir: os.tmpdir(), interpreters: [], label: "ext", decl: { network: true, process: false, programs: [], interpreters: [], readPaths: [], writePaths: [], homeVisible: false } },
      { env: {}, status: winStatus, agentRun: true },
    );
    expect(gatewayDefault.kind).toBe("refused");
    if (gatewayDefault.kind === "refused") {
      expect(gatewayDefault.error).toContain("Windows Job Object");
      expect(gatewayDefault.error).toContain("ZERO_EGRESS_ALLOW");
      expect(gatewayDefault.error).toContain("ZERO_EGRESS_DEFAULT=off");
      expect(gatewayDefault.error).not.toContain("()");
    }

    const autoNetFalse = planSandbox(
      { argv: [process.execPath, "index.js"], env: {}, workspace: os.tmpdir(), extensionDir: os.tmpdir(), interpreters: [], label: "ext", decl: { network: false, process: false, programs: [], interpreters: [], readPaths: [], writePaths: [], homeVisible: false } },
      { env: { ZERO_SANDBOX: "auto", ZERO_SANDBOX_NODE_PERMISSION: "off" }, status: winStatus },
    );
    expect(autoNetFalse.kind).toBe("sandboxed");
    if (autoNetFalse.kind === "sandboxed") {
      expect(autoNetFalse.status).toContain("no network or fs ACLs");
    }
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
    expect(quoteWinArg(`a\\b"`)).toBe(`"a\\b\\""`);
    expect(quoteWinArg(`\\"`)).toBe(`"\\\\\\""`);
  });

  it("quotes percent-VAR-env expansions so they are not expanded", () => {
    expect(quoteWinArg("%TEMP%")).toBe("%TEMP%");
    expect(quoteWinArg(`%USERPROFILE%\\foo`)).toBe(`%USERPROFILE%\\foo`);
  });

  it("quotes newlines, dollar-parens, and backticks so PowerShell does not interpret them", () => {
    expect(quoteWinArg(`a\nb`)).toBe(`"a\nb"`);
    expect(quoteWinArg(`$(Get-ChildItem)`)).toBe(`$(Get-ChildItem)`);
    expect(quoteWinArg("`echo x`")).toBe('"`echo x`"');
  });

  it("handles very long arguments", () => {
    const long = "x".repeat(10000);
    const q = quoteWinArg(long);
    expect(q).toBe(long);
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

  it("inherits stdio handles via STARTF_USESTDHANDLES so the child pipes stdin/stdout/stderr", () => {
    const args = windowsSandboxArgs(makePolicy(), ["node", "-e", "console.log('hi')"]);
    const script = args[5] ?? "";
    expect(script).toContain("0x100");
    expect(script).toContain("GetStdHandle(-10)");
    expect(script).toContain("GetStdHandle(-11)");
    expect(script).toContain("GetStdHandle(-12)");
    expect(script).toContain("dwFlags = 0x100");
  });

  it("passes cwd as a base64 argument and uses it as lpCurrentDirectory in CreateProcessW", () => {
    const cwd = "C:\\\\Users\\\\operator\\\\extension";
    const args = windowsSandboxArgs(makePolicy(), ["node", "index.js"], { cwd });
    const script = args[5] ?? "";
    const cwdB64 = args[8] ?? "";
    expect(Buffer.from(cwdB64, "base64").toString("utf8")).toBe(cwd);
    expect(script).toContain("$cwd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($args[2]))");
    expect(script).toContain("$cwd, [ref]$si, [ref]$pi)");
  });

  it.skipIf(process.platform !== "win32")("actually parses and runs a process suspended-then-assigned on Windows", () => {
    const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.exit(42)"]);
    const res = spawnSync(cmd.file, cmd.args, { encoding: "utf8", timeout: 15_000 });
    expect(res.status, res.stderr).toBe(42);
  });

  it.skipIf(process.platform !== "win32")("stdio pipe: child inherits stdin/stdout/stderr from the PowerShell host", () => {
    const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(0, 'utf8'))"]);
    const res = spawnSync(cmd.file, cmd.args, { encoding: "utf8", input: "stdio-piped", timeout: 15_000 });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe("stdio-piped");
  });

  it.skipIf(process.platform !== "win32")("cwd: child starts in the declared working directory", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "0-win-cwd-"));
    try {
      const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.stdout.write(process.cwd())"], cwd);
      const res = spawnSync(cmd.file, cmd.args, { encoding: "utf8", timeout: 15_000 });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe(cwd);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("real PowerShell Quote-WinArg preserves adversarial arguments verbatim", () => {
    const adversarial = [
      'plain',
      'with spaces',
      'a"b"c',
      'foo\\"bar',
      'a\\b"',
      '\\"',
      '%TEMP%',
      '%USERPROFILE%\\foo',
      'line1\nline2',
      '`echo x`',
      '$(Get-ChildItem)',
      'x'.repeat(5000),
    ];
    const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...adversarial]);
    const res = spawnSync(cmd.file, cmd.args, { encoding: "utf8", timeout: 20_000 });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(adversarial);
  });
});
