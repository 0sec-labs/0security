import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectSandbox, planSandbox, sandboxedCommand, type DetectHost } from "../../../sandbox/backend.js";
import { windowsSandboxArgs, WINDOWS_MAX_COMMAND_LINE, WINDOWS_QUOTER_SCRIPT } from "../../../sandbox/windows.js";
import { describeSandbox, type ResolvedSandbox } from "../../../sandbox/policy.js";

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

/** Parse a command line the way CommandLineToArgvW does (for argv elements after the program name rules are the same). */
function parseWinCommandLine(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " ") i++;
    if (i >= line.length) break;
    let arg = "";
    let inQuotes = false;
    while (i < line.length && (inQuotes || line[i] !== " ")) {
      let bs = 0;
      while (line[i] === "\\") { bs++; i++; }
      if (line[i] === '"') {
        arg += "\\".repeat(Math.floor(bs / 2));
        if (bs % 2 === 1) { arg += '"'; i++; }
        else if (inQuotes && line[i + 1] === '"') { arg += '"'; i += 2; }
        else { inQuotes = !inQuotes; i++; }
      } else {
        arg += "\\".repeat(bs);
        if (i < line.length) { arg += line[i]; i++; }
      }
    }
    out.push(arg);
  }
  return out;
}

/** Cold Windows runners compile the C# (Add-Type) on every launch, so give live runs a generous budget. */
const LIVE_TIMEOUT_MS = 90_000;

/** Run a sandboxed command; on a null exit status (timeout/signal) the message carries the evidence. */
function runLive(cmd: { file: string; args: string[] }, input?: string) {
  const t0 = Date.now();
  const res = spawnSync(cmd.file, cmd.args, { encoding: "utf8", timeout: LIVE_TIMEOUT_MS, input });
  const ms = Date.now() - t0;
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const detail = `status=${res.status} signal=${res.signal} timedOut=${timedOut} error=${res.error?.message ?? ""} elapsedMs=${ms}\nstderr=${res.stderr}\nstdout=${res.stdout}`;
  console.log(`[windows-sandbox live] elapsedMs=${ms}`);
  return { res, detail };
}

function findPwsh(): string | null {
  for (const exe of ["pwsh", "powershell"]) {
    const r = spawnSync(exe, ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
    if (!r.error && r.status === 0) return exe;
  }
  return null;
}
const pwsh = findPwsh();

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
      expect(autoNetFalse.status).toContain("WARNING: network:false is NOT enforced");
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

  it("embeds the exported PowerShell quoter verbatim in the generated script", () => {
    const script = windowsSandboxArgs(makePolicy(), ["node", "index.js"])[5] ?? "";
    expect(script).toContain(WINDOWS_QUOTER_SCRIPT.join("\n"));
    // The routine must quote on whitespace and double quotes, double backslashes before a quote, and the trailing run.
    const quoter = WINDOWS_QUOTER_SCRIPT.join("\n");
    expect(quoter).toContain("-notmatch '[\\s\"]'");
    expect(quoter).toContain("$bs * 2 + 1");
    expect(quoter).toContain("$bs * 2)");
    expect(script).toContain("$cmdLine = ($argv | ForEach-Object { Quote-WinArg $_ }) -join ' '");
  });

  it.skipIf(!pwsh)("the real PowerShell quoter round-trips adversarial arguments through CommandLineToArgvW parsing", () => {
    const adversarial = ["plain", "with spaces", 'a"b"c', 'foo\\"bar', 'a\\b"', '\\"', "trailing\\ ", "%TEMP%", "line1\nline2", "`echo x`", "$(Get-ChildItem)", "x".repeat(5000), ""];
    const b64 = Buffer.from(JSON.stringify(adversarial), "utf8").toString("base64");
    const script = [...WINDOWS_QUOTER_SCRIPT, "$a = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "')))", "[Console]::Out.Write((ConvertTo-Json -Compress @($a | ForEach-Object { Quote-WinArg $_ })))"].join("\n");
    const res = spawnSync(pwsh!, ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 30_000 });
    expect(res.status, res.stderr).toBe(0);
    const quoted = JSON.parse(res.stdout) as string[];
    expect(parseWinCommandLine(quoted.join(" "))).toEqual(adversarial);
  }, LIVE_TIMEOUT_MS + 30_000);

  it("refuses a command line over the CreateProcess-safe limit instead of failing obscurely", () => {
    const huge = ["node", "-e", "x".repeat(WINDOWS_MAX_COMMAND_LINE)];
    expect(() => windowsSandboxArgs(makePolicy(), huge)).toThrow(/over the 30000 limit/);

    const winStatus = detectSandbox({
      platform: "win32",
      pathEnv: "",
      exists: f => f.toLowerCase() === "c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe",
      probe: () => ({ ok: true, detail: "works" }),
    }, { SystemRoot: "C:\\Windows" });
    const plan = planSandbox(
      { argv: [process.execPath, "-e", "x".repeat(WINDOWS_MAX_COMMAND_LINE)], env: {}, workspace: os.tmpdir(), extensionDir: os.tmpdir(), interpreters: [], label: "ext", decl: { network: false, process: false, programs: [], interpreters: [], readPaths: [], writePaths: [], homeVisible: false } },
      { env: { ZERO_SANDBOX: "auto", ZERO_SANDBOX_NODE_PERMISSION: "off" }, status: winStatus },
    );
    expect(plan.kind).toBe("refused");
    if (plan.kind === "refused") expect(plan.error).toContain("30000");
  });

  it("warns that network:false is not enforced in auto mode on Windows, and stays quiet when network is declared on", () => {
    expect(describeSandbox("windows", makePolicy({ network: false }))).toContain("WARNING: network:false is NOT enforced");
    expect(describeSandbox("windows", makePolicy({ network: true }))).not.toContain("WARNING");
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
    const { res, detail } = runLive(cmd);
    expect(res.status, detail).toBe(42);
  }, LIVE_TIMEOUT_MS + 30_000);

  it.skipIf(process.platform !== "win32")("stdio pipe: child inherits stdin/stdout/stderr from the PowerShell host", () => {
    const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(0, 'utf8'))"]);
    const { res, detail } = runLive(cmd, "stdio-piped");
    expect(res.status, detail).toBe(0);
    expect(res.stdout).toBe("stdio-piped");
  }, LIVE_TIMEOUT_MS + 30_000);

  it.skipIf(process.platform !== "win32")("cwd: child starts in the declared working directory", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "0-win-cwd-"));
    try {
      const cmd = sandboxedCommand("windows", makePolicy(), [process.execPath, "-e", "process.stdout.write(process.cwd())"], cwd);
      const { res, detail } = runLive(cmd);
      expect(res.status, detail).toBe(0);
      expect(res.stdout).toBe(cwd);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, LIVE_TIMEOUT_MS + 30_000);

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
    const { res, detail } = runLive(cmd);
    expect(res.status, detail).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(adversarial);
  }, LIVE_TIMEOUT_MS + 30_000);
});
