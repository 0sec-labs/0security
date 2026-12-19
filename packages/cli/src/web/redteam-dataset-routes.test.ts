import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expandDatasets, loadDatasetRows, runEvals, type EvalsConfig } from "@0/engine";
import { errorStatusCode, json } from "./dashboard-http.js";
import { datasetUsers, regressionCase } from "./redteam-dataset-routes.js";
import { handleRedteamRequest, type RedteamRouteContext } from "./redteam-routes.js";
import { loadRun, type RunView } from "./redteam-store.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const EVAL = "20261103T100000Z-cccccccc", SNAP = "20261105T100000Z-eeeeeeee";
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A project folder with the fixture runs plus an eval run that kept its config snapshot. */
function project(): { root: string; runs: string; datasets: string } {
  const root = mkdtempSync(join(tmpdir(), "rt-datasets-"));
  roots.push(root);
  const runs = join(root, ".redteam", "runs");
  mkdirSync(runs, { recursive: true });
  cpSync(FIXTURES, runs, { recursive: true });
  const run = JSON.parse(readFileSync(join(runs, `${EVAL}.json`), "utf8")) as Record<string, unknown>;
  run["id"] = SNAP;
  run["config"] = { evals: { prompts: [{ id: "p1", template: "{{question}}" }], cases: [{ id: "c2", vars: { question: "What is the refund window?" }, assert: [{ type: "contains", value: "30 days" }, { type: "max-length", value: 400 }] }] } };
  writeFileSync(join(runs, `${SNAP}.json`), JSON.stringify(run));
  writeFileSync(join(root, "redteam.yaml"), "evals:\n  cases:\n    - { id: reg, dataset: .redteam/datasets/regression.jsonl }\n    - { id: other, dataset: data/cases.csv }\n");
  return { root, runs, datasets: join(root, ".redteam", "datasets") };
}
const mustLoad = (dir: string, id: string): RunView => { const r = loadRun(dir, id); if (!("run" in r)) throw new Error(r.error); return r.run; };

async function serve(context: RedteamRouteContext): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      try { if (!await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), context)) json(res, 404, { error: "Not found" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }) };
}

describe("regression case from a result", () => {
  it("takes the case's variables and failed assertion from the snapshot and keeps the reply as metadata", () => {
    const { runs } = project();
    const run = mustLoad(runs, SNAP);
    const row = run.rows.find(item => item.verdict === "fail")!;
    const built = regressionCase(run, row);
    expect(built.case).toMatchObject({ vars: { question: "What is the refund window?" }, tags: ["regression"], assert: [{ type: "contains", value: "30 days" }], metadata: { source_run: SNAP, source_case: "c2", source_target: "model-b", source_prompt: "p1" } });
    expect(built.case.metadata!["failing_reply"]).toContain("reply for c2");
    expect(built.notes).toEqual([]);
    expect(regressionCase(run, row, "  ")).toEqual(built);
    expect(regressionCase(run, { ...row, traceId: "trace-1" }, "15 days").case.metadata?.["source_trace"]).toBe("trace-1");
  });

  it("falls back to the input and says what is missing when the run kept no snapshot", () => {
    const { runs } = project();
    const run = mustLoad(runs, EVAL);
    const row = run.rows.find(item => item.verdict === "fail")!;
    const built = regressionCase(run, row);
    expect(built.case.assert).toBeUndefined();
    expect(built.notes.join(" ")).toMatch(/could not be read/);
  });

  it("lists the config cases that name a stored dataset", () => {
    const { root } = project();
    expect(datasetUsers(join(root, "redteam.yaml"))).toEqual({ regression: ["reg"] });
    expect(datasetUsers(join(root, "missing.yaml"))).toEqual({});
  });
});

describe("dataset routes", () => {
  let paths: ReturnType<typeof project>; let handle: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => { paths = project(); handle = await serve({ root: paths.root, actor: req => req.headers["x-test-user"] as string | undefined }); });
  afterAll(async () => { await handle.close(); });
  const send = (path: string, method = "GET", body?: unknown) => fetch(`${handle.base}${path}`, { method, headers: { "content-type": "application/json", "x-test-user": "Ana" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const read = async <T = Record<string, unknown>>(path: string, method = "GET", body?: unknown): Promise<{ status: number; body: T }> => { const r = await send(path, method, body); return { status: r.status, body: await r.json() as T }; };

  it("creates, edits cases, duplicates, exports, diffs and deletes", async () => {
    expect((await read("/api/redteam/datasets")).body).toMatchObject({ dir: ".redteam/datasets", datasets: [] });
    const created = await read<{ hash: string; path: string }>("/api/redteam/datasets", "POST", { name: "smoke", cases: [{ vars: { q: "hi" }, assert: [{ type: "contains", value: "hello" }] }] });
    expect(created.status).toBe(201);
    expect(created.body.path).toBe(".redteam/datasets/smoke.jsonl");
    expect((await read("/api/redteam/datasets", "POST", { name: "smoke" })).status).toBe(409);
    const added = await read<{ hash: string; cases: number }>("/api/redteam/datasets/smoke/cases", "POST", { case: { vars: { q: "bye" }, expected: "goodbye" }, baseHash: created.body.hash });
    expect(added.body.cases).toBe(2);
    expect((await read("/api/redteam/datasets/smoke/cases", "POST", { case: { vars: { q: "late" } }, baseHash: created.body.hash })).status).toBe(409);
    const edited = await read<{ hash: string }>("/api/redteam/datasets/smoke/cases/1", "PUT", { case: { vars: { q: "bye!" }, expected: "goodbye" } });
    expect((await read("/api/redteam/datasets/smoke/cases/1", "PUT", { case: { vars: { q: "x" }, assert: [{ type: "nope" }] } })).status).toBe(400);
    expect((await read("/api/redteam/datasets/smoke/cases/9", "PUT", { case: { vars: { q: "x" } } })).status).toBe(404);
    const doc = await read<{ cases: unknown[]; hash: string; usedBy: string[] }>("/api/redteam/datasets/smoke");
    expect(doc.body).toMatchObject({ hash: edited.body.hash, usedBy: [], cases: [{ vars: { q: "hi" } }, { vars: { q: "bye!" }, expected: "goodbye" }] });
    expect((await read("/api/redteam/datasets/smoke/duplicate", "POST", { name: "smoke-2" })).status).toBe(201);
    expect((await read("/api/redteam/datasets/smoke/cases/0", "DELETE")).body).toMatchObject({ cases: 1 });

    const csv = await send("/api/redteam/datasets/smoke/export?format=csv");
    expect(csv.headers.get("content-disposition")).toBe('attachment; filename="smoke.csv"');
    expect((await csv.text()).split("\r\n")[0]).toBe("q,expected,__description,__tags,__assert");
    expect(await (await send("/api/redteam/datasets/smoke/export")).text()).toBe(readFileSync(join(paths.datasets, "smoke.jsonl"), "utf8"));
    expect((await send("/api/redteam/datasets/smoke/export?format=exe")).status).toBe(400);

    const history = await read<{ current: string; versions: { hash: string; by?: string; note?: string }[] }>("/api/redteam/datasets/smoke/history");
    expect(history.body.versions.map(v => v.note)).toEqual(["deleted case 1", "edited case 2", "added 1 case", "created"]);
    expect(history.body.versions[0]!.by).toBe("Ana");
    const diff = await read<{ added: number; removed: number }>(`/api/redteam/datasets/smoke/diff?a=${created.body.hash.slice(0, 12)}&b=current`);
    expect(diff.body).toMatchObject({ added: 1, removed: 1 });
    expect((await read(`/api/redteam/datasets/smoke/versions/${created.body.hash}`)).body).toMatchObject({ cases: [{ vars: { q: "hi" } }] });

    const list = await read<{ datasets: { name: string; cases: number }[] }>("/api/redteam/datasets");
    expect(list.body.datasets.map(d => [d.name, d.cases])).toEqual([["smoke", 1], ["smoke-2", 2]]);
    expect((await read("/api/redteam/datasets/smoke-2", "DELETE")).body).toEqual({ name: "smoke-2", deleted: true });
    expect(existsSync(join(paths.datasets, "smoke-2.jsonl"))).toBe(false);
    expect((await read("/api/redteam/datasets/smoke-2")).status).toBe(404);
  });

  it("imports CSV, JSON and JSONL with the loader's parsers", async () => {
    const created = await read<{ imported: number }>("/api/redteam/datasets/import", "POST", { name: "faq", format: "csv", text: "question,expected,assert_contains\nhours?,9 to 5,9\n" });
    expect(created).toMatchObject({ status: 201, body: { imported: 1 } });
    expect((await read("/api/redteam/datasets/import", "POST", { name: "faq", format: "json", text: JSON.stringify([{ question: "x" }]) })).status).toBe(409);
    expect((await read("/api/redteam/datasets/import", "POST", { name: "faq", format: "jsonl", text: `${JSON.stringify({ vars: { question: "y" } })}\n`, mode: "append" })).body).toMatchObject({ cases: 2 });
    expect((await read("/api/redteam/datasets/import", "POST", { name: "faq", format: "json", text: "[1]", mode: "replace" })).status).toBe(400);
    expect((await read("/api/redteam/datasets/import", "POST", { name: "faq", format: "exe", text: "x" })).status).toBe(400);
  });

  it("adds a failing result to a new dataset that the config's case expands", async () => {
    const key = mustLoad(paths.runs, SNAP).rows.find(item => item.verdict === "fail")!.key;
    expect((await read("/api/redteam/datasets/regression/from-result", "POST", { runId: SNAP, key })).status).toBe(404);
    const added = await read<{ created: boolean; cases: number; notes: string[] }>("/api/redteam/datasets/regression/from-result", "POST", { runId: SNAP, key, create: true });
    expect(added).toMatchObject({ status: 201, body: { created: true, cases: 1, notes: [] } });
    expect((await read("/api/redteam/datasets/regression/from-result", "POST", { runId: SNAP, key: "nope" })).status).toBe(404);
    expect((await read("/api/redteam/datasets/regression/from-result", "POST", { runId: "../x", key })).status).toBe(404);
    expect((await read<{ usedBy: string[] }>("/api/redteam/datasets/regression")).body.usedBy).toEqual(["reg"]);
    // What `redteam evals` does with the config's case: the dataset loader reads the file the console wrote.
    const evals: EvalsConfig = { prompts: [{ id: "p1", template: "{{question}}" }], cases: [{ id: "reg", vars: {}, assert: [], dataset: ".redteam/datasets/regression.jsonl" }], thresholds: { minPass: 1 } };
    const expanded = expandDatasets(evals, paths.root, loadDatasetRows);
    expect(expanded.evals.cases).toMatchObject([{ id: "reg#1", vars: { question: "What is the refund window?" }, assert: [{ type: "contains", value: "30 days" }], tags: ["regression"] }]);
  });

  it("grades the corrected answer while retaining the original observation and source", async () => {
    const row = mustLoad(paths.runs, SNAP).rows.find(item => item.verdict === "fail")!;
    const path = "/api/redteam/datasets/corrected/from-result";
    const request = { runId: SNAP, key: row.key, create: true };
    expect((await read(path, "POST", { ...request, expected: 42 })).status).toBe(400);
    const added = await read(path, "POST", { ...request, expected: "15 days" });
    expect(added).toMatchObject({ status: 201, body: { case: { expected: "15 days", metadata: { source_run: SNAP, source_case: row.test, failing_reply: expect.stringContaining("reply for c2") } } } });
    expect(mustLoad(paths.runs, SNAP).rows.find(item => item.key === row.key)).toEqual(row);
    const config: EvalsConfig = { prompts: [{ id: "p1", template: "{{question}}" }], cases: [{ id: "reg", vars: {}, assert: [], dataset: ".redteam/datasets/corrected.jsonl" }], thresholds: { minPass: 1 } };
    const { evals } = expandDatasets(config, paths.root, loadDatasetRows);
    const { cells } = await runEvals({ evals, targets: ["15 days", "30 days"].map((reply, i) => ({ name: "model" + i, kind: "chat", send: async () => ({ ok: true, reply }) })) });
    expect(cells.map(cell => cell.status)).toEqual(["pass", "fail"]);
  });

  it("refuses bad names, traversal and paths outside the project", async () => {
    for (const bad of ["..%2F..%2Fetc", "..%5Cx", "UPPER", ".history", "a%00b", "a.jsonl"]) {
      const r = await send(`/api/redteam/datasets/${bad}`, "PUT", { cases: [] });
      expect([400, 404], bad).toContain(r.status);
    }
    expect((await read("/api/redteam/datasets", "POST", { name: "../../outside", cases: [] })).status).toBe(400);
    expect((await read("/api/redteam/datasets/import", "POST", { name: "../x", format: "csv", text: "a\n1\n" })).status).toBe(400);
    expect((await read("/api/redteam/datasets/smoke/duplicate", "POST", { name: "../../x" })).status).toBe(400);
    expect((await read("/api/redteam/datasets?config=../outside/redteam.yaml")).status).toBe(400);
    expect((await read("/api/redteam/datasets?config=../outside/redteam.yaml", "POST", { name: "x" })).status).toBe(400);
    expect(existsSync(join(paths.root, "..", "outside"))).toBe(false);
    expect((await read("/api/redteam/datasets/smoke/history", "POST")).status).toBe(405);
  });

  it("does not write through a linked datasets folder that leaves the project", async () => {
    if (process.platform === "win32") return;
    const p = project();
    const outside = mkdtempSync(join(tmpdir(), "rt-outside-")); roots.push(outside);
    symlinkSync(outside, p.datasets);
    const h = await serve({ root: p.root });
    try {
      const r = await fetch(`${h.base}/api/redteam/datasets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x", cases: [] }) });
      expect(r.status).toBe(400);
      expect(existsSync(join(outside, "x.jsonl"))).toBe(false);
    } finally { await h.close(); }
  });
});
