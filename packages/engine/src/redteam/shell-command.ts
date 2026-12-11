/**
 * How a red-team target's command string is started and stopped, on every platform. POSIX: `/bin/sh -c command` in its own
 * process group, stopped with a signal to the group. Windows: `cmd.exe /d /s /c "command"` (what Node's `shell: true` does) or
 * the shell ZERO_SHELL names (bash from Git for Windows, pwsh), stopped with `taskkill /T /F`, which ends the whole tree.
 * Every spawn of a command, agent or stdio MCP target goes through here, so they behave the same.
 */
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";

export interface ShellLaunch { file: string; args: string[]; windowsVerbatimArguments: boolean }
export interface ShellOptions {
  platform?: NodeJS.Platform;
  /** Where ZERO_SHELL and ComSpec are read. Default: this process's environment. */
  env?: NodeJS.ProcessEnv;
}

const isWindows = (options: ShellOptions): boolean => (options.platform ?? process.platform) === "win32";

/** The value of `name` in `env`; on Windows names are case-insensitive (`Path`, `PATH`), so the real key is looked up. */
export function envEntry(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): [string, string] | undefined {
  const value = env[name];
  if (value !== undefined) return [name, value];
  if (platform !== "win32") return undefined;
  const upper = name.toUpperCase();
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === upper);
  return key !== undefined && env[key] !== undefined ? [key, env[key]!] : undefined;
}

type ShellKind = "cmd" | "pwsh" | "posix";
const shellKind = (file: string): ShellKind => {
  const name = win32.basename(file).toLowerCase().replace(/\.exe$/, "");
  return name === "cmd" ? "cmd" : name === "pwsh" || name === "powershell" ? "pwsh" : "posix";
};
const windowsShell = (options: ShellOptions): { file: string; kind: ShellKind } => {
  const env = options.env ?? process.env;
  const chosen = envEntry(env, "ZERO_SHELL", "win32")?.[1].trim();
  if (chosen) return { file: chosen, kind: shellKind(chosen) };
  return { file: envEntry(env, "ComSpec", "win32")?.[1] || "cmd.exe", kind: "cmd" };
};

/**
 * The program and arguments that run `command` through the platform's shell. cmd.exe gets the string verbatim inside one pair of
 * quotes: with /s it strips exactly those and runs the rest as typed (/d skips AutoRun). ZERO_SHELL is read on Windows only.
 */
export function shellCommand(command: string, options: ShellOptions = {}): ShellLaunch {
  if (!isWindows(options)) return { file: "/bin/sh", args: ["-c", command], windowsVerbatimArguments: false };
  const shell = windowsShell(options);
  if (shell.kind === "cmd") return { file: shell.file, args: ["/d", "/s", "/c", `"${command}"`], windowsVerbatimArguments: true };
  if (shell.kind === "pwsh") return { file: shell.file, args: ["-NoProfile", "-NonInteractive", "-Command", command], windowsVerbatimArguments: false };
  return { file: shell.file, args: ["-c", command], windowsVerbatimArguments: false };
}

/** Quotes one value (a file path) for the shell shellCommand picks. cmd.exe: double quotes (paths cannot contain one). */
export function quoteShellArg(value: string, options: ShellOptions = {}): string {
  const kind = isWindows(options) ? windowsShell(options).kind : "posix";
  if (kind === "cmd") return `"${value.replace(/"/g, "")}"`;
  if (kind === "pwsh") return `'${value.replace(/'/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Whether a target's shell is spawned detached as its own process group. Windows has no groups, and detached there opens a console. */
export const ownProcessGroup = (platform: NodeJS.Platform = process.platform): boolean => platform !== "win32";

/** Variables a Windows program needs to start at all (Winsock, PATH lookup, the shell itself); passed with their real key names. */
export const WINDOWS_BASE_ENV = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT"] as const;

/**
 * The minimal environment of a target command: PATH (`/usr/bin:/bin` when unset on POSIX, with `defaultPath`), on Windows the
 * WINDOWS_BASE_ENV variables, and the named variables that are set. Keys keep the parent's spelling (`Path` stays `Path`).
 */
export function commandEnv(parent: NodeJS.ProcessEnv, names: readonly string[], options: { platform?: NodeJS.Platform; defaultPath?: boolean } = {}): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const env: Record<string, string> = {};
  const path = envEntry(parent, "PATH", platform);
  if (path) env[path[0]] = path[1];
  else if (options.defaultPath && platform !== "win32") env["PATH"] = "/usr/bin:/bin";
  for (const name of [...(platform === "win32" ? WINDOWS_BASE_ENV : []), ...names]) {
    const entry = envEntry(parent, name, platform);
    if (entry) env[entry[0]] = entry[1];
  }
  return env;
}

export interface KillTreeDeps {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  taskkill?: (args: string[]) => number | null;
}
const runTaskkill = (args: string[]): number | null => spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true, timeout: 5_000 }).status;

/**
 * Stops a process and everything it started. POSIX: `signal` to the process group `pid` leads (spawned detached). Windows:
 * `taskkill /pid <pid> /T /F` for any signal (a console program cannot be asked to stop). False when nothing was signalled.
 */
export function killProcessTree(pid: number | undefined, signal: NodeJS.Signals, deps: KillTreeDeps = {}): boolean {
  if (typeof pid !== "number" || pid <= 1) return false;
  if ((deps.platform ?? process.platform) === "win32") {
    try { return (deps.taskkill ?? runTaskkill)(["/pid", String(pid), "/T", "/F"]) === 0; } catch { return false; }
  }
  try { (deps.kill ?? ((target, sig) => process.kill(target, sig)))(-pid, signal); return true; } catch { return false; }
}
