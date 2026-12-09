import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runScan, type ScanDeps } from "../scan.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "scan-rounds-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

/** `routes` Express files with one route each, and one helper no matcher hits. */
function app(routes: number): string {
  const dir = temp();
  mkdirSync(join(dir, "routes"));
  for (let i = 0; i < routes; i++) writeFileSync(join(dir, "routes", `r${i}.js`), `app.get('/r${i}', (req, res) => res.send('${i}'));\n`);
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "util.js"), "exports.noop = () => {};\n");
  return dir;
}

const storedReport = { target: "", scanDepth: "default", startedAt: "", completedAt: "", durationMs: 0, summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings: [], warnings: [] };

/**
 * `opens(thread, followUps)` lists the files the thread has opened after it was sent that many follow-ups.
 * The windowed status poll (a `window` query) carries no tool calls, like the real console; the full snapshot carries all.
 */
function harness(opens: (thread: number, followUps: number) => string[], how: (thread: number) => "ok" | "failed" = () => "ok", cost = 0.01) {
  const err: string[] = [];
  const out: string[] = [];
  const messages: Array<{ thread: number; text: string }> = [];
  const followUps = new Map<number, number>();
  let counter = 0;
  const client = {
    request: vi.fn(async (method: string, path: string, body?: { text?: string }) => {
      if (method === "POST" && path === "/api/console/sessions") return { session: { id: `t${++counter}` } };
      const n = Number(/sessions\/t(\d+)/.exec(path)?.[1]);
      if (method === "POST" && path.endsWith("/messages")) {
        messages.push({ thread: n, text: String(body?.text) });
        if (/^You did not open/.test(String(body?.text))) followUps.set(n, (followUps.get(n) ?? 0) + 1);
        return {};
      }
      if (method === "GET") {
        const windowed = path.includes("window=");
        const failed = how(n) === "failed";
        const files = opens(n, followUps.get(n) ?? 0);
        const calls = windowed ? [] : files.map(file => ({ type: "tool_use", name: "bash", input: { command: `cat ${file}` } }));
        return { snapshot: { session: { id: `t${n}`, status: failed ? "failed" : "ready" }, ...(failed ? { lastOutcome: { error: "boom" } } : {}), usage: { costUsd: cost * (1 + (followUps.get(n) ?? 0)) }, messages: [{ role: "assistant", content: [...calls, { type: "text", text: `Done ${n}.` }] }] } };
      }
      return {};
    }),
    dispose: vi.fn(),
  };
  const deps: ScanDeps = {
    open: async () => client as never, out: bytes => out.push(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)), err: text => err.push(text), sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"),
    writeBytes: vi.fn(), loadReport: vi.fn(async () => storedReport as never),
    startConsole: vi.fn(async () => () => {}), changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []), clone: vi.fn(),
    gitHead: async () => "abc1234567",
  };
  return { deps, err, out, messages, followUps };
}
const opts = (extra: Record<string, unknown> = {}) => ({ budget: "5", format: "json", timeout: "600", skill: "scan", passes: "1", batches: "off", dbPath: join(temp(), "db.sqlite"), ...extra }) as never;
const all = ["routes/r0.js", "routes/r1.js", "routes/r2.js", "lib/util.js"];

describe("follow-up rounds for files a thread did not open", () => {
  it("names the files it skipped in the same thread and records that it opened them", async () => {
    const h = harness((_n, rounds) => (rounds === 0 ? ["routes/r0.js"] : all));
    await runScan(app(3), opts(), h.deps);
    const followUps = h.messages.filter(message => /^You did not open/.test(message.text));
    expect(followUps).toHaveLength(1);
    expect(followUps[0]!.thread).toBe(1);
    expect(followUps[0]!.text).toContain("- routes/r1.js");
    expect(followUps[0]!.text).not.toContain("- routes/r0.js");
    expect(followUps[0]!.text).toContain("Open and review each one now, then add any findings and update your summary.");
    const json = JSON.parse(h.out.join(""));
    expect(json.fileCoverage).toMatchObject({ inScope: 4, opened: 4, unopenedCount: 0, rounds: { allowed: 1, used: 1 } });
    expect(h.err.join("\n")).toMatch(/follow-up round 1 of 1/);
  });

  it("asks nothing when the thread opened every file", async () => {
    const h = harness(() => all);
    await runScan(app(3), opts(), h.deps);
    expect(h.messages.filter(message => /^You did not open/.test(message.text))).toHaveLength(0);
    expect(JSON.parse(h.out.join("")).fileCoverage).toMatchObject({ opened: 4, rounds: { used: 0 } });
  });

  it("with --hotspot-follow-up, sends one hotspot follow-up round when all files were bulk-skimmed with uncovered risky functions", async () => {
    const dir = temp();
    const files: string[] = [];
    for (let i = 0; i < 6; i++) {
      const f = `m${i}.ts`;
      files.push(f);
      writeFileSync(join(dir, f), i === 0 ? "export function execUnsafe(x: string) { return execSync(x); }\n" : `export const v${i} = ${i};\n`);
    }
    const err: string[] = [];
    const out: string[] = [];
    const messages: string[] = [];
    let callsCount = 0;
    const client = {
      request: vi.fn(async (method: string, path: string, body?: { text?: string }) => {
        if (method === "POST" && path === "/api/console/sessions") return { session: { id: "t1" } };
        if (method === "POST" && path.endsWith("/messages")) { messages.push(String(body?.text)); return {}; }
        if (method === "GET") {
          const windowed = path.includes("window=");
          const bulkCall = { type: "tool_use", name: "bash", input: { command: `cat ${files.join(" ")}` } };
          const targetedCall = { type: "tool_use", name: "read_file", input: { path: "m0.ts" } };
          const calls = windowed ? [] : (callsCount++ > 0 ? [bulkCall, targetedCall] : [bulkCall]);
          return { snapshot: { session: { id: "t1", status: "ready" }, usage: { costUsd: 0.01 }, messages: [{ role: "assistant", content: [...calls, { type: "text", text: "Done." }] }] } };
        }
        return {};
      }),
      dispose: vi.fn(),
    };
    const deps: ScanDeps = {
      open: async () => client as never, out: bytes => out.push(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)), err: text => err.push(text), sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"),
      writeBytes: vi.fn(), loadReport: vi.fn(async () => storedReport as never),
      startConsole: vi.fn(async () => () => {}), changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []), clone: vi.fn(),
      gitHead: async () => "abc1234567",
    };
    await runScan(dir, opts({ hotspotFollowUp: true }), deps);
    const hotspotMsgs = messages.filter(m => m.includes("Targeted hotspot inspection"));
    expect(hotspotMsgs).toHaveLength(1);
    expect(hotspotMsgs[0]).toContain("execUnsafe");
    expect(JSON.parse(out.join("")).fileCoverage).toMatchObject({ opened: 6, rounds: { used: 1 } });
  });

  it("sends no hotspot follow-up by default or with --coverage-rounds alone", async () => {
    const dir = temp();
    const files: string[] = [];
    for (let i = 0; i < 6; i++) {
      const f = `m${i}.ts`;
      files.push(f);
      writeFileSync(join(dir, f), i === 0 ? "export function execUnsafe(x: string) { return execSync(x); }\n" : `export const v${i} = ${i};\n`);
    }
    const err: string[] = [];
    const out: string[] = [];
    const messages: string[] = [];
    let callsCount = 0;
    const client = {
      request: vi.fn(async (method: string, path: string, body?: { text?: string }) => {
        if (method === "POST" && path === "/api/console/sessions") return { session: { id: "t1" } };
        if (method === "POST" && path.endsWith("/messages")) { messages.push(String(body?.text)); return {}; }
        if (method === "GET") {
          const windowed = path.includes("window=");
          const bulkCall = { type: "tool_use", name: "bash", input: { command: `cat ${files.join(" ")}` } };
          const targetedCall = { type: "tool_use", name: "read_file", input: { path: "m0.ts" } };
          const calls = windowed ? [] : (callsCount++ > 0 ? [bulkCall, targetedCall] : [bulkCall]);
          return { snapshot: { session: { id: "t1", status: "ready" }, usage: { costUsd: 0.01 }, messages: [{ role: "assistant", content: [...calls, { type: "text", text: "Done." }] }] } };
        }
        return {};
      }),
      dispose: vi.fn(),
    };
    const deps: ScanDeps = {
      open: async () => client as never, out: bytes => out.push(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)), err: text => err.push(text), sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"),
      writeBytes: vi.fn(), loadReport: vi.fn(async () => storedReport as never),
      startConsole: vi.fn(async () => () => {}), changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []), clone: vi.fn(),
      gitHead: async () => "abc1234567",
    };
    await runScan(dir, opts({ coverageRounds: "2" }), deps);
    const hotspotMsgs = messages.filter(m => m.includes("Targeted hotspot inspection"));
    expect(hotspotMsgs).toHaveLength(0);
    expect(messages.filter(m => m.includes("hotspots:"))).toHaveLength(0);
    expect(JSON.parse(out.join("")).fileCoverage).toMatchObject({ opened: 6, rounds: { used: 0 } });
  });

  it("does not crash scan completion when a tool call contains a malformed bracket glob", async () => {
    const dir = temp();
    writeFileSync(join(dir, "app.ts"), "export function execBad(x: string) { return execSync(x); }\n");
    const out: string[] = [];
    const client = {
      request: vi.fn(async (method: string, path: string) => {
        if (method === "POST" && path === "/api/console/sessions") return { session: { id: "t1" } };
        if (method === "GET") {
          const windowed = path.includes("window=");
          const calls = windowed ? [] : [
            { type: "tool_use", name: "bash", input: { command: 'find . -name "a[b" | xargs cat; cat "x[z-a]*.ts"; cat app.ts' } },
          ];
          return { snapshot: { session: { id: "t1", status: "ready" }, usage: { costUsd: 0.01 }, messages: [{ role: "assistant", content: [...calls, { type: "text", text: "Done." }] }] } };
        }
        return {};
      }),
      dispose: vi.fn(),
    };
    const deps: ScanDeps = {
      open: async () => client as never, out: bytes => out.push(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)), err: () => {}, sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"),
      writeBytes: vi.fn(), loadReport: vi.fn(async () => storedReport as never),
      startConsole: vi.fn(async () => () => {}), changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []), clone: vi.fn(),
      gitHead: async () => "abc1234567",
    };
    await expect(runScan(dir, opts(), deps)).resolves.toBeUndefined();
    expect(JSON.parse(out.join("")).fileCoverage).toMatchObject({ opened: 1, unopenedCount: 0 });
  });

  it("stops after a round that opened none of the files twice in a row and lists what is left", async () => {
    const h = harness(() => ["routes/r0.js"]);
    await runScan(app(3), opts({ coverageRounds: "5" }), h.deps);
    expect(h.messages.filter(message => /^You did not open/.test(message.text))).toHaveLength(2);
    const json = JSON.parse(h.out.join(""));
    expect(json.fileCoverage).toMatchObject({ opened: 1, unopenedCount: 3, rounds: { allowed: 5, used: 2 } });
    expect(json.fileCoverage.unopened).toEqual(["lib/util.js", "routes/r1.js", "routes/r2.js"]);
  });

  it("sends no follow-up with --coverage-rounds 0, but still says what was not opened", async () => {
    const h = harness(() => ["routes/r0.js"]);
    await runScan(app(3), opts({ coverageRounds: "0" }), h.deps);
    expect(h.messages.filter(message => /^You did not open/.test(message.text))).toHaveLength(0);
    expect(JSON.parse(h.out.join("")).fileCoverage).toMatchObject({ opened: 1, unopenedCount: 3, rounds: { allowed: 0, used: 0 } });
  });

  it("does not run after a failure: that is for the retry, not for coverage", async () => {
    const h = harness(() => [], () => "failed");
    await runScan(app(3), opts({ retries: "0" }), h.deps);
    expect(h.messages.filter(message => /^You did not open/.test(message.text))).toHaveLength(0);
  });

  it("does not start a round when little of the budget is left", async () => {
    const h = harness(() => ["routes/r0.js"], () => "ok", 4.9);
    await runScan(app(3), opts({ budget: "5" }), h.deps);
    expect(h.messages.filter(message => /^You did not open/.test(message.text))).toHaveLength(0);
    expect(h.err.join("\n")).toMatch(/too little of the \$5 budget is left/);
  });

  it("rejects a number of rounds outside 0 to 5", async () => {
    const h = harness(() => all);
    await runScan(app(3), opts({ coverageRounds: "6" }), h.deps);
    expect(process.exitCode).toBe(2);
    expect(h.err.join("\n")).toMatch(/--coverage-rounds must be a whole number from 0 to 5/);
  });
});

describe("batched scan with files that were not opened", () => {
  const big = (): string => {
    const dir = temp();
    mkdirSync(join(dir, "routes"));
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, "routes", `r${i}.js`), `app.get('/r${i}', (req, res) => res.send('${i}'));\n`);
    return dir;
  };
  const batched = { batches: "on", batchSize: "3" };

  it("marks a unit reviewed only when its file was opened, and leaves the rest pending as not opened", async () => {
    // Batch 1 opens everything, batch 2 opens one of its three files, and so does the fresh thread of the extra pass.
    const h = harness(n => (n === 1 ? ["routes/r0.js", "routes/r1.js", "routes/r2.js"] : ["routes/r3.js"]));
    await runScan(big(), opts({ ...batched }), h.deps);
    const json = JSON.parse(h.out.join(""));
    expect(json.coverage.statement).toBe("reviewed 4 of 6 entry points; 2 not reached (not opened); 2 files never opened");
    expect(json.coverage).toMatchObject({ complete: false, inScope: 6, opened: 4, unopenedCount: 2, rounds: { allowed: 1, used: 2 }, unopenedRerun: { batches: 1, units: 2, reviewedUnits: 0 } });
    expect(json.coverage.pendingUnits.map((unit: { path: string; reason: string; batch: number }) => `${unit.path} ${unit.reason} batch ${unit.batch}`)).toEqual(["routes/r4.js not opened batch 2", "routes/r5.js not opened batch 2"]);
    expect(json.status).toBe("partial");
    expect(process.exitCode).toBe(3);
    // The follow-ups go to the thread of the batch that skipped them, then to the fresh thread of the extra pass.
    expect(h.messages.filter(message => /^You did not open/.test(message.text)).map(message => message.thread)).toEqual([2, 3]);
    // The stop names what was left and why, never "an earlier run" on a first run.
    const stderr = h.err.join("\n");
    expect(stderr).toMatch(/1 of 2 batches reviewed\. Stopped early, not everything was reached: files the model did not open; 2 of 6 entry points not reached\./);
    expect(stderr).not.toMatch(/an earlier run|this run:/);
    expect(stderr).toContain("Not reached:\n  routes/r4.js:1 GET /r4 (http-route, batch 2: not opened)\n  routes/r5.js:1 GET /r5 (http-route, batch 2: not opened)");
  });

  it("reviews units a thread left unopened in a fresh thread, so a first run finishes without a --resume", async () => {
    // Batch 2's thread never opens r4 and r5, even after its follow-up; the fresh thread of the extra pass opens both.
    const h = harness(n => (n === 1 ? ["routes/r0.js", "routes/r1.js", "routes/r2.js"] : n === 2 ? ["routes/r3.js"] : ["routes/r4.js", "routes/r5.js"]));
    await runScan(big(), opts({ ...batched }), h.deps);
    const json = JSON.parse(h.out.join(""));
    expect(json.coverage).toMatchObject({ complete: true, opened: 6, unopenedCount: 0, unopenedRerun: { batches: 1, units: 2, reviewedUnits: 2 } });
    expect(json.coverage.statement).toBe("reviewed 6 of 6 entry points");
    expect(process.exitCode).toBeUndefined();
    const stderr = h.err.join("\n");
    expect(stderr).toMatch(/2 units of batch 2 still not opened; reviewing them in a fresh thread/);
    expect(stderr).toMatch(/batch 2 of 2: reviewed/);
  });

  it("never counts a file it saw opened as unopened again when a later transcript is shorter", async () => {
    // The thread opens r3 first; after the follow-up the transcript it returns (compacted) shows only r4.
    const h = harness((n, rounds) => (n === 1 ? ["routes/r0.js", "routes/r1.js", "routes/r2.js"] : n === 2 ? (rounds === 0 ? ["routes/r3.js"] : ["routes/r4.js"]) : ["routes/r5.js"]));
    await runScan(big(), opts({ ...batched }), h.deps);
    const stderr = h.err.join("\n");
    expect(stderr).toMatch(/thread t2: follow-up round 1 opened 1 of 2 files/);
    expect(stderr).not.toMatch(/opened -\d/);
    expect(JSON.parse(h.out.join("")).coverage.complete).toBe(true);
  });

  it("does not run the extra pass with --coverage-rounds 0", async () => {
    const h = harness(() => []);
    await runScan(big(), opts({ ...batched, coverageRounds: "0" }), h.deps);
    expect(h.err.join("\n")).not.toMatch(/still not opened/);
  });

  it("reviews every unit when the follow-up gets the model to open the files", async () => {
    const h = harness((_n, rounds) => (rounds === 0 ? [] : ["routes/r0.js", "routes/r1.js", "routes/r2.js", "routes/r3.js", "routes/r4.js", "routes/r5.js"]));
    await runScan(big(), opts({ ...batched }), h.deps);
    const json = JSON.parse(h.out.join(""));
    expect(json.coverage).toMatchObject({ complete: true, opened: 6, unopenedCount: 0 });
    expect(json.coverage.statement).toBe("reviewed 6 of 6 entry points");
    expect(process.exitCode).toBeUndefined();
  });

  it("counts every unit reviewed with --coverage-rounds 0, as before", async () => {
    const h = harness(() => []);
    await runScan(big(), opts({ ...batched, coverageRounds: "0" }), h.deps);
    const json = JSON.parse(h.out.join(""));
    expect(json.coverage.complete).toBe(true);
    expect(json.coverage.statement).toBe("reviewed 6 of 6 entry points");
  });
});
