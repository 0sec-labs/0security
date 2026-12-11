import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChildRegistry, groupAlive, installChildCleanup, killTree, PARENT_PID_ENV, processAlive, spawnOwned, stopTree, taskkillTree, watchParent } from "./child-lifecycle.js";

const posix = process.platform !== "win32";
const dirs: string[] = [];
const live: number[] = [];
const fakeProc = (handlers: Map<string, () => void>) => ({ on: (name: string, fn: () => void) => { handlers.set(name, fn); return process; }, off: () => process, once: () => process }) as never;
afterEach(() => {
  for (const pid of live.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Mode = "plain" | "leader-exits-on-term" | "workers-ignore-term";
/**
 * A fake console: it starts two fake workers that run until killed and writes every pid to a file.
 * plain: everything dies on SIGTERM. leader-exits-on-term: the leader exits at once on SIGTERM while its workers ignore
 * SIGTERM. workers-ignore-term: only the workers ignore SIGTERM.
 */
function fakeConsole(mode: Mode = "plain"): { script: string; pids: () => number[] } {
  const dir = mkdtempSync(join(tmpdir(), "child-lifecycle-"));
  dirs.push(dir);
  const pidFile = join(dir, "pids");
  const script = join(dir, "console.mjs");
  const ignore = mode !== "plain";
  writeFileSync(script, `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");
for (let i = 0; i < 2; i++) {
  const worker = spawn(process.execPath, ["-e", ${JSON.stringify(`${ignore ? "process.on('SIGTERM', () => {});" : ""}require('fs').appendFileSync(process.argv[1], process.pid + '\\n'); setInterval(() => {}, 1000)`)}, ${JSON.stringify(pidFile)}], { stdio: "ignore" });
  worker.unref();
}
${mode === "leader-exits-on-term" ? "process.on('SIGTERM', () => process.exit(0));" : ""}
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
    const registry = new ChildRegistry(500);
    const child = spawnOwned(process.execPath, [fake.script], { stdio: "ignore" }, registry);
    await until(() => fake.pids().length === 3);
    const pids = fake.pids();
    live.push(...pids);
    expect(pids.every(processAlive)).toBe(true);
    expect(registry.size).toBe(1);
    stopTree(child, registry);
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
      const registry = new ChildRegistry(500);
      spawnOwned(process.execPath, [fake.script], { stdio: "ignore" }, registry);
      await until(() => fake.pids().length === 3);
      const pids = fake.pids();
      live.push(...pids);
      const handlers = new Map<string, () => void>();
      const exit = vi.fn();
      const dispose = installChildCleanup({ proc: fakeProc(handlers), exit, registry });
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
    const registry = new ChildRegistry(300);
    spawnOwned(process.execPath, ["-e", `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`], { stdio: "ignore" }, registry);
    await until(() => { try { return readFileSync(pidFile, "utf8").length > 0; } catch { return false; } });
    const pid = Number(readFileSync(pidFile, "utf8"));
    live.push(pid);
    const handlers = new Map<string, () => void>();
    const exit = vi.fn();
    installChildCleanup({ proc: fakeProc(handlers), exit, registry });
    handlers.get("SIGTERM")!();
    await until(() => exit.mock.calls.length > 0);
    await until(() => !processAlive(pid));
  });

  it("waits for a worker that ignores SIGTERM after the leader exited, SIGKILLs its group after the grace period, and only then exits", async () => {
    const fake = fakeConsole("leader-exits-on-term");
    const registry = new ChildRegistry(600);
    const leader = spawnOwned(process.execPath, [fake.script], { stdio: "ignore" }, registry);
    await until(() => fake.pids().length === 3);
    const pids = fake.pids();
    live.push(...pids);
    const workers = pids.slice(1);
    const handlers = new Map<string, () => void>();
    let exitedAt = 0;
    const exit = vi.fn(() => { exitedAt = Date.now(); });
    installChildCleanup({ proc: fakeProc(handlers), exit, registry, hardCapMs: 8000 });
    const started = Date.now();
    handlers.get("SIGTERM")!();
    await new Promise(resolve => leader.once("exit", resolve));
    // The leader is gone, the workers ignore SIGTERM: the scan must not have exited and the group is still tracked.
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(exit).not.toHaveBeenCalled();
    expect(workers.every(processAlive)).toBe(true);
    expect(groupAlive(pids[0]!)).toBe(true);
    await until(() => exit.mock.calls.length > 0);
    expect(exitedAt - started).toBeGreaterThanOrEqual(500);
    expect(workers.every(pid => !processAlive(pid))).toBe(true);
    expect(registry.size).toBe(0);
  });

  it("kills the workers when the leader dies on its own while they keep running", async () => {
    const fake = fakeConsole("workers-ignore-term");
    const registry = new ChildRegistry(400);
    spawnOwned(process.execPath, [fake.script], { stdio: "ignore" }, registry);
    await until(() => fake.pids().length === 3);
    const pids = fake.pids();
    live.push(...pids);
    process.kill(pids[0]!, "SIGKILL");
    await until(() => pids.slice(1).every(pid => !processAlive(pid)));
    await until(() => registry.size === 0);
  });

  it("exits at once when the group is already empty, or nothing is tracked", async () => {
    const handlers = new Map<string, () => void>();
    const none = vi.fn();
    installChildCleanup({ proc: fakeProc(handlers), exit: none, registry: new ChildRegistry(100) });
    handlers.get("SIGINT")!();
    expect(none).toHaveBeenCalledWith(130);
    const registry = new ChildRegistry(100);
    const quick = spawnOwned(process.execPath, ["-e", ""], { stdio: "ignore" }, registry);
    await new Promise(resolve => quick.once("exit", resolve));
    await until(() => registry.size === 0);
    const gone = vi.fn();
    const more = new Map<string, () => void>();
    installChildCleanup({ proc: fakeProc(more), exit: gone, registry });
    more.get("SIGHUP")!();
    expect(gone).toHaveBeenCalledWith(129);
  });

  it("handles repeated signals without a second wait or a hang, and exits once", async () => {
    const fake = fakeConsole("workers-ignore-term");
    const registry = new ChildRegistry(5000);
    spawnOwned(process.execPath, [fake.script], { stdio: "ignore" }, registry);
    await until(() => fake.pids().length === 3);
    const pids = fake.pids();
    live.push(...pids);
    const handlers = new Map<string, () => void>();
    const exit = vi.fn();
    installChildCleanup({ proc: fakeProc(handlers), exit, registry, hardCapMs: 8000 });
    handlers.get("SIGTERM")!();
    handlers.get("SIGTERM")!();
    handlers.get("SIGINT")!();
    handlers.get("SIGINT")!();
    // The second signal escalates to SIGKILL once, long before the 5 s grace period.
    await until(() => exit.mock.calls.length > 0, 3000);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(pids.every(pid => !processAlive(pid))).toBe(true);
  });

  it("after the hard cap kills what is left, names the leftover groups in a log line and exits", async () => {
    const stuck = { size: 1, pids: () => [4242], terminateAll: vi.fn(), killAll: vi.fn() } as unknown as ChildRegistry;
    const handlers = new Map<string, () => void>();
    const exit = vi.fn();
    const log = vi.fn();
    installChildCleanup({ proc: fakeProc(handlers), exit, registry: stuck, hardCapMs: 120, log });
    handlers.get("SIGTERM")!();
    await until(() => exit.mock.calls.length > 0, 3000);
    expect(exit).toHaveBeenCalledWith(143);
    expect(log.mock.calls[0]![0]).toMatch(/group 4242.*SIGKILL/);
    expect((stuck as unknown as { killAll: ReturnType<typeof vi.fn> }).killAll).toHaveBeenCalledWith("SIGKILL");
  });

  it("is not blocked by a child that already exited", () => {
    const registry = new ChildRegistry();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    registry.add(child);
    return new Promise<void>(resolve => child.once("exit", () => { registry.killAll("SIGTERM"); resolve(); }));
  });
});

describe("tree kill on Windows", () => {
  it("runs taskkill /T /F for any signal and falls back to the child when it fails", () => {
    const runs: string[][] = []; const kills: string[] = [];
    const child = { pid: 42, kill: (signal?: NodeJS.Signals | number) => { kills.push(String(signal)); return true; } };
    killTree(child, "SIGTERM", "win32", pid => taskkillTree(pid, args => { runs.push(args); return 0; }));
    expect(runs).toEqual([["/pid", "42", "/T", "/F"]]);
    expect(kills).toEqual([]);
    killTree(child, "SIGKILL", "win32", () => false);
    expect(kills).toEqual(["SIGKILL"]);
    expect(taskkillTree(42, () => { throw new Error("no taskkill"); })).toBe(false);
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
