import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sentinel } from "@0/engine/shared";
import { RedteamJobs, type JobProcess, type JobSpawner } from "./redteam-jobs.js";
import { parseRun } from "./redteam-store.js";
import { alertPayload, evaluateRun, FailOnSchema, SentinelRedteam, type Outcome, type WatchView } from "./sentinel-redteam.js";
import { WebSentinelService } from "./sentinels.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa", B = "20261102T100000Z-bbbbbbbb";
const run = (id: string) => parseRun(readFileSync(join(FIXTURES, `${id}.json`), "utf8"), id);

class FakeProcess implements JobProcess {
  stdout = new PassThrough(); stderr = new PassThrough();
  private readonly events = new EventEmitter();
  onClose(listener: (code: number | null, signal: NodeJS.Signals | null) => void) { this.events.once("close", listener); }
  onError(listener: (error: Error) => void) { this.events.once("error", listener); }
  kill() { /* not needed */ }
  async close(code: number | null) {
    this.stdout.end(); this.stderr.end();
    await new Promise(resolve => setImmediate(resolve));
    this.events.emit("close", code, null);
  }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(options: { status?: Sentinel["status"]; quiet?: boolean; ok?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-watch-")));
  dirs.push(root);
  writeFileSync(join(root, "redteam.yaml"), "version: 1\ntargets: []\n");
  const runs = join(root, ".redteam", "runs");
  mkdirSync(runs, { recursive: true });
  copyFileSync(join(FIXTURES, `${A}.json`), join(runs, `${A}.json`));
  const started: { args: readonly string[]; cwd: string; process: FakeProcess }[] = [];
  const spawn: JobSpawner = (_command, args, opts) => { const process = new FakeProcess(); started.push({ args, cwd: opts.cwd, process }); return process; };
  const jobs = new RedteamJobs({ spawn, launch: () => ({ command: "node", prefix: ["0.js"] }) });
  const sentinel = { id: "s1", name: "Nightly", status: options.status ?? "active", notifications: { channels: ["in-app"], on: [], quiet: options.quiet ?? false } } as unknown as Sentinel;
  let now = Date.parse("2026-12-09T10:00:00Z");
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("ok", { status: options.ok === false ? 500 : 200 }));
  const watches = new SentinelRedteam({ root, jobs, sentinel: id => (id === "s1" ? sentinel : undefined), file: join(root, "state", "watches.json"), now: () => now, fetch: fetch as unknown as typeof globalThis.fetch });
  const create = (extra: Record<string, unknown> = {}) => watches.handle(sentinel, "", "POST", { config: "redteam.yaml", kind: "run", schedule: { frequency: "minutes", every: 5 }, alertUrl: "https://hooks.example.test/T1/abc", ...extra }).data as { watch: WatchView };
  const enable = (watch: WatchView) => (watches.handle(sentinel, watch.id, "PATCH", { version: watch.version, enabled: true }).data as { watch: WatchView }).watch;
  /** The fake child saves run B and exits 1 (it has failures), like `redteam run` does. */
  const finishWithB = async (index = 0) => {
    copyFileSync(join(FIXTURES, `${B}.json`), join(runs, `${B}.json`));
    started[index]!.process.stdout.write(`Saved as run ${B}\n`);
    await started[index]!.process.close(1);
    await watches.settled();
  };
  return { root, runs, started, jobs, sentinel, watches, fetch, create, enable, finishWithB, setNow: (ms: number) => { now = ms; } };
}

describe("red team watch: schedule to job", () => {
  it("is created off, fires only when due and on, and starts `redteam run --config` in the config's folder without the unsafe flag", async () => {
    const f = setup();
    const { watch } = f.create();
    expect(watch).toMatchObject({ enabled: false, nextFireAt: null, alert: { host: "hooks.example.test" }, unsafeNoIsolation: false });
    expect(JSON.stringify(watch)).not.toContain("abc");
    await f.watches.tick(Date.parse("2026-12-10T00:00:00Z"));
    expect(f.started).toHaveLength(0);
    const on = f.enable(watch);
    expect(on.nextFireAt).toBe("2026-12-09T10:05:00.000Z");
    await f.watches.tick(Date.parse("2026-12-09T10:04:59Z"));
    expect(f.started).toHaveLength(0);
    await f.watches.tick(Date.parse("2026-12-09T10:05:00Z"));
    expect(f.started).toHaveLength(1);
    expect(f.started[0]!.args).toEqual(["0.js", "redteam", "run", "--config", "redteam.yaml"]);
    expect(f.started[0]!.cwd).toBe(f.root);
    expect(f.watches.list("s1")[0]).toMatchObject({ nextFireAt: "2026-12-09T10:10:00.000Z", history: [{ status: "running", trigger: "schedule" }] });
    // The same watch never runs twice at once.
    expect(f.watches.handle(f.sentinel, `${watch.id}/run`, "POST", {}).data).toMatchObject({ outcome: { status: "skipped" } });
    await f.finishWithB();
  });

  it("passes --unsafe-no-isolation only when ticked, and a paused Sentinel does not fire", async () => {
    const f = setup({ status: "paused" });
    const watch = f.enable(f.create({ unsafeNoIsolation: true }).watch);
    await f.watches.tick(Date.parse(watch.nextFireAt!));
    expect(f.started).toHaveLength(0);
    (f.sentinel as { status: string }).status = "active";
    await f.watches.tick(Date.parse("2026-12-09T10:10:00Z"));
    expect(f.started[0]!.args).toContain("--unsafe-no-isolation");
    await f.finishWithB();
  });

  it("records an error when the CLI asks for the unsafe flag", async () => {
    const f = setup();
    const { watch } = f.create({ alertUrl: null });
    f.watches.handle(f.sentinel, `${watch.id}/run`, "POST", {});
    f.started[0]!.process.stderr.write("This config has an agent target; pass --unsafe-no-isolation to run it.\n");
    await f.started[0]!.process.close(1);
    await f.watches.settled();
    expect(f.watches.list("s1")[0]!.history[0]).toMatchObject({ status: "error", trigger: "manual", reasons: [expect.stringMatching(/unsafe/)] });
  });
});

describe("red team watch: regression and alert", () => {
  it("compares with the previous run of the config, records the outcome with a link and alerts once", async () => {
    const f = setup();
    const { watch } = f.create();
    f.watches.handle(f.sentinel, `${watch.id}/run`, "POST", {});
    await f.finishWithB();
    const outcome = f.watches.list("s1")[0]!.history[0]!;
    expect(outcome).toMatchObject({ status: "regressed", runId: B, previousRunId: A, regressions: 1, fixes: 1, byCategory: [{ category: "Injection", count: 1 }], alert: "sent", link: `/redteam/runs/${B}?config=redteam.yaml`, reasons: ["1 new failure"] });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = f.fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://hooks.example.test/T1/abc");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const sent = JSON.parse(String(init!.body)) as { text: string; alert: Record<string, unknown> };
    expect(sent.text).toMatch(/^Red team regression: Nightly · redteam\.yaml · pass /);
    expect(sent.text).toContain("1 new failure: Injection 1");
    expect(sent.alert).toMatchObject({ event: "redteam.regression", runId: B, previousRunId: A, newFailures: 1 });
    expect(String(init!.body)).not.toMatch(/CANARY|evil@/);
  });

  it("does not alert when nothing regressed, when the Sentinel is quiet, or reports a refused alert", async () => {
    const quiet = setup({ quiet: true });
    const q = quiet.create().watch;
    quiet.watches.handle(quiet.sentinel, `${q.id}/run`, "POST", {});
    await quiet.finishWithB();
    expect(quiet.watches.list("s1")[0]!.history[0]!.alert).toBe("quiet");
    expect(quiet.fetch).not.toHaveBeenCalled();

    const refused = setup({ ok: false });
    const r = refused.create().watch;
    refused.watches.handle(refused.sentinel, `${r.id}/run`, "POST", {});
    await refused.finishWithB();
    expect(refused.watches.list("s1")[0]!.history[0]!.alert).toBe("failed");

    const clean = setup();
    const c = clean.create({ failOn: { regressions: false } }).watch;
    clean.watches.handle(clean.sentinel, `${c.id}/run`, "POST", {});
    await clean.finishWithB();
    expect(clean.watches.list("s1")[0]!.history[0]).toMatchObject({ status: "passed", regressions: 1 });
    expect(clean.fetch).not.toHaveBeenCalled();
  });

  it("applies max hit rate and min pass, and passes with no previous run", () => {
    const b = run(B);
    expect(evaluateRun(b, undefined, FailOnSchema.parse({}), "redteam.yaml")).toMatchObject({ status: "passed", regressions: 0, byCategory: [] });
    expect(evaluateRun(b, run(A), FailOnSchema.parse({ regressions: false, maxHitRate: 10 }), "x.yaml").reasons).toEqual([expect.stringMatching(/^hit rate [\d.]+% > 10%$/)]);
    expect(evaluateRun(b, run(A), FailOnSchema.parse({ regressions: false, minPass: 90 }), "x.yaml").reasons).toEqual([expect.stringMatching(/^pass [\d.]+% < 90%$/)]);
    expect(evaluateRun(b, run(A), FailOnSchema.parse({ regressions: false, minPass: 0, maxHitRate: 100 }), "x.yaml").status).toBe("passed");
  });

  it("fails on a pass rate drop beyond maxPassDrop points against the previous run", () => {
    const a = run(A), b = run(B);
    const previous = { ...a, pass: 9, fail: 1 }, current = { ...b, pass: 6, fail: 4 };
    expect(evaluateRun(current, previous, FailOnSchema.parse({ regressions: false, maxPassDrop: 20 }), "x.yaml").reasons).toEqual(["pass fell 30 pts (90% to 60%) > 20 pts"]);
    expect(evaluateRun(current, previous, FailOnSchema.parse({ regressions: false, maxPassDrop: 30 }), "x.yaml").status).toBe("passed");
    expect(evaluateRun(current, undefined, FailOnSchema.parse({ regressions: false, maxPassDrop: 0 }), "x.yaml").status).toBe("passed");
  });

  it("builds a compact payload with the pass rate before and after", () => {
    const outcome: Outcome = { at: "2026-12-09T10:00:00Z", trigger: "schedule", status: "regressed", runId: B, previousRunId: A, passRate: 50, previousPassRate: 66.7, regressions: 3, byCategory: [{ category: "Injection", count: 2 }, { category: "PII", count: 1 }], reasons: ["3 new failures"], link: `/redteam/runs/${B}?config=a.yaml` };
    const payload = alertPayload({ id: "s1", name: "Nightly‮" }, { id: "rtw_0", config: "a.yaml", kind: "run" }, outcome);
    expect(payload.text).toBe(`Red team regression: Nightly · a.yaml · pass 50% (was 66.7%) · 3 new failures: Injection 2, PII 1 · 3 new failures · /redteam/runs/${B}?config=a.yaml`);
    expect(payload.alert).toMatchObject({ passRate: 50, previousPassRate: 66.7, newFailures: 3, byCategory: outcome.byCategory });
  });
});

describe("red team watch: routes", () => {
  it("refuses non-owners, paths outside the project, plain http alerts and unknown fields", () => {
    const f = setup();
    const body = { config: "redteam.yaml", kind: "run", schedule: { frequency: "daily", time: "02:00" } };
    expect(() => f.watches.handle(f.sentinel, "", "POST", body, "editor")).toThrow(/owner/);
    expect(() => f.watches.handle(f.sentinel, "", "POST", { ...body, config: "../x.yaml" })).toThrow(/inside the project/);
    expect(() => f.watches.handle(f.sentinel, "", "POST", { ...body, config: "missing.yaml" })).toThrow(/does not exist/);
    expect(() => f.watches.handle(f.sentinel, "", "POST", { ...body, alertUrl: "http://hooks.example.test/x" })).toThrow(/https/);
    expect(() => f.watches.handle(f.sentinel, "", "POST", { ...body, shell: "rm" })).toThrow();
    expect(f.watches.handle(f.sentinel, "", "POST", { ...body, alertUrl: "http://localhost:9/x" }, "owner").status).toBe(201);
    expect(f.watches.handle(f.sentinel, "", "GET", undefined, "viewer").data).toMatchObject({ watches: [{ config: "redteam.yaml" }] });
  });

  it("turns off when what runs or where alerts go changes; schedule edits keep it on; delete removes it", () => {
    const f = setup();
    let watch = f.enable(f.create().watch);
    watch = (f.watches.handle(f.sentinel, watch.id, "PATCH", { version: watch.version, schedule: { frequency: "hourly", time: "00:15" } }).data as { watch: WatchView }).watch;
    expect(watch.enabled).toBe(true);
    watch = (f.watches.handle(f.sentinel, watch.id, "PATCH", { version: watch.version, unsafeNoIsolation: true }).data as { watch: WatchView }).watch;
    expect(watch).toMatchObject({ enabled: false, nextFireAt: null, unsafeNoIsolation: true });
    expect(() => f.watches.handle(f.sentinel, watch.id, "PATCH", { version: 1, enabled: true })).toThrow(/changed/);
    expect(f.watches.handle(f.sentinel, watch.id, "DELETE", undefined).status).toBe(200);
    expect(f.watches.list("s1")).toEqual([]);
  });

  it("is reachable through the Sentinel routes, survives a restart, and goes with its Sentinel", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-watch-svc-")));
    dirs.push(root);
    writeFileSync(join(root, "redteam.yaml"), "version: 1\n");
    const file = join(root, "watches.json");
    const make = () => new WebSentinelService({ dbPath: join(root, "control.db"), missions: { create: () => ({ id: "m" }), send: async () => ({}), pendingDecisions: () => 0 }, persistentThread: () => false,
      redteam: { create: deps => new SentinelRedteam({ ...deps, root, jobs: new RedteamJobs({ spawn: () => new FakeProcess() }), file }) } });
    let service = make();
    const call = async (method: string, path: string, body?: unknown) => { const url = new URL(`http://localhost${path}`); return (await service.handle(url.pathname, method, body, url.searchParams))!; };
    const created = (await call("POST", "/api/console/sentinels", { name: "Nightly" })).data as { sentinel: Sentinel };
    const base = `/api/console/sentinels/${created.sentinel.id}/redteam`;
    const made = await call("POST", base, { config: "redteam.yaml", kind: "evals", schedule: { frequency: "weekly", time: "03:00", weekday: 1 } });
    expect(made.status).toBe(201);
    expect((await call("POST", base, { config: "/etc/passwd", kind: "run", schedule: { frequency: "hourly" } })).status).toBe(400);
    await service.dispose();
    service = make();
    expect((await call("GET", base)).data).toMatchObject({ watches: [{ kind: "evals", config: "redteam.yaml" }] });
    await call("DELETE", `/api/console/sentinels/${created.sentinel.id}?version=${created.sentinel.version}`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ watches: [] });
    await service.dispose();
  });
});
