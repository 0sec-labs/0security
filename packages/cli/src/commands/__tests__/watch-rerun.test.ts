import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultWatchDeps, watchAndRerun, type WatchDeps } from "../watch-rerun.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

/** Fake folders, timers and signals, so every step is driven by hand. */
function fakes() {
  const dirs = new Map<string, (file: string | null) => void>(); const closed: string[] = [];
  const timers = new Map<number, () => void>(); let next = 0;
  const signals = new Map<string, () => void>(); const err: string[] = []; let clears = 0;
  const deps: WatchDeps = {
    err: t => err.push(t), clear: () => { clears += 1; }, now: () => new Date("2026-01-01T00:00:00Z"),
    proc: { on: (s, h) => { signals.set(s, h); }, off: s => { signals.delete(s); } },
    watchDir: (dir, cb) => { dirs.set(vkey(dir), cb); return { close: () => { closed.push(vkey(dir)); dirs.delete(vkey(dir)); } }; },
    setTimer: fn => { next += 1; timers.set(next, fn); return next; }, clearTimer: h => { timers.delete(h as number); },
  };
  const fire = () => { const all = [...timers.values()]; timers.clear(); for (const fn of all) fn(); };
  return { deps, dirs, closed, timers, signals, err, fire, clears: () => clears };
}
const tick = () => new Promise(r => setTimeout(r, 0));

describe("watchAndRerun", () => {
  it("runs once, re-runs once for a burst of changes, ignores other files and stops cleanly on Ctrl-C", async () => {
    const f = fakes(); let runs = 0;
    const done = watchAndRerun({ files: () => ["/w/redteam.yaml", "/w/data/rows.csv"], run: async () => { runs += 1; return 0; } }, f.deps);
    await tick();
    expect(runs).toBe(1);
    expect([...f.dirs.keys()].sort()).toEqual(["/w", "/w/data"]);
    expect(f.err.join("")).toContain("Watching 2 files");
    f.dirs.get("/w")!("notes.txt");
    expect(f.timers.size).toBe(0);
    f.dirs.get("/w")!("redteam.yaml"); f.dirs.get("/w")!("redteam.yaml"); f.dirs.get("/w/data")!("rows.csv");
    expect(f.timers.size).toBe(1);
    f.fire(); await tick();
    expect(runs).toBe(2);
    expect(f.clears()).toBe(1);
    f.signals.get("SIGINT")!();
    expect(await done).toBe(0);
    expect(f.dirs.size).toBe(0);
    expect(f.signals.size).toBe(0);
    expect(f.err.join("")).toContain("[watch] stopped.");
  });

  it("queues exactly one more run for changes during a run", async () => {
    const f = fakes(); let runs = 0; let release: () => void = () => undefined;
    const done = watchAndRerun({ files: () => ["/w/c.yaml"], run: () => { runs += 1; return runs === 2 ? new Promise<number>(r => { release = () => r(1); }) : Promise.resolve(0); } }, f.deps);
    await tick();
    f.dirs.get("/w")!("c.yaml"); f.fire(); await tick();
    expect(runs).toBe(2);
    f.dirs.get("/w")!("c.yaml"); f.fire(); f.dirs.get("/w")!("c.yaml"); f.fire(); await tick();
    expect(runs).toBe(2);
    release(); await tick();
    f.fire(); await tick();
    expect(runs).toBe(3);
    f.signals.get("SIGTERM")!();
    expect(await done).toBe(0);
  });

  it("reports a failed run and keeps watching, so fixing the config triggers a run", async () => {
    const f = fakes(); let runs = 0;
    const done = watchAndRerun({ files: () => ["/w/c.yaml"], run: async () => { runs += 1; if (runs === 1) throw new Error("c.yaml: bad\u001b[2J"); return 0; } }, f.deps);
    await tick();
    expect(f.err.join("")).toContain("error: c.yaml: bad[2J");
    expect(f.err.join("")).not.toContain("\u001b");
    f.dirs.get("/w")!("c.yaml"); f.fire(); await tick();
    expect(runs).toBe(2);
    f.signals.get("SIGINT")!(); await done;
  });
});

describe("watchAndRerun on the real file system", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });
  it("re-runs once when the config is edited", async () => {
    dir = mkdtempSync(join(tmpdir(), "watch-rerun-"));
    const config = join(dir, "redteam.yaml");
    writeFileSync(config, "a: 1\n");
    let runs = 0; const err: string[] = []; const handlers = new Map<string, () => void>();
    const deps: WatchDeps = { ...defaultWatchDeps, err: t => err.push(t), clear: () => {}, proc: { on: (s, h) => { handlers.set(s, h); }, off: s => { handlers.delete(s); } } };
    const done = watchAndRerun({ files: () => [config], run: async () => { runs += 1; return 0; }, debounceMs: 150 }, deps);
    const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 30)); };
    await until(() => runs === 1 && err.join("").includes("Watching"));
    writeFileSync(config, "a: 2\n");
    await until(() => runs >= 2);
    await new Promise(r => setTimeout(r, 400));
    expect(runs).toBe(2);
    handlers.get("SIGINT")!();
    expect(await done).toBe(0);
  });
});
