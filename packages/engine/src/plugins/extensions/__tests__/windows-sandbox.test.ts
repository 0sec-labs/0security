import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { detectSandbox, planSandbox, sandboxedCommand, type DetectHost } from "../../../sandbox/backend.js";
import { appContainerGrants, windowsJournalDir, windowsProbeArgs, windowsSandboxArgs, windowsSystemFolders, WINDOWS_MAX_COMMAND_LINE, WINDOWS_QUOTER_SCRIPT } from "../../../sandbox/windows.js";
import { readJournal, staleJournals, sweepStaleAppContainers, windowsSweepArgs } from "../../../sandbox/windows-sweep.js";
import { describeSandbox, type ResolvedSandbox } from "../../../sandbox/policy.js";

/** A policy over fresh, small folders: the AppContainer launcher grants its SID on them, so never point it at the whole temp folder. */
function makePolicy(overrides: Partial<ResolvedSandbox> = {}): ResolvedSandbox {
  const extensionDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "0-win-ext-")));
  const scratchDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "0-win-scratch-")));
  return {
    extensionDir,
    scratchDir,
    workspace: null,
    readPaths: [],
    writePaths: [],
    network: false,
    allowHosts: null,
    process: false,
    programs: [],
    execAllow: [process.execPath],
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

describe("windows stale AppContainer sweep", () => {
  const journal = (n: string): string => `0security.sb.${n.repeat(32)}.json`;

  it("hands only the journals of launchers that are gone to PowerShell", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "0-sweep-"));
    try {
      for (const f of [journal("a"), journal("b"), "notes.txt", "0security.sb.nothex.json"]) fs.writeFileSync(path.join(dir, f), JSON.stringify(["C:\\ext", "C:\\scratch"]));
      const calls: Array<{ file: string; args: string[] }> = [];
      const run = ((file: string, args: string[]) => { calls.push({ file, args }); return { status: 0, stderr: "boom" }; }) as unknown as typeof spawnSync;
      const gone = (f: string): boolean => path.basename(f) === journal("a");
      expect(staleJournals(dir, gone)).toEqual([path.join(dir, journal("a"))]);
      expect(sweepStaleAppContainers({ journalDir: dir, powershell: "powershell.exe", isReleased: gone, run })).toEqual({ handed: 1, exitCode: 0, stderr: "boom" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.file).toBe("powershell.exe");
      // The paths travel inside an object: Windows PowerShell 5.1 does not unroll a top-level JSON array.
      expect(JSON.parse(Buffer.from(calls[0]?.args[6] ?? "", "base64").toString("utf8"))).toEqual({ items: [{ journal: path.join(dir, journal("a")), paths: ["C:\\ext", "C:\\scratch"] }] });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("starts nothing when no launcher left a journal, or the folder does not exist", () => {
    const run = (() => { throw new Error("must not start PowerShell"); }) as unknown as typeof spawnSync;
    expect(sweepStaleAppContainers({ journalDir: path.join(os.tmpdir(), "0-sweep-missing"), powershell: "powershell.exe", run }).handed).toBe(0);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "0-sweep-"));
    try {
      fs.writeFileSync(path.join(dir, journal("c")), "[]");
      expect(sweepStaleAppContainers({ journalDir: dir, powershell: "powershell.exe", isReleased: () => false, run }).handed).toBe(0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("reads the paths of a journal, and none from a journal that is empty or damaged", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "0-sweep-"));
    try {
      const write = (name: string, text: string): string => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
      expect(readJournal(write("ok.json", '["C:\\\\a","C:\\\\b"]'))).toEqual(["C:\\a", "C:\\b"]);
      expect(readJournal(write("empty.json", ""))).toEqual([]);
      expect(readJournal(write("cut.json", '["C:\\\\a'))).toEqual([]);
      expect(readJournal(write("object.json", '{"a":1}'))).toEqual([]);
      expect(readJournal(path.join(dir, "missing.json"))).toEqual([]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(!pwsh)("the launcher, sweep and probe scripts parse as PowerShell", () => {
    const launcher = windowsSandboxArgs(makePolicy({ network: true, limits: { cpuSeconds: 5, memoryMb: 64 } }), ["node", "index.js"])[5] ?? "";
    for (const script of [launcher, windowsSweepArgs([{ journal: "C:\\j\\x.json", paths: ["C:\\a"] }])[5] ?? "", windowsProbeArgs()[5] ?? ""]) {
      const parse = "$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$t,[ref]$e);$e|ForEach-Object{$_.Message};exit $e.Count";
      const res = spawnSync(pwsh!, ["-NoProfile", "-Command", parse], { input: script, encoding: "utf8" });
      expect(res.stdout, res.stderr).toBe("");
      expect(res.status).toBe(0);
    }
  });
});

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

  it("allows ZERO_SANDBOX=require on Windows now that files and network are enforced, and refuses a host allowlist", () => {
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
    expect(reqNetTrue.kind).toBe("sandboxed");
    if (reqNetTrue.kind === "sandboxed") { expect(reqNetTrue.status).toContain("AppContainer"); reqNetTrue.cleanup(); }

    const gatewayDefault = planSandbox(
      { argv: [process.execPath, "index.js"], env: {}, workspace: os.tmpdir(), extensionDir: os.tmpdir(), interpreters: [], label: "ext", decl: { network: true, process: false, programs: [], interpreters: [], readPaths: [], writePaths: [], homeVisible: false } },
      { env: {}, status: winStatus, agentRun: true },
    );
    expect(gatewayDefault.kind).toBe("refused");
    if (gatewayDefault.kind === "refused") {
      expect(gatewayDefault.error).toContain("Windows AppContainer only supports network on or off");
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
      expect(autoNetFalse.status).toContain("AppContainer + Job Object, network off");
      expect(autoNetFalse.status).not.toContain("WARNING");
    }
  });

  it("refuses with the reason when an AppContainer profile cannot be created", () => {
    const probes: Array<{ args: string[]; timeoutMs?: number }> = [];
    const host: DetectHost = {
      platform: "win32",
      pathEnv: "",
      exists: f => f.toLowerCase().endsWith("powershell.exe"),
      probe: (_file, args, timeoutMs) => { probes.push({ args, timeoutMs }); return { ok: false, detail: "Cannot add type. Definition of new types is not supported in this language mode." }; },
    };
    const status = detectSandbox(host, { SystemRoot: "C:\\Windows" });
    expect(status.backend).toBeNull();
    expect(status.reason).toContain("cannot run an AppContainer sandbox");
    expect(status.reason).toContain("language mode");
    expect(probes).toHaveLength(1);
    expect(probes[0]?.args.join(" ")).toContain("[ZeroProfile]::Create");
    expect(probes[0]?.timeoutMs).toBeGreaterThan(4000);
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

  it("describes the enforced network state instead of warning", () => {
    expect(describeSandbox("windows", makePolicy({ network: false }))).toContain("network off");
    expect(describeSandbox("windows", makePolicy({ network: true }))).toContain("network ON (no loopback)");
  });

  it("grants the AppContainer only the extension folder, declared paths, scratch and program folders", () => {
    const policy = makePolicy({
      extensionDir: "C:\\ext", scratchDir: "C:\\tmp\\scratch", readPaths: ["C:\\ext\\data"], writePaths: ["C:\\ext\\out"], home: "C:\\Users\\op",
      execAllow: ["C:\\tools\\node\\node.exe", "C:\\Windows\\System32\\cmd.exe", "C:\\Program Files\\nodejs\\node.exe", "C:\\Program Files (x86)\\Tool\\tool.exe", "C:\\ProgramData\\chocolatey\\node.exe", "C:\\Users\\op\\node.exe", "D:\\node.exe", "/usr/bin/env"],
    });
    const systemFolders = windowsSystemFolders({ SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", ProgramData: "C:\\ProgramData" });
    expect(appContainerGrants(policy, systemFolders)).toEqual([
      { path: "C:\\ext", access: "read", required: true },
      { path: "C:\\ext\\data", access: "read", required: true },
      { path: "C:\\tmp\\scratch", access: "write", required: true },
      { path: "C:\\ext\\out", access: "write", required: true },
      { path: "C:\\tools\\node", access: "read", required: false },
      // The home folder and a drive root are never granted whole: only the program file.
      { path: "C:\\Users\\op\\node.exe", access: "read", required: false },
      { path: "D:\\node.exe", access: "read", required: false },
    ]);
  });

  it("never edits an ACL under a system folder for a program it found itself, but still honours a declared path there", () => {
    const folders = windowsSystemFolders({});
    expect(folders).toEqual(["C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData"]);
    const declared = makePolicy({ extensionDir: "C:\\ext", scratchDir: "C:\\tmp\\scratch", readPaths: ["C:\\ProgramData\\chocolatey"], execAllow: ["C:\\ProgramData\\chocolatey\\node.exe"] });
    expect(appContainerGrants(declared, folders).map(g => g.path)).toEqual(["C:\\ext", "C:\\ProgramData\\chocolatey", "C:\\tmp\\scratch"]);
  });

  it("names the journal folder under LOCALAPPDATA", () => {
    expect(windowsJournalDir({ LOCALAPPDATA: "C:\\Users\\op\\AppData\\Local" })).toBe("C:\\Users\\op\\AppData\\Local\\0security\\appcontainers");
  });

  it("edits ACLs only under the mutex, holds a locked journal for the run and points the launcher's own TEMP and TMP at scratch", () => {
    const args = windowsSandboxArgs(makePolicy(), ["node", "index.js"], { journalDir: "C:\\j" });
    const script = args[5] ?? "";
    const at = (needle: string): number => { const i = script.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    expect(at("$lock = Enter-AclLock")).toBeLessThan(at("$acl.AddAccessRule"));
    expect(at("$acl.AddAccessRule")).toBeLessThan(at("Exit-AclLock $lock"));
    expect(at("Enter-AclLock")).toBeLessThan(at("Remove-SidGrant $p $sidObj"));
    expect(at("[System.IO.FileShare]::None")).toBeLessThan(at("[ZeroJob]::CreateContainer"));
    expect(at("if ($clean) { Remove-Item")).toBeGreaterThan(at("DeleteAppContainerProfile($name)"));
    expect(script).toContain("$env:TEMP = $scratch");
    expect(script).toContain("$env:TMP = $scratch");
    expect(Buffer.from(args[10] ?? "", "base64").toString("utf8")).toBe("C:\\j");
  });

  it("passes the grants as base64 JSON in $args[3] and turns the network capability on only when declared", () => {
    const off = windowsSandboxArgs(makePolicy({ network: false }), ["node", "index.js"]);
    const on = windowsSandboxArgs(makePolicy({ network: true }), ["node", "index.js"]);
    expect(off[5]).toContain("$network = $false");
    expect(on[5]).toContain("$network = $true");
    expect(off[5]).toContain("CreateAppContainerProfile");
    expect(off[5]).toContain("DeleteAppContainerProfile");
    expect(JSON.parse(Buffer.from(off[9] ?? "", "base64").toString("utf8"))[0]).toMatchObject({ access: "read", required: true });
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
    expect(script).toContain("StartInContainer($sbCmd, $cwd, $sid, $network, [ref]$si, [ref]$pi)");
  });

  it.skipIf(process.platform !== "win32")("actually parses and runs a process suspended-then-assigned on Windows", () => {
    const policy = makePolicy();
    const cmd = sandboxedCommand("windows", policy, [process.execPath, "-e", "process.exit(42)"], policy.extensionDir);
    const { res, detail } = runLive(cmd);
    expect(res.status, detail).toBe(42);
  }, LIVE_TIMEOUT_MS + 30_000);

  it.skipIf(process.platform !== "win32")("stdio pipe: child inherits stdin/stdout/stderr from the PowerShell host", () => {
    const policy = makePolicy();
    const cmd = sandboxedCommand("windows", policy, [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(0, 'utf8'))"], policy.extensionDir);
    const { res, detail } = runLive(cmd, "stdio-piped");
    expect(res.status, detail).toBe(0);
    expect(res.stdout).toBe("stdio-piped");
  }, LIVE_TIMEOUT_MS + 30_000);

  it.skipIf(process.platform !== "win32")("cwd: child starts in the declared working directory", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "0-win-cwd-"));
    try {
      const cmd = sandboxedCommand("windows", makePolicy({ extensionDir: fs.realpathSync(cwd) }), [process.execPath, "-e", "process.stdout.write(process.cwd())"], cwd);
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
    const policy = makePolicy();
    const cmd = sandboxedCommand("windows", policy, [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...adversarial], policy.extensionDir);
    const { res, detail } = runLive(cmd);
    expect(res.status, detail).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(adversarial);
  }, LIVE_TIMEOUT_MS + 30_000);
});

/**
 * Issue #962: the real launcher on a Windows runner, through planSandbox, with node's own --permission layer off so
 * every denial below comes from the AppContainer. Each probe prints one JSON line the test reads.
 */
describe.skipIf(process.platform !== "win32")("windows AppContainer isolation (live)", () => {
  const probe = (code: string) => `const fs=require('node:fs');const r={};try{${code}}catch(e){r.error=e.code||String(e)}process.stdout.write(JSON.stringify(r))`;

  function planProbe(opts: { network?: boolean; writePaths?: string[]; code: string; ext: string; node?: string }) {
    const plan = planSandbox(
      { argv: [opts.node ?? process.execPath, "-e", opts.code], env: { ...process.env } as Record<string, string>, workspace: null, extensionDir: opts.ext, interpreters: [], label: "live probe", cwd: opts.ext,
        decl: { network: opts.network ?? false, process: false, programs: [], readPaths: [], writePaths: opts.writePaths ?? [] } },
      { env: { ZERO_SANDBOX: "require", ZERO_SANDBOX_NODE_PERMISSION: "off", SystemRoot: process.env.SystemRoot } },
    );
    if (plan.kind !== "sandboxed") throw new Error(`expected a sandboxed plan, got ${JSON.stringify(plan)}`);
    return plan;
  }

  function runPlanned(opts: { network?: boolean; writePaths?: string[]; code: string; ext: string; node?: string }) {
    const plan = planProbe(opts);
    try {
      const t0 = Date.now();
      const res = spawnSync(plan.file, plan.args, { cwd: plan.cwd, env: plan.env, encoding: "utf8", timeout: LIVE_TIMEOUT_MS });
      const detail = `status=${res.status} elapsedMs=${Date.now() - t0}\nstderr=${res.stderr}\nstdout=${res.stdout}`;
      console.log(`[windows-appcontainer live] ${plan.status} ${detail.split("\n")[0]}`);
      expect(res.status, detail).toBe(0);
      return { out: JSON.parse(res.stdout) as Record<string, unknown>, status: plan.status, scratch: plan.env.TMPDIR ?? "" };
    } finally { plan.cleanup(); }
  }

  const SID = /S-1-15-2-/;
  const aclOf = (dir: string): string => spawnSync("icacls", [dir, "/T"], { encoding: "utf8" }).stdout;
  const journalDir = windowsJournalDir();
  const journals = (): string[] => (fs.existsSync(journalDir) ? fs.readdirSync(journalDir).filter(n => n.endsWith(".json")) : []);
  const profileExists = (name: string): boolean =>
    spawnSync("reg", ["query", "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings", "/s", "/f", name, "/d"], { encoding: "utf8" }).status === 0;
  const waitFor = async (what: string, ok: () => boolean, ms = 60_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 500)); }
  };
  /** Start the planned host and resolve when it exits. */
  function startPlanned(plan: ReturnType<typeof planProbe>) {
    const host = spawn(plan.file, plan.args, { cwd: plan.cwd, env: plan.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    host.stdout.on("data", d => { stdout += d; });
    host.stderr.on("data", d => { stderr += d; });
    const exited = new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => host.once("exit", status => resolve({ status, stdout, stderr })));
    return { host, exited };
  }

  const dirs: string[] = [];
  const fresh = (prefix: string): string => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); dirs.push(d); return d; };
  // A child Windows is still tearing down can hold its cwd (an extension folder) open for a moment, so retry the removal.
  afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); });

  it("plans the AppContainer backend under ZERO_SANDBOX=require", () => {
    const ext = fresh("0-ac-ext-");
    const { status } = runPlanned({ ext, code: probe("r.ok=1") });
    expect(status).toContain("AppContainer + Job Object, network off");
  }, LIVE_TIMEOUT_MS + 30_000);

  it("reads its own folder but not a sibling folder the user can read", () => {
    const ext = fresh("0-ac-ext-");
    fs.writeFileSync(path.join(ext, "own.txt"), "own");
    const secretDir = fresh("0-ac-secret-");
    const secret = path.join(secretDir, "secret.txt");
    fs.writeFileSync(secret, "top secret");
    const own = runPlanned({ ext, code: probe(`r.read=fs.readFileSync(${JSON.stringify(path.join(ext, "own.txt"))},'utf8')`) });
    expect(own.out).toEqual({ read: "own" });
    const denied = runPlanned({ ext, code: probe(`r.read=fs.readFileSync(${JSON.stringify(secret)},'utf8')`) });
    expect(denied.out.read).toBeUndefined();
    expect(denied.out.error).toMatch(/EPERM|EACCES/);
    // The user's home is not readable either.
    const home = runPlanned({ ext, code: probe(`r.list=fs.readdirSync(${JSON.stringify(os.homedir())})`) });
    expect(home.out.error).toMatch(/EPERM|EACCES/);
  }, 3 * LIVE_TIMEOUT_MS + 30_000);

  it("writes to scratch and a declared write path, but not next to them", () => {
    const ext = fresh("0-ac-ext-");
    fs.mkdirSync(path.join(ext, "out"));
    const outside = fresh("0-ac-outside-");
    const target = path.join(outside, "escaped.txt");
    const res = runPlanned({ ext, writePaths: ["out"], code: probe([
      "const os=require('node:os'),p=require('node:path');",
      "r.tmp=os.tmpdir();fs.writeFileSync(p.join(os.tmpdir(),'t.txt'),'t');r.tmpWrite=fs.readFileSync(p.join(os.tmpdir(),'t.txt'),'utf8');",
      "r.tmpdirEnv=process.env.TMPDIR;fs.writeFileSync(p.join(process.env.TMPDIR,'s.txt'),'s');r.scratch=fs.readFileSync(p.join(process.env.TMPDIR,'s.txt'),'utf8');",
      `fs.writeFileSync(${JSON.stringify(path.join(ext, "out", "o.txt"))},'o');r.declared=1;`,
      `try{fs.writeFileSync(${JSON.stringify(target)},'x');r.escaped=1}catch(e){r.outside=e.code}`,
      `try{fs.writeFileSync(${JSON.stringify(path.join(ext, "own-write.txt"))},'x');r.extWrite=1}catch(e){r.extWriteDenied=e.code}`,
    ].join("")) });
    expect(res.out).toMatchObject({ scratch: "s", tmpWrite: "t", declared: 1 });
    // TMPDIR still names the scratch folder: the child sees the planned value unchanged. Compare the text, since runPlanned has
    // already removed the scratch folder, so it can no longer be resolved to a real path.
    expect(String(res.out.tmpdirEnv).toLowerCase()).toBe(res.scratch.toLowerCase());
    // Windows replaces TEMP and TMP of an AppContainer process with the profile's own temp folder, so os.tmpdir() is not the scratch folder.
    // That folder belongs to the profile and is deleted with it when the run ends.
    const tmp = String(res.out.tmp);
    const packages = path.join(fs.realpathSync.native(process.env.LOCALAPPDATA ?? ""), "Packages");
    expect(tmp.toLowerCase()).toMatch(/\\packages\\0security\.sb\.[0-9a-f]{32}\\ac\\temp$/);
    expect(tmp.toLowerCase().startsWith(`${packages.toLowerCase()}\\`)).toBe(true);
    expect(fs.existsSync(path.dirname(path.dirname(tmp)))).toBe(false);
    expect(res.out.escaped).toBeUndefined();
    expect(String(res.out.outside)).toMatch(/EPERM|EACCES/);
    expect(String(res.out.extWriteDenied)).toMatch(/EPERM|EACCES/);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(path.join(ext, "out", "o.txt"), "utf8")).toBe("o");
  }, LIVE_TIMEOUT_MS + 30_000);

  it("removes its ACL grants when the run ends", () => {
    const ext = fresh("0-ac-ext-");
    runPlanned({ ext, code: probe("r.ok=1") });
    const acl = spawnSync("icacls", [ext], { encoding: "utf8" });
    expect(acl.status, acl.stderr).toBe(0);
    expect(acl.stdout).not.toMatch(/S-1-15-2-/);
  }, LIVE_TIMEOUT_MS + 30_000);

  // 1.1.1.1:443 by address, so DNS is not part of the check. The network: true run is the control that proves the
  // runner has a route out, so a refusal under network: false comes from the sandbox.
  const connectTo = (host: string, port: number): string => `const r={};const s=require('node:net').connect({host:'${host}',port:${port},timeout:8000});`
    + "const done=()=>process.stdout.write(JSON.stringify(r));"
    + "s.on('connect',()=>{r.connected=1;s.destroy();done()});s.on('timeout',()=>{r.error='ETIMEDOUT';s.destroy();done()});s.on('error',e=>{r.error=e.code||String(e);done()});";
  const connect = connectTo("1.1.1.1", 443);

  it("cannot open an outbound connection with network: false, and can with network: true", () => {
    const ext = fresh("0-ac-ext-");
    expect(runPlanned({ ext, network: true, code: connect }).out).toEqual({ connected: 1 });
    const off = runPlanned({ ext, network: false, code: connect }).out;
    expect(off.connected).toBeUndefined();
    expect(off.error).toBeTruthy();
  }, 2 * LIVE_TIMEOUT_MS + 30_000);

  it("keeps loopback closed with network: true", async () => {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const code = connectTo("127.0.0.1", (server.address() as net.AddressInfo).port);
      // The listen backlog completes the handshake without accept(), so a plain process connects while the event loop is blocked.
      const control = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", timeout: 30_000 });
      expect(JSON.parse(control.stdout)).toEqual({ connected: 1 });
      const sandboxed = runPlanned({ ext: fresh("0-ac-ext-"), network: true, code }).out;
      expect(sandboxed.connected).toBeUndefined();
      expect(sandboxed.error).toBeTruthy();
    } finally { server.close(); }
  }, 2 * LIVE_TIMEOUT_MS + 30_000);

  it("runs a Node install outside the system folders and removes the grant on its folder", () => {
    const nodeDir = fresh("0-ac-node-");
    const node = path.join(nodeDir, "node.exe");
    fs.copyFileSync(process.execPath, node);
    const res = runPlanned({ ext: fresh("0-ac-ext-"), node, code: probe("r.ok=1") });
    expect(res.out).toEqual({ ok: 1 });
    expect(aclOf(nodeDir)).not.toMatch(SID);
  }, LIVE_TIMEOUT_MS + 30_000);

  it("leaves a clean ACL after concurrent runs on one folder", async () => {
    const ext = fresh("0-ac-ext-");
    const before = new Set(journals());
    const slow = probe("r.ok=1;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,3000)");
    const plans = [1, 2, 3].map(() => planProbe({ ext, code: slow }));
    const results = await Promise.all(plans.map(p => startPlanned(p).exited));
    for (const r of results) expect(r, JSON.stringify(r)).toMatchObject({ status: 0, stdout: '{"ok":1}' });
    for (const p of plans) p.cleanup();
    expect(aclOf(ext)).not.toMatch(SID);
    expect(journals().filter(n => !before.has(n))).toEqual([]);
  }, 3 * LIVE_TIMEOUT_MS + 30_000);

  it("removes the SID, the profile and the journal when the host is killed mid-run", async () => {
    const ext = fresh("0-ac-ext-");
    fs.mkdirSync(path.join(ext, "out"));
    const pidFile = path.join(ext, "out", "pid.txt");
    const before = new Set(journals());
    const plan = planProbe({ ext, writePaths: ["out"], code: probe(`fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,600000)`) });
    const { host, exited } = startPlanned(plan);
    await waitFor("the grant on the extension folder", () => SID.test(aclOf(ext)));
    await waitFor("the sandboxed child to start", () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").length > 0);
    const childPid = Number(fs.readFileSync(pidFile, "utf8"));
    const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const created = journals().filter(n => !before.has(n));
    expect(created).toHaveLength(1);
    const name = created[0]!.replace(/\.json$/, "");
    expect(profileExists(name)).toBe(true);
    // Where the run's Job Object and the child stand, for the failure message below.
    const jobState = (): string => {
      const cs = [
        "using System; using System.Runtime.InteropServices;",
        "public static class ZJ {",
        "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr OpenJobObjectW(uint a, bool i, string n);",
        "  [DllImport(\"kernel32.dll\", SetLastError = true)] public static extern IntPtr OpenProcess(uint a, bool i, uint pid);",
        "  [DllImport(\"kernel32.dll\", SetLastError = true)] public static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);",
        "  public static string State(string name, uint pid) {",
        "    IntPtr job = OpenJobObjectW(4, false, \"Local\\\\\" + name);",
        "    string s = job == IntPtr.Zero ? \"job not openable (error \" + Marshal.GetLastWin32Error() + \")\" : \"job open\";",
        "    IntPtr p = OpenProcess(0x1000, false, pid);",
        "    if (p == IntPtr.Zero) { return s + \", child not openable (error \" + Marshal.GetLastWin32Error() + \")\"; }",
        "    bool any; IsProcessInJob(p, IntPtr.Zero, out any);",
        "    s += \", child in some job: \" + any;",
        "    if (job != IntPtr.Zero) { bool ours; IsProcessInJob(p, job, out ours); s += \", child in the run's job: \" + ours; }",
        "    return s;",
        "  }",
        "}",
      ].join("\n");
      const script = `Add-Type -TypeDefinition @'\n${cs}\n'@\n[ZJ]::State('${name}', ${childPid})`;
      const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
      return (res.stdout.trim() || res.stderr.trim()).replace(/\s+/g, " ");
    };
    const beforeKill = jobState();
    host.kill();
    await exited;
    const afterKill = `${jobState()}, child ${alive(childPid) ? "running" : "ended"}`;
    console.log(`[windows-appcontainer live] killed host: before the kill ${beforeKill}; after the kill ${afterKill}`);
    // What a timeout or abort leaves: the launcher's own cleanup never ran.
    expect(SID.test(aclOf(ext))).toBe(true);
    // The parent's cleanup finishes it, as the next run's startup sweep would. The sweep is also run here directly, with its stderr
    // captured, so a failure names what is left and what PowerShell said.
    plan.cleanup();
    const sweeps: string[] = [];
    const left = (): string[] => [
      ...(SID.test(aclOf(ext)) ? ["the SID on the extension folder"] : []),
      ...(profileExists(name) ? ["the AppContainer profile"] : []),
      ...(journals().includes(created[0]!) ? ["the journal"] : []),
    ];
    const end = Date.now() + 90_000;
    while (left().length > 0 && Date.now() < end) {
      const res = sweepStaleAppContainers({ journalDir, powershell: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") });
      sweeps.push(`handed=${res.handed} exit=${res.exitCode} stderr=${res.stderr.trim() || "(empty)"}`);
      await new Promise(r => setTimeout(r, 1000));
    }
    expect(left(), `still present after the sweep\n${sweeps.join("\n")}`).toEqual([]);
    // The Job Object is kill-on-close, and the sweep also ends a job that is still open: no sandboxed process outlives the cleanup.
    const state = `before the kill: ${beforeKill}; after the kill: ${afterKill}\n${sweeps.join("\n")}`;
    await waitFor(`the sandboxed child (pid ${childPid}) to end; ${state}`, () => !alive(childPid), 15_000);
  }, 3 * LIVE_TIMEOUT_MS + 30_000);
});
