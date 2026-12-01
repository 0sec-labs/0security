import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChildRegistry, installChildCleanup, PARENT_PID_ENV, processAlive, spawnOwned, stopTree, watchParent } from "./child-lifecycle.js";

const posix = process.platform !== "win32";
const dirs: string[] = [];
const live: number[] = [];
afterEach(() => {
  for (const pid of live.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake console: it starts two fake workers that run until killed, writes every pid to a file, and ignores nothing. */
function fakeConsole(): { script: string; pids: () => number[] } {
  const dir = mkdtempSync(join(tmpdir(), "child-lifecycle-"));
  dirs.push(dir);
  const pidFile = join(dir, "pids");
  const script = join(dir, "console.mjs");
  writeFileSync(script, `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");
for (let i = 0; i < 2; i++) {
  const worker = spawn(process.execPath, ["-e", "require('fs').appendFileSync(process.argv[1], process.pid + '\\\\n'); setInterval(() => {}, 1000)", ${JSON.stringify(pidFile)}], { stdio: "ignore" });
  worker.unref();
}
setInterval(() => {}, 1000);
`);
  return { script, pids: () => { try { return readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).map(Number); } catch { return []; } } };
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise(resolve => setTimeout(resolve, 25)); }
}

describe.skipIf(!posix)("the scan owns its children", () => {
  it("stops the console and every worker below it with one signal to the group", async () => {
    const fake = fakeConsole();
    const registry = new ChildRegistry();
    const child = spawnOwned(process.execPath, [fake.script], { stdio: "ignore" }, registry);
    await until(() => fake.pids().length === 3);
    const pids = fake.pids();
    live.push(...pids);
    expect(pids.every(processAlive)).toBe(true);
    expect(registry.size).toBe(1);
    stopTree(child, 500);
    await until(() => pids.every(pid => !processAlive(pid)));
    await until(() => registry.size === 0);
  });

  it("passes the child the pid of the process that started it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "child-lifecycle-"));
    dirs.push(dir);
    const out = join(dir, "env");
    const registry = new ChildRegistry();
    const child = spawnOwned(process.execPath, ["-e", `require('fs').writeFileSync(${JSON.stringify(out)}, process.env.${PARENT_PID_ENV})`], { stdio: "ignore" }, registry);
    await new Promise(resolve => child.once("exit", resolve));
    expect(readFileSync(out, "utf8")).toBe(String(process.pid));
  });

  it("forwards SIGINT and SIGTERM to every group, then exits with 130 or 143", async () => {
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      const fake = fakeConsole();
      const registry = new ChildRegistry();
      spawnOwned(process.execPath, [fake.script], { stdio: "ignore" }, registry);
      await until(() => fake.pids().length === 3);
      const pids = fake.pids();
      live.push(...pids);
      const handlers = new Map<string, () => void>();
      const exit = vi.fn();
      const dispose = installChildCleanup({ proc: { on: (name: string, fn: () => void) => { handlers.set(name, fn); return process; }, off: () => process, once: () => process } as never, exit, registry, graceMs: 2000 });
      handlers.get(signal)!();
      await until(() => exit.mock.calls.length > 0);
      expect(exit).toHaveBeenCalledWith(code);
      await until(() => pids.every(pid => !processAlive(pid)));
      dispose();
    }
  });

  it("kills a child that ignores SIGTERM once the grace period is over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "child-lifecycle-"));
    dirs.push(dir);
    const pidFile = join(dir, "pid");
    const registry = new ChildRegistry();
    spawnOwned(process.execPath, ["-e", `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`], { stdio: "ignore" }, registry);
    await until(() => { try { return readFileSync(pidFile, "utf8").length > 0; } catch { return false; } });
    const pid = Number(readFileSync(pidFile, "utf8"));
    live.push(pid);
    const handlers = new Map<string, () => void>();
    const exit = vi.fn();
    installChildCleanup({ proc: { on: (name: string, fn: () => void) => { handlers.set(name, fn); return process; }, off: () => process, once: () => process } as never, exit, registry, graceMs: 300 });
    handlers.get("SIGTERM")!();
    await until(() => exit.mock.calls.length > 0);
    await until(() => !processAlive(pid));
  });

  it("is not blocked by a child that already exited", () => {
    const registry = new ChildRegistry();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    registry.add(child);
    return new Promise<void>(resolve => child.once("exit", () => { registry.killAll("SIGTERM"); resolve(); }));
  });
});

describe("orphan detection", () => {
  const harness = () => {
    let tick: (() => void) | undefined;
    const cleared = vi.fn();
    return { timers: { set: (fn: () => void) => { tick = fn; return 1; }, clear: cleared }, tick: () => tick?.(), cleared };
  };

  it("calls onOrphan once when the parent is gone, and not before", () => {
    const h = harness();
    let alive = true;
    const onOrphan = vi.fn();
    watchParent({ parentPid: 4242, isAlive: () => alive, onOrphan, timers: h.timers });
    h.tick();
    expect(onOrphan).not.toHaveBeenCalled();
    alive = false;
    h.tick();
    h.tick();
    expect(onOrphan).toHaveBeenCalledTimes(1);
    expect(h.cleared).toHaveBeenCalled();
  });

  it("also treats a changed parent pid as the parent being gone", () => {
    const h = harness();
    let parent = 4242;
    const onOrphan = vi.fn();
    watchParent({ parentPid: 4242, isAlive: () => true, currentParent: () => parent, onOrphan, timers: h.timers });
    h.tick();
    expect(onOrphan).not.toHaveBeenCalled();
    parent = 1;
    h.tick();
    expect(onOrphan).toHaveBeenCalledTimes(1);
  });

  it("stops watching when asked", () => {
    const h = harness();
    const onOrphan = vi.fn();
    const stop = watchParent({ parentPid: 1234, isAlive: () => false, onOrphan, timers: h.timers });
    stop();
    h.tick();
    expect(onOrphan).not.toHaveBeenCalled();
  });

  it("sees a real dead parent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "child-lifecycle-"));
    dirs.push(dir);
    const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20)"], { stdio: "ignore" });
    const pid = parent.pid!;
    await new Promise(resolve => parent.once("exit", resolve));
    const onOrphan = vi.fn();
    const stop = watchParent({ parentPid: pid, onOrphan, intervalMs: 20 });
    await until(() => onOrphan.mock.calls.length > 0);
    stop();
  });
});
