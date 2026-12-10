import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultBashFile, runBashWithWallclock } from "./exec-helpers.js";

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pids: number[] = [];
afterEach(() => { for (const pid of pids.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } });

it("selects absolute Git Bash paths and skips the Windows System32 launcher", () => {
  const gitBash = String.raw`C:\Program Files\Git\bin\bash.exe`;
  const customBash = String.raw`D:\Tools\Git\bin\bash.exe`;
  const env = { ProgramFiles: String.raw`C:\Program Files`, PATH: String.raw`relative;C:\Windows\System32\;D:\Tools\Git\bin` };
  expect(defaultBashFile("win32", env, path => path === gitBash || path === customBash)).toBe(gitBash);
  expect(defaultBashFile("win32", env, path => path === customBash)).toBe(customBash);
  expect(() => defaultBashFile("win32", env, path => /relative|System32/i.test(path))).toThrow("Git Bash is unavailable");
});

it("cancels its subprocess tree while leaving a neighboring process alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "0-child-tree-"));
  const pidFile = join(root, "descendant.pid");
  const wait = "setTimeout(() => {}, 30_000)";
  const parentScript = [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    'const child = spawn(process.execPath, ["-e", process.argv[1]], { stdio: "ignore", windowsHide: true });',
    'child.once("spawn", () => writeFileSync(process.argv[2], String(child.pid)));',
    wait,
  ].join("\n");
  const neighbor = spawn(process.execPath, ["-e", wait], { stdio: "ignore", windowsHide: true });
  const neighborClosed = once(neighbor, "close");
  const controller = new AbortController();
  const run = runBashWithWallclock("", {
    cwd: root, timeoutMs: 10_000, ceilingMs: 10_000, env: { ...process.env } as Record<string, string>,
    signal: controller.signal,
    spawn: { file: process.execPath, args: ["-e", parentScript, wait, pidFile] },
  });
  let descendant: number | undefined;
  try {
    await vi.waitFor(() => {
      descendant = Number(readFileSync(pidFile, "utf8"));
      expect(descendant).toBeGreaterThan(1);
      expect(alive(descendant)).toBe(true);
    }, { timeout: 5_000 });
    expect(alive(neighbor.pid!)).toBe(true);
    controller.abort();
    expect(await run).toEqual({ kind: "error", message: "bash tool cancelled by operator" });
    await vi.waitFor(() => expect(alive(descendant!)).toBe(false), { timeout: 5_000 });
    expect(alive(neighbor.pid!)).toBe(true);
  } finally {
    controller.abort();
    await run;
    if (descendant && alive(descendant)) { try { process.kill(descendant, "SIGKILL"); } catch { /* already gone */ } }
    neighbor.kill();
    await neighborClosed;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

describe.skipIf(process.platform === "win32")("bash background processes", () => {
  it("returns at once for a nohup, redirected process that then survives the call and can be killed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "0-bg-"));
    const log = join(dir, "x.log");
    try {
      const started = Date.now();
      const outcome = await runBashWithWallclock(`nohup sh -c 'echo ready; sleep 30' > ${log} 2>&1 & echo $!`, { timeoutMs: 10_000, ceilingMs: 10_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      expect(outcome.kind).toBe("exit");
      expect(Date.now() - started).toBeLessThan(5_000);
      const pid = Number((outcome as { combined: string }).combined.trim().split(/\s+/).pop());
      expect(pid).toBeGreaterThan(1);
      pids.push(pid);
      expect(alive(pid)).toBe(true);
      for (let i = 0; i < 50 && !(existsSync(log) && readFileSync(log, "utf8").includes("ready")); i++) await new Promise(r => setTimeout(r, 100));
      expect(readFileSync(log, "utf8")).toContain("ready");
      const stopped = await runBashWithWallclock(`kill ${pid}`, { timeoutMs: 5_000, ceilingMs: 5_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      expect(stopped.kind).toBe("exit");
      for (let i = 0; i < 50 && alive(pid); i++) await new Promise(r => setTimeout(r, 100));
      expect(alive(pid)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

});
