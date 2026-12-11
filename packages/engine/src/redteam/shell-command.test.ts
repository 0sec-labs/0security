import { describe, expect, it } from "vitest";
import { commandEnv, envEntry, killProcessTree, quoteShellArg, shellCommand } from "./shell-command.js";

describe("shellCommand", () => {
  it("runs /bin/sh -c on POSIX and ignores ZERO_SHELL there", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(shellCommand("echo hi | wc", { platform, env: { ZERO_SHELL: "/bin/zsh" } })).toEqual({ file: "/bin/sh", args: ["-c", "echo hi | wc"], windowsVerbatimArguments: false });
    }
  });

  it("runs cmd.exe /d /s /c with the command verbatim in one pair of quotes on Windows", () => {
    const command = 'node "C:\\My Tools\\fake.mjs" --flag "a b" & echo done';
    expect(shellCommand(command, { platform: "win32", env: {} })).toEqual({ file: "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], windowsVerbatimArguments: true });
    expect(shellCommand("dir", { platform: "win32", env: { ComSpec: "C:\\Windows\\system32\\cmd.exe" } }).file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(shellCommand("dir", { platform: "win32", env: { COMSPEC: "D:\\cmd.exe" } }).file).toBe("D:\\cmd.exe");
  });

  it("uses the shell ZERO_SHELL names on Windows", () => {
    expect(shellCommand("ls | wc -l", { platform: "win32", env: { ZERO_SHELL: "C:\\Program Files\\Git\\bin\\bash.exe" } })).toEqual({ file: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c", "ls | wc -l"], windowsVerbatimArguments: false });
    expect(shellCommand("Get-Date", { platform: "win32", env: { ZERO_SHELL: "pwsh" } })).toEqual({ file: "pwsh", args: ["-NoProfile", "-NonInteractive", "-Command", "Get-Date"], windowsVerbatimArguments: false });
    expect(shellCommand("Get-Date", { platform: "win32", env: { ZERO_SHELL: "powershell.exe" } }).args[0]).toBe("-NoProfile");
    expect(shellCommand("dir", { platform: "win32", env: { zero_shell: "C:\\Windows\\System32\\CMD.EXE" } })).toEqual({ file: "C:\\Windows\\System32\\CMD.EXE", args: ["/d", "/s", "/c", '"dir"'], windowsVerbatimArguments: true });
    expect(shellCommand("dir", { platform: "win32", env: { ZERO_SHELL: "  " } }).file).toBe("cmd.exe");
  });
});

describe("quoteShellArg", () => {
  it("quotes for the shell shellCommand picks", () => {
    expect(quoteShellArg("/tmp/it's/mcp.json", { platform: "linux" })).toBe(`'/tmp/it'\\''s/mcp.json'`);
    expect(quoteShellArg("C:\\Users\\A B\\mcp.json", { platform: "win32", env: {} })).toBe('"C:\\Users\\A B\\mcp.json"');
    expect(quoteShellArg("C:\\it's\\mcp.json", { platform: "win32", env: { ZERO_SHELL: "pwsh.exe" } })).toBe("'C:\\it''s\\mcp.json'");
    expect(quoteShellArg("C:/a b/mcp.json", { platform: "win32", env: { ZERO_SHELL: "bash" } })).toBe("'C:/a b/mcp.json'");
  });
});

describe("commandEnv", () => {
  it("keeps PATH and the named variables only, with the POSIX default when asked", () => {
    expect(commandEnv({ PATH: "/bin", HOME: "/h", KEY: "k", SystemRoot: "C:\\Windows" }, ["KEY", "MISSING"], { platform: "linux" })).toEqual({ PATH: "/bin", KEY: "k" });
    expect(commandEnv({}, [], { platform: "linux", defaultPath: true })).toEqual({ PATH: "/usr/bin:/bin" });
    expect(commandEnv({}, [], { platform: "linux" })).toEqual({});
    expect(commandEnv({ Path: "/x" }, [], { platform: "linux", defaultPath: true })).toEqual({ PATH: "/usr/bin:/bin" });
  });

  it("keeps the real key names on Windows and adds the variables a program needs to start", () => {
    const parent = { Path: "C:\\bin", SYSTEMROOT: "C:\\Windows", windir: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe", PATHEXT: ".EXE;.CMD", USERPROFILE: "C:\\Users\\a", Api_Key: "k" };
    expect(commandEnv(parent, ["API_KEY"], { platform: "win32", defaultPath: true })).toEqual({ Path: "C:\\bin", SYSTEMROOT: "C:\\Windows", windir: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe", PATHEXT: ".EXE;.CMD", Api_Key: "k" });
    expect(commandEnv({}, [], { platform: "win32", defaultPath: true })).toEqual({});
    expect(envEntry({ Path: "p" }, "PATH", "win32")).toEqual(["Path", "p"]);
    expect(envEntry({ Path: "p" }, "PATH", "darwin")).toBeUndefined();
  });
});

describe("killProcessTree", () => {
  it("signals the process group on POSIX", () => {
    const calls: Array<[number, NodeJS.Signals | 0]> = [];
    expect(killProcessTree(42, "SIGTERM", { platform: "linux", kill: (pid, signal) => { calls.push([pid, signal]); } })).toBe(true);
    expect(calls).toEqual([[-42, "SIGTERM"]]);
    expect(killProcessTree(42, "SIGKILL", { platform: "linux", kill: () => { throw new Error("ESRCH"); } })).toBe(false);
    expect(killProcessTree(undefined, "SIGKILL", { platform: "linux", kill: () => { throw new Error("not called"); } })).toBe(false);
  });

  it("runs taskkill /T /F for the tree on Windows, for any signal", () => {
    const calls: string[][] = [];
    expect(killProcessTree(42, "SIGTERM", { platform: "win32", taskkill: args => { calls.push(args); return 0; }, kill: () => { throw new Error("no groups on Windows"); } })).toBe(true);
    expect(calls).toEqual([["/pid", "42", "/T", "/F"]]);
    expect(killProcessTree(42, "SIGKILL", { platform: "win32", taskkill: () => 128 })).toBe(false);
  });
});
