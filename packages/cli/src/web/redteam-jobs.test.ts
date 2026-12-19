import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorStatusCode, json } from "./dashboard-http.js";
import { cleanLine, configKind, configPulls, jobStatus, JOB_LIMITS, RedteamJobs, type JobProcess, type JobSpawner, type JobView } from "./redteam-jobs.js";
import { handleRedteamJobsRequest, type RedteamJobsContext } from "./redteam-jobs-routes.js";
import { handleRedteamRequest } from "./redteam-routes.js";

class FakeProcess implements JobProcess {
  stdout = new PassThrough(); stderr = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];
  private readonly events = new EventEmitter();
  onClose(listener: (code: number | null, signal: NodeJS.Signals | null) => void) { this.events.once("close", listener); }
  onError(listener: (error: Error) => void) { this.events.once("error", listener); }
  kill(signal: NodeJS.Signals) { this.signals.push(signal); }
  /** Ends the streams, then closes, like a child does. */
  async close(code: number | null, signal: NodeJS.Signals | null = null) {
    this.stdout.end(); this.stderr.end();
    await new Promise(resolve => setImmediate(resolve));
    this.events.emit("close", code, signal);
  }
}

function fakeSpawner() {
  const started: { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; process: FakeProcess }[] = [];
  const spawn: JobSpawner = (command, args, options) => { const process = new FakeProcess(); started.push({ command, args, ...options, process }); return process; };
  return { spawn, started };
}

const roots: string[] = [];
function project(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-jobs-")));
  roots.push(root);
  writeFileSync(join(root, "redteam.yaml"), "version: 1\ntargets: []\n");
  mkdirSync(join(root, "evals"));
  writeFileSync(join(root, "evals", "redteam.yaml"), "version: 1\nevals:\n  prompts: []\n");
  return root;
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

async function serve(context: RedteamJobsContext): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      try { if (!(await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://x"), context))) json(res, 404, { error: "nf" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

describe("job status and output", () => {
  it("maps exit codes, signals and cancels", () => {
    const id = "20261201T000000Z-aaaaaaaa";
    expect(jobStatus(0, null, id, false)).toBe("passed");
    expect(jobStatus(0, null, undefined, false)).toBe("passed");
    expect(jobStatus(1, null, id, false)).toBe("failed");
    expect(jobStatus(2, null, id, false)).toBe("inconclusive");
    expect(jobStatus(2, null, undefined, false)).toBe("error"); // a usage error exits 2 and saves nothing
    expect(jobStatus(1, null, undefined, false)).toBe("error");
    expect(jobStatus(3, null, id, false)).toBe("error");
    expect(jobStatus(null, "SIGKILL", undefined, false)).toBe("cancelled");
    expect(jobStatus(1, null, id, true)).toBe("cancelled");
  });

  it("strips escape sequences and control characters and masks credentials", () => {
    expect(cleanLine("\u001b[31mred\u001b[0m \u001b]0;title\u0007ok\u0007" + String.fromCharCode(0x202e))).toBe("red ok");
    const masked = cleanLine("api_key=sk-abcdefghijklmnop token: ghp_abcdefghijklmnopqrstuvwxyz0123 AKIAABCDEFGHIJKLMNOP");
    expect(masked).not.toMatch(/sk-abcdefghijklmnop|ghp_abcdef|AKIAABCDEFGHIJKLMNOP/);
    expect(cleanLine("x".repeat(JOB_LIMITS.lineChars + 50))).toHaveLength(JOB_LIMITS.lineChars);
  });

  it("offers evals only for a config with a top-level evals block", () => {
    expect(configKind("version: 1\nevals:\n  x: 1\n")).toBe("evals");
    expect(configKind("version: 1\ntargets:\n  - evals: no\n")).toBe("run");
    expect(configPulls("tracing:\n  pull:\n    kind: tempo\n    url: http://127.0.0.1:3200\n")).toBe(true);
    expect(configPulls("tracing:\n  score:\n    sampleRate: 1\n")).toBe(false);
    expect(configPulls("targets:\n  - pull: x\n")).toBe(false);
    expect(configPulls("tracing: [\n")).toBe(false);
  });
});

describe("job table", () => {
  let root: string;
  beforeEach(() => { root = project(); });
  afterEach(() => { vi.useRealTimers(); });
  const start = (jobs: RedteamJobs, config = "redteam.yaml", kind: "run" | "evals" | "traces" = "run", unsafeNoIsolation = false) =>
    jobs.start({ root, configPath: join(root, config), runsDir: join(root, config, "..", ".redteam", "runs"), kind, unsafeNoIsolation });

  it("runs the CLI itself with a fixed argv in the config's folder", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn, launch: () => ({ command: "/bin/node", prefix: ["/cli/0.js"] }), env: { PATH: "/bin" } });
    const job = start(jobs, "evals/redteam.yaml", "evals", true);
    expect(job).toMatchObject({ status: "running", kind: "evals", config: join("evals", "redteam.yaml"), unsafeNoIsolation: true });
    expect(fake.started[0]).toMatchObject({ command: "/bin/node", args: ["/cli/0.js", "redteam", "evals", "--config", "redteam.yaml", "--unsafe-no-isolation"], cwd: join(root, "evals") });
    expect(fake.started[0]!.env).toMatchObject({ PATH: "/bin", NO_COLOR: "1" });
    start(jobs);
    expect(fake.started[1]!.args).toEqual(["/cli/0.js", "redteam", "run", "--config", "redteam.yaml"]);
  });

  it("runs production trace scoring from the trace store, without an isolation flag", () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn, launch: () => ({ command: "/bin/node", prefix: ["/cli/0.js"] }), env: { PATH: "/bin" } });
    start(jobs, "redteam.yaml", "traces", true);
    expect(fake.started[0]!.args).toEqual(["/cli/0.js", "redteam", "traces", "score", "--config", "redteam.yaml", "--pull"]);
  });

  it("finds the saved run from the output, else from the new run file", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    const a = start(jobs);
    fake.started[0]!.process.stderr.write("progress\nSaved as run 20261201T000000Z-0000000a. See: x\n");
    await fake.started[0]!.process.close(1);
    expect(jobs.get(a.id)).toMatchObject({ status: "failed", runId: "20261201T000000Z-0000000a", exitCode: 1 });
    const b = start(jobs);
    mkdirSync(join(root, ".redteam", "runs"), { recursive: true });
    writeFileSync(join(root, ".redteam", "runs", "20261202T000000Z-0000000b.json"), "{}");
    await fake.started[1]!.process.close(2);
    expect(jobs.get(b.id)).toMatchObject({ status: "inconclusive", runId: "20261202T000000Z-0000000b" });
  });

  it("asks for --unsafe-no-isolation when the CLI refused without it", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    const job = start(jobs);
    fake.started[0]!.process.stderr.write("Isolation is not built yet: ... then pass --unsafe-no-isolation.");
    await fake.started[0]!.process.close(2);
    expect(jobs.get(job.id)).toMatchObject({ status: "error", needsUnsafe: true });
    expect(jobs.get(job.id)!.log).toContain("Isolation is not built yet");
  });

  it("asks only when the refusal is for want of a sandbox, not when a line merely mentions the flag", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    const sandboxed = start(jobs);
    fake.started[0]!.process.stderr.write("isolation: sandbox (no network; ...). Use --isolation none (same as --unsafe-no-isolation) only in a throwaway VM.\n");
    await fake.started[0]!.process.close(0);
    expect(jobs.get(sandboxed.id)!.needsUnsafe).toBeUndefined();
    const refused = start(jobs);
    fake.started[1]!.process.stderr.write("error: No agent sandbox on this machine: sandbox-exec is missing. Run the agent in a throwaway VM or container you control and pass --isolation none (same as --unsafe-no-isolation).\n");
    await fake.started[1]!.process.close(2);
    expect(jobs.get(refused.id)).toMatchObject({ needsUnsafe: true });
  });

  it("keeps a bounded tail of the output", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    const job = start(jobs);
    const line = "y".repeat(1000);
    for (let i = 0; i < 100; i++) fake.started[0]!.process.stdout.write(`${i} ${line}\n`);
    await fake.started[0]!.process.close(0);
    const detail = jobs.get(job.id)!;
    expect(Buffer.byteLength(detail.log)).toBeLessThanOrEqual(JOB_LIMITS.logBytes);
    expect(detail.truncated).toBe(true);
    expect(detail.log.endsWith(`99 ${line}`)).toBe(true);
  });

  it("cancels with SIGTERM, then SIGKILL after the grace period", async () => {
    vi.useFakeTimers();
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    const job = start(jobs);
    jobs.cancel(job.id);
    expect(fake.started[0]!.process.signals).toEqual(["SIGTERM"]);
    vi.advanceTimersByTime(JOB_LIMITS.killGraceMs);
    expect(fake.started[0]!.process.signals).toEqual(["SIGTERM", "SIGKILL"]);
    vi.useRealTimers();
    await fake.started[0]!.process.close(null, "SIGKILL");
    expect(jobs.get(job.id)).toMatchObject({ status: "cancelled" });
  });

  it("runs a real child in its own process group and reads its exit", async () => {
    const script = "process.stderr.write('Saved as run 20261203T000000Z-0000000c.\\n' + process.argv.slice(1).join(' ')); process.exit(1)";
    const jobs = new RedteamJobs({ launch: () => ({ command: process.execPath, prefix: ["-e", script] }) });
    const job = start(jobs);
    await vi.waitFor(() => expect(jobs.get(job.id)!.status).not.toBe("running"), { timeout: 10_000 });
    expect(jobs.get(job.id)).toMatchObject({ status: "failed", runId: "20261203T000000Z-0000000c", exitCode: 1 });
    expect(jobs.get(job.id)!.log).toContain("redteam run --config redteam.yaml");
  });

  it("adds --only-failed or --resume for a run, and refuses them for evals or with a bad id", () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn, launch: () => ({ command: "/bin/node", prefix: [] }) });
    const base = { root, configPath: join(root, "redteam.yaml"), runsDir: join(root, ".redteam", "runs"), kind: "run" as const, unsafeNoIsolation: false };
    expect(jobs.start({ ...base, onlyFailed: "previous" })).toMatchObject({ onlyFailed: "previous" });
    expect(fake.started[0]!.args).toEqual(["redteam", "run", "--config", "redteam.yaml", "--only-failed", "previous"]);
    expect(jobs.start({ ...base, configPath: join(root, "evals", "redteam.yaml"), resume: "20261201T000000Z-0000000a" })).toMatchObject({ resume: "20261201T000000Z-0000000a" });
    expect(fake.started[1]!.args).toEqual(["redteam", "run", "--config", "redteam.yaml", "--resume", "20261201T000000Z-0000000a"]);
    expect(() => jobs.start({ ...base, kind: "evals", onlyFailed: "previous" })).toThrow(/kind run/);
    expect(() => jobs.start({ ...base, onlyFailed: "latest --unsafe-no-isolation" })).toThrow(/run id/);
    expect(() => jobs.start({ ...base, resume: "previous" })).toThrow(/run id/);
    expect(fake.started).toHaveLength(2);
  });

  it("keeps the last 20 jobs", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    for (let i = 0; i < JOB_LIMITS.kept + 3; i++) { start(jobs); await fake.started[i]!.process.close(0); }
    expect(jobs.list()).toHaveLength(JOB_LIMITS.kept);
  });
});

describe("saved job table", () => {
  let root: string; let file: string;
  beforeEach(() => { root = project(); file = join(root, ".redteam", "jobs.json"); });
  const start = (jobs: RedteamJobs, config = "redteam.yaml") => jobs.start({ root, configPath: join(root, config), runsDir: join(root, ".redteam", "runs"), kind: "run", unsafeNoIsolation: false });

  it("keeps an evaluation suggestion count after restart and rejects invalid direct requests", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    jobs.persist(file);
    const input = { root, configPath: join(root, "evals", "redteam.yaml"), runsDir: join(root, "evals", ".redteam", "runs"), unsafeNoIsolation: false, suggestPrompts: 1 };
    expect(() => jobs.start({ ...input, kind: "run" })).toThrow(/suggestPrompts/);
    expect(() => jobs.start({ ...input, kind: "evals", suggestPrompts: 11 })).toThrow(/suggestPrompts/);
    const job = jobs.start({ ...input, kind: "evals" });
    await fake.started[0]!.process.close(0);
    const after = new RedteamJobs({ spawn: fake.spawn });
    after.persist(file);
    expect(after.get(job.id)).toMatchObject({ kind: "evals", suggestPrompts: 1 });
  });

  it("saves jobs to jobs.json (0600) and loads them after a restart, a running one as an error", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    jobs.persist(file);
    const done = start(jobs);
    fake.started[0]!.process.stdout.write("Saved as run 20261201T000000Z-0000000a.\n");
    await fake.started[0]!.process.close(1);
    const running = start(jobs, "evals/redteam.yaml");
    fake.started[1]!.process.stdout.write("half way\n");
    expect(existsSync(file)).toBe(true);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { schema: string; jobs: { id: string; status: string }[] };
    expect(saved.schema).toBe("0.redteam.jobs.v1");
    expect(saved.jobs.map(job => [job.id, job.status])).toEqual([[done.id, "failed"], [running.id, "running"]]);

    const after = new RedteamJobs({ spawn: fakeSpawner().spawn });
    after.persist(file);
    expect(after.list().map(job => job.id)).toEqual([running.id, done.id]);
    expect(after.get(done.id)).toMatchObject({ status: "failed", runId: "20261201T000000Z-0000000a", exitCode: 1 });
    const lost = after.get(running.id)!;
    expect(lost).toMatchObject({ status: "error", reason: "console restarted" });
    expect(lost.endedAt).toBeTruthy();
    expect(lost.log).toContain("Console restarted");
    // Loading writes nothing; the next change saves the error.
    expect((JSON.parse(readFileSync(file, "utf8")) as { jobs: { status: string }[] }).jobs.map(job => job.status)).toEqual(["failed", "running"]);
    expect(start(after, "evals/redteam.yaml").status).toBe("running");
    expect((JSON.parse(readFileSync(file, "utf8")) as { jobs: { status: string; reason?: string }[] }).jobs.slice(0, 2).map(job => [job.status, job.reason])).toEqual([["failed", undefined], ["error", "console restarted"]]);
    await fake.started[1]!.process.close(0);
  });

  it("caps the saved output tail and the number of jobs", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    jobs.persist(file);
    for (let i = 0; i < JOB_LIMITS.kept + 2; i++) {
      start(jobs);
      fake.started[i]!.process.stdout.write(`${"z".repeat(1000)}\n`.repeat(40));
      await fake.started[i]!.process.close(0);
    }
    const saved = JSON.parse(readFileSync(file, "utf8")) as { jobs: { log: string[]; truncated: boolean }[] };
    expect(saved.jobs).toHaveLength(JOB_LIMITS.kept);
    for (const job of saved.jobs) { expect(Buffer.byteLength(job.log.join("\n"))).toBeLessThanOrEqual(JOB_LIMITS.savedLogBytes); expect(job.truncated).toBe(true); }
  });

  it("ignores a malformed file and cleans what it loads", () => {
    mkdirSync(join(root, ".redteam"), { recursive: true });
    writeFileSync(file, "{not json");
    const empty = new RedteamJobs();
    empty.persist(file);
    expect(empty.list()).toEqual([]);
    writeFileSync(file, JSON.stringify({ schema: "0.redteam.jobs.v1", jobs: [
      { id: "../x", kind: "run", status: "passed", config: "a.yaml", startedAt: "2026-12-01T00:00:00.000Z" },
      { id: "20261201T000000Z-0000000b", kind: "shell", status: "passed", config: "a.yaml", startedAt: "2026-12-01T00:00:00.000Z" },
      { id: "20261201T000000Z-0000000c", kind: "run", status: "passed", config: "a.yaml", startedAt: "2026-12-01T00:00:00.000Z", runId: "../../etc", resume: "x", log: ["\u001b[31mred\u001b[0m token=abcdef123456", 5] },
    ] }));
    const jobs = new RedteamJobs();
    jobs.persist(file);
    expect(jobs.list().map(job => job.id)).toEqual(["20261201T000000Z-0000000c"]);
    const job = jobs.get("20261201T000000Z-0000000c")!;
    expect(job).not.toHaveProperty("runId");
    expect(job).not.toHaveProperty("resume");
    expect(job.log).toBe("red token=***");
  });
});

describe("jobs routes", () => {
  let root: string; let fake: ReturnType<typeof fakeSpawner>; let handle: { base: string; close(): Promise<void> };
  beforeEach(async () => { root = project(); fake = fakeSpawner(); handle = await serve({ root, jobs: new RedteamJobs({ spawn: fake.spawn }), heartbeatMs: 20 }); });
  afterEach(async () => { await handle.close(); });
  const post = (path: string, body?: unknown) => fetch(`${handle.base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  it("opts into development counts from an authorized eval without sending holdout data", async () => {
    const id = "20261202T000000Z-0000000b";
    const dir = join(root, "evals", ".redteam", "runs");
    mkdirSync(dir, { recursive: true });
    const body = { kind: "evals", config: "evals/redteam.yaml", suggestFromRun: id, suggestPrompts: 1 };
    expect((await post("/api/redteam/jobs", body)).status).toBe(404);
    const source = {
      schema: "0.redteam.run.v1", id, kind: "eval", createdAt: new Date().toISOString(), configFile: "redteam.yaml",
      results: { schema: "0.redteam.eval.v1", cells: ["a", "b"].map((name, i) => ({
        case: name, target: "bot", prompt: "p", status: "fail", reply: "private",
        assertions: [{ type: i ? "equals" : "contains", status: "fail", detail: "secret" }, { type: "untrusted", status: "fail" }],
      })) },
    };
    const file = join(dir, id + ".json");
    writeFileSync(file, JSON.stringify({ ...source, team: "another" }));
    expect((await post("/api/redteam/jobs", body)).status).toBe(404);
    writeFileSync(file, JSON.stringify(source));
    expect((await post("/api/redteam/jobs", { ...body, suggestPrompts: undefined })).status).toBe(400);
    expect((await post("/api/redteam/jobs", body)).status).toBe(202);
    expect(fake.started[0]!.env.ZERO_EVAL_CHECK_COUNTS).toBe('[["equals",1]]');
    expect(fake.started[0]!.args.join(" ")).not.toContain("private");
    await fake.started[0]!.process.close(0);
  });

  it("accepts only bounded integer suggestions on evals jobs", async () => {
    const config = "evals/redteam.yaml";
    for (const suggestPrompts of [null, 0, -1, 1.5, 11, "2", true, [1], {}]) {
      expect((await post("/api/redteam/jobs", { kind: "evals", config, suggestPrompts })).status).toBe(400);
    }
    expect((await post("/api/redteam/jobs", { kind: "run", suggestPrompts: 2 })).status).toBe(400);
    expect(fake.started).toHaveLength(0);
    const response = await post("/api/redteam/jobs", { kind: "evals", config, suggestPrompts: 10 });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ kind: "evals", suggestPrompts: 10 });
    expect(fake.started[0]!.args.slice(-2)).toEqual(["--suggest-prompts", "10"]);
    await fake.started[0]!.process.close(0);
  });

  it("starts a job, refuses a second on the same config and a third overall", async () => {
    const first = await post("/api/redteam/jobs", { kind: "run" });
    expect(first.status).toBe(202);
    const job = await first.json() as JobView;
    const busy = await post("/api/redteam/jobs", { kind: "run", config: "redteam.yaml" });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ job: { id: job.id } });
    expect((await post("/api/redteam/jobs", { kind: "evals", config: "evals/redteam.yaml" })).status).toBe(202);
    writeFileSync(join(root, "third.yml"), "version: 1\n");
    const third = await post("/api/redteam/jobs", { kind: "run", config: "third.yml" });
    expect(third.status).toBe(409);
    expect((await third.json() as { error: string }).error).toContain("already running");
    const list = await (await fetch(`${handle.base}/api/redteam/jobs?config=evals/redteam.yaml`)).json() as { jobs: JobView[]; config: { kind: string; exists: boolean } };
    expect(list.jobs).toHaveLength(2);
    expect(list.config).toMatchObject({ kind: "evals", exists: true });
  });

  it("refuses paths outside the project, bad bodies and extra flags", async () => {
    const outside = mkdtempSync(join(tmpdir(), "rt-jobs-out-")); roots.push(outside);
    writeFileSync(join(outside, "x.yaml"), "version: 1\n");
    symlinkSync(join(outside, "x.yaml"), join(root, "link.yaml"));
    for (const body of [
      { kind: "run", config: "../x.yaml" }, { kind: "run", config: join(outside, "x.yaml") }, { kind: "run", config: "link.yaml" },
      { kind: "run", config: "missing.yaml" }, { kind: "scan" }, { kind: "run", args: ["--agent", "rm -rf /"] },
      { kind: "run", unsafeNoIsolation: "yes" }, { kind: "run", config: 5 },
    ]) {
      const response = await post("/api/redteam/jobs", body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(fake.started).toHaveLength(0);
  });

  it("starts a traces job only for a config that pulls production traces", async () => {
    writeFileSync(join(root, "traces.yaml"), "judge: deterministic\ntracing:\n  score:\n    sampleRate: 1\n");
    const refused = await post("/api/redteam/jobs", { kind: "traces", config: "traces.yaml" });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toContain("tracing.pull");
    expect((await (await fetch(`${handle.base}/api/redteam/jobs?config=traces.yaml`)).json() as { config: { pull: boolean } }).config.pull).toBe(false);
    writeFileSync(join(root, "pulls.yaml"), "judge: deterministic\ntracing:\n  pull:\n    kind: tempo\n    url: http://127.0.0.1:3200\n");
    expect((await (await fetch(`${handle.base}/api/redteam/jobs?config=pulls.yaml`)).json() as { config: { pull: boolean } }).config.pull).toBe(true);
    const started = await post("/api/redteam/jobs", { kind: "traces", config: "pulls.yaml" });
    expect(started.status).toBe(202);
    expect(fake.started[0]!.args.slice(-5)).toEqual(["traces", "score", "--config", "pulls.yaml", "--pull"]);
    await fake.started[0]!.process.close(0);
  });

  it("only passes the unsafe flag when it is exactly true", async () => {
    await post("/api/redteam/jobs", { kind: "run", unsafeNoIsolation: false });
    expect(fake.started[0]!.args).not.toContain("--unsafe-no-isolation");
  });

  it("reads one job, streams its output and end, and cancels", async () => {
    const job = await (await post("/api/redteam/jobs", { kind: "run" })).json() as JobView;
    const stream = await fetch(`${handle.base}/api/redteam/jobs/${job.id}/events`);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const reader = stream.body!.getReader(); const decoder = new TextDecoder();
    let text = "";
    const until = async (needle: string) => { while (!text.includes(needle)) { const { done, value } = await reader.read(); if (done) break; text += decoder.decode(value, { stream: true }); } };
    await until("event: snapshot");
    fake.started[0]!.process.stdout.write("\u001b[32mhello\u001b[0m token=abcdef123456\n");
    await until("hello");
    expect(text).toContain("token=***");
    await until(": ping");
    const cancelled = await post(`/api/redteam/jobs/${job.id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(fake.started[0]!.process.signals).toEqual(["SIGTERM"]);
    await fake.started[0]!.process.close(null, "SIGTERM");
    await until("event: end");
    expect(text).toMatch(/event: end\ndata: .*"status":"cancelled"/);
    const detail = await (await fetch(`${handle.base}/api/redteam/jobs/${job.id}`)).json() as { log: string; status: string };
    expect(detail).toMatchObject({ status: "cancelled", log: "hello token=***" });
    // A finished job's stream sends the snapshot and the end, then closes.
    const again = await (await fetch(`${handle.base}/api/redteam/jobs/${job.id}/events`)).text();
    expect(again).toMatch(/event: snapshot[\s\S]*event: end/);
  });

  it("starts --only-failed and --resume runs only for a run id that exists next to the config", async () => {
    const id = "20261201T000000Z-0000000a";
    mkdirSync(join(root, ".redteam", "runs"), { recursive: true });
    writeFileSync(join(root, ".redteam", "runs", `${id}.json`), "{}");
    for (const body of [
      { kind: "run", resume: "20261201T000000Z-0000000f" }, { kind: "run", onlyFailed: "latest" }, { kind: "run", onlyFailed: true },
      { kind: "run", resume: "previous" }, { kind: "run", onlyFailed: id, resume: id }, { kind: "evals", config: "evals/redteam.yaml", onlyFailed: "previous" },
      { kind: "run", resume: `${id} --unsafe-no-isolation` },
    ]) expect((await post("/api/redteam/jobs", body)).status, JSON.stringify(body)).toBe(400);
    expect(fake.started).toHaveLength(0);
    const job = await (await post("/api/redteam/jobs", { kind: "run", resume: id })).json() as JobView;
    expect(job).toMatchObject({ resume: id });
    expect(fake.started[0]!.args.slice(-2)).toEqual(["--resume", id]);
    await fake.started[0]!.process.close(0);
    await post("/api/redteam/jobs", { kind: "run", onlyFailed: "previous" });
    expect(fake.started[1]!.args.slice(-2)).toEqual(["--only-failed", "previous"]);
    expect(existsSync(join(root, ".redteam", "jobs.json"))).toBe(true);
  });

  it("answers unknown ids and wrong methods", async () => {
    expect((await fetch(`${handle.base}/api/redteam/jobs/20261201T000000Z-ffffffff`)).status).toBe(404);
    expect((await fetch(`${handle.base}/api/redteam/jobs/..%2Fruns`)).status).toBe(404);
    expect((await post("/api/redteam/jobs/20261201T000000Z-ffffffff/cancel")).status).toBe(404);
    expect((await fetch(`${handle.base}/api/redteam/jobs/20261201T000000Z-ffffffff/cancel`)).status).toBe(405);
    expect((await fetch(`${handle.base}/api/redteam/jobs`, { method: "DELETE" })).status).toBe(405);
    expect(await handleRedteamJobsRequest({ method: "GET" } as never, {} as never, new URL("http://x/api/redteam/runs"), { root })).toBe(false);
    await tick();
  });
});
