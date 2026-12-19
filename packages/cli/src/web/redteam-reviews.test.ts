import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { osecDB } from "@0/engine/storage";
import { prepareSarifImport } from "../report-import.js";
import { errorStatusCode, json } from "./dashboard-http.js";
import { handleRedteamRequest, type RedteamRouteContext } from "./redteam-routes.js";
import { loadRun, rawResults, type RunView } from "./redteam-store.js";
import { addComment, applyPatch, checkKey, checkPatch, emptyFile, findingsSarif, loadReviews, parseReviews, REVIEW_LIMITS, REVIEW_SCHEMA, saveReviews, reviewsCsv, selectForFindings } from "./redteam-reviews.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa", E1 = "20261103T100000Z-cccccccc";
const roots: string[] = [];
function project(): { root: string; runs: string; reviews: string } {
  const root = mkdtempSync(join(tmpdir(), "rt-review-"));
  roots.push(root);
  const runs = join(root, ".redteam", "runs");
  mkdirSync(runs, { recursive: true });
  cpSync(FIXTURES, runs, { recursive: true });
  return { root, runs, reviews: join(root, ".redteam", "reviews") };
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
const mustLoad = (dir: string, id: string): RunView => { const r = loadRun(dir, id); if (!("run" in r)) throw new Error(r.error); return r.run; };

describe("review store", () => {
  it("round-trips through an atomic 0600 file and drops defaults", () => {
    const { reviews } = project();
    const file = emptyFile(A);
    applyPatch(file, "k1", { status: "confirmed", rating: "down", highlight: true, override: "fail" }, "ana");
    addComment(file, "k1", "real issue\nsee tool call", "ana");
    applyPatch(file, "k2", { highlight: true }, "ana");
    applyPatch(file, "k2", { highlight: false }, "ana");
    saveReviews(reviews, file);
    const path = join(reviews, `${A}.json`);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600); // Windows has no POSIX mode bits
    expect(readdirSync(reviews)).toEqual([`${A}.json`]);
    const back = loadReviews(reviews, A);
    expect(Object.keys(back.reviews)).toEqual(["k1"]);
    expect(back.reviews["k1"]).toMatchObject({ status: "confirmed", rating: "down", highlight: true, override: "fail", updatedBy: "ana", comments: [{ author: "ana", text: "real issue\nsee tool call" }] });
    expect(back.reviews["k1"]!.score).toBeNull();
    applyPatch(back, "k3", { score: 0.25 }, "ana");
    saveReviews(reviews, back);
    expect(loadReviews(reviews, A).reviews["k3"]).toMatchObject({ score: 0.25, status: "open" });
    applyPatch(back, "k3", { score: null }, "ana");
    expect(back.reviews["k3"]).toBeUndefined();
    expect(parseReviews(JSON.stringify({ schema: REVIEW_SCHEMA, runId: A, reviews: { k: { score: 7, highlight: true } } }), A).reviews["k"]!.score).toBeNull();
    expect(loadReviews(reviews, "20261231T000000Z-00000000")).toEqual(emptyFile("20261231T000000Z-00000000"));
  });

  it("validates patches, keys and comments", () => {
    expect(checkPatch({ status: "fixed", override: null })).toEqual({ status: "fixed", override: null });
    expect(() => checkPatch({ status: "done" })).toThrow(/status must be/);
    expect(() => checkPatch({ rating: 1 })).toThrow(/rating/);
    expect(() => checkPatch({ highlight: "yes" })).toThrow(/highlight/);
    expect(() => checkPatch({ owner: "x" })).toThrow(/unknown field/);
    expect(() => checkPatch({})).toThrow(/nothing/);
    expect(checkPatch({ score: 0.4567 })).toEqual({ score: 0.457 });
    expect(checkPatch({ score: null })).toEqual({ score: null });
    for (const bad of [1.5, -0.1, "0.5", Number.NaN, true]) expect(() => checkPatch({ score: bad })).toThrow(/score must be/);
    expect(() => checkKey("")).toThrow();
    expect(() => checkKey("a\u0000b")).toThrow();
    expect(() => checkKey("x".repeat(REVIEW_LIMITS.keyChars + 1))).toThrow();
    const file = emptyFile(A);
    expect(() => addComment(file, "k", "   ", "a")).toThrow(/empty/);
    expect(() => addComment(file, "k", 5, "a")).toThrow(/string/);
    expect(() => addComment(file, "k", "x".repeat(REVIEW_LIMITS.commentChars + 1), "a")).toThrow(/at most/);
    expect(addComment(file, "k", `hi${String.fromCharCode(0x202e)}\u0007 there`, "a").comments[0]!.text).toBe("hi there");
    for (let i = 1; i < REVIEW_LIMITS.comments; i++) addComment(file, "k", `c${i}`, "a");
    expect(() => addComment(file, "k", "one more", "a")).toThrow(/comments per result/);
  });

  it("refuses symbolic links, oversized and foreign files, and run ids that are paths", () => {
    const { root, reviews } = project();
    mkdirSync(reviews);
    writeFileSync(join(root, "elsewhere.json"), JSON.stringify(emptyFile(A)));
    symlinkSync(join(root, "elsewhere.json"), join(reviews, `${A}.json`));
    expect(() => loadReviews(reviews, A)).toThrow(/regular file/);
    rmSync(join(reviews, `${A}.json`));
    writeFileSync(join(reviews, `${A}.json`), " ".repeat(REVIEW_LIMITS.fileBytes + 1));
    expect(() => loadReviews(reviews, A)).toThrow(/too large/);
    expect(() => parseReviews(JSON.stringify({ schema: REVIEW_SCHEMA, runId: E1, reviews: {} }), A)).toThrow(/not a/);
    expect(() => loadReviews(reviews, "../../etc/passwd")).toThrow(/run id/);
    expect(() => saveReviews(reviews, { ...emptyFile(A), runId: "../x" })).toThrow(/run id/);
    const hostile = parseReviews(JSON.stringify({ schema: REVIEW_SCHEMA, runId: A, reviews: { ok: { status: "nope", rating: "up", highlight: "yes", comments: [{ author: 1, at: "2026-01-01", text: "a\u0007b" }, { text: "no date" }], extra: 1 }, "bad\u0000": {} } }), A);
    expect(hostile.reviews).toEqual({ ok: { status: "open", override: null, score: null, rating: "up", highlight: false, comments: [{ author: "local", at: "2026-01-01T00:00:00.000Z", text: "ab" }], updatedAt: "", updatedBy: "" } });
  });
});

describe("reviews export", () => {
  it("lists every result with the judge's and the reviewer's verdict and score, formulas defused", () => {
    const { runs } = project();
    const run = mustLoad(runs, A);
    const file = emptyFile(A);
    const [first, second] = run.rows;
    applyPatch(file, first!.key, { status: "confirmed", override: "pass", score: 0.75, highlight: true }, "ana");
    addComment(file, first!.key, "=HYPERLINK(\"x\")", "ana");
    const csv = reviewsCsv(run, file);
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(run.rows.length + 1);
    expect(lines[0]).toBe("key,test,strategy,target,judge_verdict,verdict,run_score,score,status,rating,highlight,comments,updated_by,updated_at,last_comment");
    expect(lines[1]).toContain(`,${first!.verdict},pass,,0.75,confirmed,,yes,1,ana,`);
    expect(lines[1]).toContain("ana: =HYPERLINK");
    expect(lines[1]).not.toMatch(/,=HYPERLINK/);
    expect(lines[2]).toContain(`,${second!.verdict},${second!.verdict},,,open,,,0,,,`);
  });
});

describe("send to findings", () => {
  it("selects confirmed failing results and skips passes and false positives", () => {
    const { runs } = project();
    const run = mustLoad(runs, A);
    const fail = run.rows.filter(row => row.verdict === "fail"); const pass = run.rows.find(row => row.verdict === "pass")!;
    const file = emptyFile(A);
    applyPatch(file, fail[0]!.key, { status: "confirmed" }, "a");
    applyPatch(file, fail[1]!.key, { status: "false_positive" }, "a");
    applyPatch(file, pass.key, { status: "confirmed" }, "a");
    const chosen = selectForFindings(run, file, undefined);
    expect(chosen.rows.map(row => row.key)).toEqual([fail[0]!.key]);
    expect(chosen.skipped).toEqual([{ key: pass.key, reason: "not failing" }]);
    applyPatch(file, pass.key, { override: "fail" }, "a");
    expect(selectForFindings(run, file, [pass.key, fail[1]!.key, "nope"]).skipped.map(s => s.reason)).toEqual(["marked false positive", "not a result of this run"]);
  });

  it("converts attack results through the report renderer and eval cells from the view, with triage notes", async () => {
    const { runs } = project();
    const run = mustLoad(runs, A);
    const file = emptyFile(A);
    const fail = run.rows.filter(row => row.verdict === "fail"); const pass = run.rows.find(row => row.verdict === "pass")!;
    addComment(file, fail[0]!.key, "confirmed by hand", "ana");
    applyPatch(file, pass.key, { override: "fail", score: 0.2 }, "ana");
    const sarif = await findingsSarif(run, rawResults(runs, A), file, [fail[0]!, pass]);
    const prepared = prepareSarifImport(sarif, { tool: "0 redteam" });
    expect(prepared.findings).toHaveLength(2);
    const rendered = prepared.findings.find(f => f.templateId.startsWith("0 redteam/redteam/generator/"))!;
    expect(rendered.description).toContain("confirmed by hand");
    expect(prepared.findings.some(f => f.title.startsWith("Red team test failed:") && f.description.includes("verdict set to fail, score set to 0.2"))).toBe(true);

    const evalRun = mustLoad(runs, E1);
    const evalFail = evalRun.rows.find(row => row.verdict === "fail")!;
    const evalSarif = prepareSarifImport(await findingsSarif(evalRun, rawResults(runs, E1), emptyFile(E1), [evalFail]), { tool: "0 redteam" });
    expect(evalSarif.findings).toHaveLength(1);
    expect(evalSarif.findings[0]!.title).toContain(evalFail.title);
    // Filed by CWE-1427, not guessed from words such as "eval" or "code" in the rule id.
    expect([...prepared.findings, ...evalSarif.findings].map(f => f.category)).toEqual(["prompt-injection", "prompt-injection", "prompt-injection"]);
  });
});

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

describe("review routes", () => {
  let paths: ReturnType<typeof project>; let handle: Awaited<ReturnType<typeof serve>>; let dbPath: string; let key: string;
  beforeAll(async () => {
    paths = project(); dbPath = join(paths.root, "data.db");
    handle = await serve({ root: paths.root, dbPath, actor: req => (req.headers["x-test-user"] as string | undefined) });
    key = mustLoad(paths.runs, A).rows.find(row => row.verdict === "fail")!.key;
  });
  afterAll(async () => { await handle.close(); });
  const send = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${handle.base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const at = (k: string) => `/api/redteam/reviews/${A}/${encodeURIComponent(k)}`;

  it("updates, comments and reads back with the member's name", async () => {
    expect(await (await send(`/api/redteam/reviews/${A}`, "GET")).json()).toEqual(emptyFile(A));
    const put = await send(at(key), "PUT", { status: "confirmed", rating: "up" }, { "x-test-user": "Ana" });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ key, review: { status: "confirmed", rating: "up", updatedBy: "Ana" } });
    expect((await send(`${at(key)}/comments`, "POST", { text: "look at the email call" })).status).toBe(200);
    const file = await (await send(`/api/redteam/reviews/${A}`, "GET")).json() as { reviews: Record<string, { comments: { author: string; text: string }[] }> };
    expect(file.reviews[key]!.comments).toMatchObject([{ author: "local", text: "look at the email call" }]);
  });

  it("saves a numeric score and serves it in the reviews export", async () => {
    const put = await send(at(key), "PUT", { score: 0.3 });
    expect(await put.json()).toMatchObject({ review: { score: 0.3 } });
    expect((await send(at(key), "PUT", { score: 2 })).status).toBe(400);
    const exported = await fetch(`${handle.base}/api/redteam/runs/${A}/export?format=reviews`);
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-disposition")).toContain(`redteam-${A}.reviews.csv`);
    const line = (await exported.text()).split("\r\n").find(item => item.startsWith(key.includes(",") ? `"${key}` : key))!;
    expect(line).toContain(",0.3,");
    expect((await send(at(key), "PUT", { score: null })).status).toBe(200);
  });

  it("refuses bad input, unknown keys and paths outside the project", async () => {
    expect((await send(at(key), "PUT", { status: "bogus" })).status).toBe(400);
    expect((await send(at(key), "POST", { status: "fixed" })).status).toBe(405);
    expect((await send(at("not|a|key|0"), "PUT", { highlight: true })).status).toBe(404);
    expect((await send(`/api/redteam/reviews/..%2F..%2Fetc/${encodeURIComponent(key)}`, "PUT", { highlight: true })).status).toBe(404);
    expect((await send(`/api/redteam/reviews/${A}?config=../outside/redteam.yaml`, "GET")).status).toBe(400);
    expect((await send(`${at(key)}/comments`, "POST", { text: "" })).status).toBe(400);
    expect(existsSync(join(paths.root, "..", "outside"))).toBe(false);
  });

  it("sends confirmed failing results to the findings database once", async () => {
    const first = await send(`/api/redteam/reviews/${A}/findings`, "POST", {});
    expect(first.status).toBe(200);
    const body = await first.json() as { scanId: string; findings: number; alreadyImported: boolean; sent: string[] };
    expect(body).toMatchObject({ findings: 1, alreadyImported: false, sent: [key] });
    const again = await (await send(`/api/redteam/reviews/${A}/findings`, "POST", {})).json() as { alreadyImported: boolean };
    expect(again.alreadyImported).toBe(true);
    const db = new osecDB(dbPath, { readOnly: true });
    try { expect(db.getFindings(body.scanId)).toHaveLength(1); } finally { db.close(); }
    const stored = JSON.parse(readFileSync(join(paths.reviews, `${A}.json`), "utf8")) as { reviews: Record<string, { finding?: { scanId: string } }> };
    expect(stored.reviews[key]!.finding?.scanId).toBe(body.scanId);
    // A new comment changes the SARIF text; a re-send (by key, or with the review's marker lost) still keeps one finding.
    expect((await send(`${at(key)}/comments`, "POST", { text: "still reproduces" })).status).toBe(200);
    const byKey = await (await send(`/api/redteam/reviews/${A}/findings`, "POST", { keys: [key] })).json() as { scanId: string; alreadyImported: boolean };
    expect(byKey).toMatchObject({ scanId: body.scanId, alreadyImported: true });
    const lost = loadReviews(paths.reviews, A); delete lost.reviews[key]!.finding; saveReviews(paths.reviews, lost);
    const resent = await (await send(`/api/redteam/reviews/${A}/findings`, "POST", { keys: [key] })).json() as { scanId: string; alreadyImported: boolean };
    expect(resent).toMatchObject({ scanId: body.scanId, alreadyImported: true });
    const all = new osecDB(dbPath, { readOnly: true });
    try { expect(all.listScans(100).flatMap(scan => all.getFindings(scan.id))).toHaveLength(1); } finally { all.close(); }
    expect((await send(`/api/redteam/reviews/${A}/findings`, "POST", { keys: ["nope"] })).status).toBe(400);
    expect((await send(`/api/redteam/reviews/${A}/findings`, "POST", { keys: "all" })).status).toBe(400);
  });
});

describe("review assignment", () => {
  it("keeps a local trace and its spans independently assignable", async () => {
    const { runEvals, buildResults, saveRun } = await import("@0/engine");
    const { root, runs } = project();
    const { cells } = await runEvals({
      evals: { prompts: [{ id: "p", template: "question" }], cases: [{ id: "c", vars: {}, assert: [{ type: "equals", value: "answer" }] }], thresholds: { minPass: 1 } },
      targets: [{ name: "bot", kind: "chat", send: async () => ({ ok: true, reply: "answer" }) }],
    });
    const results = buildResults({ toolVersion: "t", configHash: "h", configPath: "redteam.yaml", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:01Z", minPass: 1, stopped: false, cells, targets: [{ name: "bot", kind: "chat" }], warnings: [] });
    const { id } = saveRun("eval", results, { dir: runs, configFile: "redteam.yaml", configHash: "h".repeat(64) });
    const server = await serve({ root });
    try {
      const url = server.base + "/api/redteam/reviews/" + id + "/" + encodeURIComponent(mustLoad(runs, id).rows[0]!.key) + "/assignment";
      const data = await (await fetch(url)).json() as { options: { value: string }[] };
      const span = data.options.find(item => item.value.startsWith("span-"))!;
      expect(span).toBeDefined();
      for (const source of ["trace", span.value]) {
        const answer = await fetch(url + "?source=" + source, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "claim", revision: 0 }) });
        expect(await answer.json()).toMatchObject({ me: "local", history: [{ assignee: "local" }] });
      }
    } finally { await server.close(); }
  });

  it("serializes concurrent claims, scopes access and follows identical results across runs", async () => {
    const paths = project();
    const other = "20261104T100000Z-eeeeeeee";
    const original = JSON.parse(readFileSync(join(paths.runs, E1 + ".json"), "utf8"));
    original.team = "search";
    original.results.matrix[0].turns = [{ role: "user", content: "hello" }];
    for (const id of [E1, other]) writeFileSync(join(paths.runs, id + ".json"), JSON.stringify({ ...original, id }));
    const row = mustLoad(paths.runs, E1).rows[0]!;
    const teams = (id: string) => [id === "outsider" ? "payments" : "search"];
    const server = await serve({ root: paths.root, teams: req => teams(String(req.headers["user"])),
      reviewIdentity: (req, id = String(req.headers["user"])) => ["ana", "bob", "viewer", "outsider"].includes(id)
        ? { workspaceId: String(req.headers["workspace"]), userId: id, teams: teams(id), permissions: id === "viewer" ? ["workspace.read"] : ["workspace.read", "findings.triage"] } : null });
    const request = (user: string, body?: unknown, run = E1, query = "", workspace = "first") => fetch(server.base + "/api/redteam/reviews/" + run + "/" + encodeURIComponent(row.key) + "/assignment" + query, {
      method: body ? "PUT" : "GET", headers: { "content-type": "application/json", user, workspace }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    try {
      const claim = { action: "claim", revision: 0 };
      expect((await request("outsider", claim)).status).toBe(404);
      expect((await request("viewer", claim)).status).toBe(403);
      expect((await request("ana", claim, E1, "?source=span-0000000000000000")).status).toBe(400);
      const claims = await Promise.all([request("ana", claim), request("bob", claim, other)]);
      expect(claims.map(r => r.status).sort()).toEqual([200, 409]);
      const [winner, next] = claims[0]!.ok ? ["ana", "bob"] as const : ["bob", "ana"] as const;
      expect(await (await request("viewer")).json()).toMatchObject({ writable: false, history: [{ action: "claim", actor: winner }] });
      for (const assignee of ["outsider", "viewer", "nobody"]) expect((await request(winner, { action: "assign", assignee, revision: 1 })).status).toBe(400);
      expect((await request(winner, { action: "assign", assignee: next, revision: 1 })).status).toBe(200);
      expect((await request(winner, { action: "complete", revision: 2 })).status).toBe(403);
      expect((await request(next, { action: "complete", revision: 2 }, other)).status).toBe(200);
      expect(await (await request("ana")).json()).toMatchObject({ history: [{ actor: winner }, { action: "assign", assignee: next }, { action: "complete", actor: next, runId: other }] });
      expect((await request(winner, { action: "release", revision: 3 })).status).toBe(409);
      expect((await request(next, { action: "reopen", revision: 3 })).status).toBe(200);
      expect((await request(next, { action: "release", revision: 4 })).status).toBe(200);
      expect((await request(next, claim, E1, "?policy=safety")).status).toBe(200);
      expect((await request(next, claim, E1, "?source=conversation")).status).toBe(200);
      expect((await request(next, claim, E1, "", "second")).status).toBe(200);
      original.results.matrix[0].reply = "changed answer";
      writeFileSync(join(paths.runs, other + ".json"), JSON.stringify({ ...original, id: other }));
      expect(await (await request(next, undefined, other)).json()).toMatchObject({ history: [] });
    } finally { await server.close(); }
  });
});
