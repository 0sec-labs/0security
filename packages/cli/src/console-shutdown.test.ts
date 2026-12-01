/**
 * Every way an owned console can end must stop its workers, including a worker that ignores SIGTERM, and the console
 * must not be gone before they are. The fake console runs the real module (node strips the types), starts workers that
 * ignore SIGTERM in its own process group, and ends in the way each test names.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shutdownSync, installConsoleShutdown, processAlive } from "./child-lifecycle.js";

const posix = process.platform !== "win32";
const strips = Boolean((process.features as { typescript?: unknown }).typescript);
const MODULE = pathToFileURL(join(import.meta.dirname, "child-lifecycle.ts")).href;
const dirs: string[] = [];
const live: number[] = [];
afterEach(() => {
  for (const pid of live.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise(resolve => setTimeout(resolve, 25)); }
}

describe("shutdownSync", () => {
  const fake = () => {
    let clock = 0;
    const sent: string[] = [];
    return { sent, now: () => clock, sleep: (ms: number) => { clock += ms; }, tick: (ms: number) => { clock += ms; } };
  };

  it("does nothing when nothing is running", () => {
    const f = fake();
    const signal = vi.fn();
    shutdownSync({ signal, left: () => [], graceMs: 3000, hardCapMs: 10_000, now: f.now, sleep: f.sleep });
    expect(signal).not.toHaveBeenCalled();
  });

  it("sends SIGTERM, waits for the grace period, then SIGKILL, and returns once everything is gone", () => {
    const f = fake();
    const signals: Array<[string, number]> = [];
    let alive = ["11", "12"];
    shutdownSync({ signal: sig => { signals.push([sig, f.now()]); if (sig === "SIGKILL") alive = []; }, left: () => alive, graceMs: 3000, hardCapMs: 10_000, now: f.now, sleep: f.sleep });
    expect(signals[0]).toEqual(["SIGTERM", 0]);
    const kill = signals.find(([sig]) => sig === "SIGKILL")!;
    expect(kill[1]).toBeGreaterThanOrEqual(3000);
    expect(kill[1]).toBeLessThan(3100);
    expect(alive).toEqual([]);
  });

  it("returns early when the group empties on SIGTERM, with no SIGKILL", () => {
    const f = fake();
    const signal = vi.fn((sig: string) => { if (sig === "SIGTERM") alive = []; });
    let alive = ["5"];
    shutdownSync({ signal, left: () => alive, graceMs: 3000, hardCapMs: 10_000, now: f.now, sleep: f.sleep });
    expect(signal.mock.calls.map(call => call[0])).toEqual(["SIGTERM"]);
  });

  it("gives up at the hard cap, kills again, logs the leftover ids and returns", () => {
    const f = fake();
    const log = vi.fn();
    const signal = vi.fn();
    shutdownSync({ signal, left: () => ["77", "78"], graceMs: 1000, hardCapMs: 4000, now: f.now, sleep: f.sleep, log });
    expect(f.now()).toBeGreaterThanOrEqual(4000);
    expect(log).toHaveBeenCalledWith("exiting with processes still running: 77, 78; they were sent SIGKILL");
    expect(signal).toHaveBeenLastCalledWith("SIGKILL");
  });
});

describe("installConsoleShutdown", () => {
  it("does nothing without an owner, or when this process does not lead its group", () => {
    const on = vi.fn();
    expect(installConsoleShutdown({}, { on, pid: 1, exit: vi.fn() as never })).toBeUndefined();
    expect(on).not.toHaveBeenCalled();
  });
});

type Path = "normal end" | "error" | "signal" | "hangup" | "orphan (parent SIGKILL)";

describe.skipIf(!posix || !strips)("an owned console stops SIGTERM-ignoring workers on every exit path", () => {
  /** Starts the fake console detached (its own group) from a plain parent and returns the pids. */
  async function run(path: Path): Promise<{ consolePid: number; workers: number[]; parent: ReturnType<typeof spawn> }> {
    const dir = mkdtempSync(join(tmpdir(), "console-shutdown-"));
    dirs.push(dir);
    const pidFile = join(dir, "pids");
    const consoleJs = join(dir, "console.mjs");
    const parentJs = join(dir, "parent.mjs");
    const how: Record<Path, string> = {
      "normal end": "setTimeout(() => process.exit(0), 700);",
      error: "setTimeout(() => { throw new Error('boom'); }, 700);",
      signal: "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);",
      hangup: "setInterval(() => {}, 1000);",
      "orphan (parent SIGKILL)": "setInterval(() => {}, 1000);",
    };
    writeFileSync(consoleJs, `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const { installConsoleShutdown, exitWhenOrphaned } = await import(${JSON.stringify(MODULE)});
installConsoleShutdown();
exitWhenOrphaned();
appendFileSync(${JSON.stringify(pidFile)}, "console " + process.pid + "\\n");
for (let i = 0; i < 2; i++) {
  const worker = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('fs').appendFileSync(process.argv[1], 'worker ' + process.pid + '\\\\n'); setInterval(() => {}, 1000)", ${JSON.stringify(pidFile)}], { stdio: "ignore" });
  worker.unref();
}
${how[path]}
`);
    // The parent plays the scan: it starts the console detached with its own pid in the environment, as spawnOwned does.
    writeFileSync(parentJs, `
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(consoleJs)}], { detached: true, stdio: "ignore", env: { ...process.env, ZERO_PARENT_PID: String(process.pid), ZERO_SHUTDOWN_GRACE_MS: "400", ZERO_SHUTDOWN_CAP_MS: "6000", ZERO_ORPHAN_POLL_MS: "100" } }).unref();
setInterval(() => {}, 1000);
`);
    const parent = spawn(process.execPath, [parentJs], { stdio: "ignore" });
    live.push(parent.pid!);
    const rows = (): string[] => { try { return readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
    await until(() => rows().length === 3);
    const consolePid = Number(rows().find(row => row.startsWith("console"))!.split(" ")[1]);
    const workers = rows().filter(row => row.startsWith("worker")).map(row => Number(row.split(" ")[1]));
    live.push(consolePid, ...workers);
    return { consolePid, workers, parent };
  }

  /** The console is gone, and at that moment no worker may still be running. */
  async function expectCleanEnd(consolePid: number, workers: number[]): Promise<void> {
    await until(() => !processAlive(consolePid));
    expect(workers.map(processAlive)).toEqual([false, false]);
  }

  it("normal end", async () => {
    const { consolePid, workers } = await run("normal end");
    await expectCleanEnd(consolePid, workers);
  });

  it("an uncaught exception", async () => {
    const { consolePid, workers } = await run("error");
    await expectCleanEnd(consolePid, workers);
  });

  it("a signal handled by process.exit (the console's own shutdown)", async () => {
    const { consolePid, workers } = await run("signal");
    process.kill(consolePid, "SIGTERM");
    await expectCleanEnd(consolePid, workers);
  });

  it("a hangup", async () => {
    const { consolePid, workers } = await run("hangup");
    process.kill(consolePid, "SIGHUP");
    await expectCleanEnd(consolePid, workers);
  });

  it("the parent killed with SIGKILL: the console sees the orphan and still kills the group", async () => {
    const { consolePid, workers, parent } = await run("orphan (parent SIGKILL)");
    parent.kill("SIGKILL");
    await expectCleanEnd(consolePid, workers);
  });
});
