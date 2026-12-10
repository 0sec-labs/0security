import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorStatusCode, json } from "./dashboard-http.js";
import { cleanLine, configKind, jobStatus, JOB_LIMITS, RedteamJobs, type JobProcess, type JobSpawner, type JobView } from "./redteam-jobs.js";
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
  });
});

describe("job table", () => {
  let root: string;
  beforeEach(() => { root = project(); });
  afterEach(() => { vi.useRealTimers(); });
  const start = (jobs: RedteamJobs, config = "redteam.yaml", kind: "run" | "evals" = "run", unsafeNoIsolation = false) =>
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

  it("keeps the last 20 jobs", async () => {
    const fake = fakeSpawner();
    const jobs = new RedteamJobs({ spawn: fake.spawn });
    for (let i = 0; i < JOB_LIMITS.kept + 3; i++) { start(jobs); await fake.started[i]!.process.close(0); }
    expect(jobs.list()).toHaveLength(JOB_LIMITS.kept);
  });
});

describe("jobs routes", () => {
  let root: string; let fake: ReturnType<typeof fakeSpawner>; let handle: { base: string; close(): Promise<void> };
  beforeEach(async () => { root = project(); fake = fakeSpawner(); handle = await serve({ root, jobs: new RedteamJobs({ spawn: fake.spawn }), heartbeatMs: 20 }); });
  afterEach(async () => { await handle.close(); });
  const post = (path: string, body?: unknown) => fetch(`${handle.base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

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
