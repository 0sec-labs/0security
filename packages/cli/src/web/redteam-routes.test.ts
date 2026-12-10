import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { parseConfigText, saveRun } from "@0/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerRedteamServeCommand } from "../commands/redteam-serve.js";
import { configFor, pageFor } from "../commands/redteam-console.js";
import { routePermission } from "../enterprise-bridge.js";
import { errorStatusCode, json } from "./dashboard-http.js";
import { isBrowserOnlyRoute } from "./privileged-routes.js";
import { handleRedteamRequest, resolveInProject, type RedteamRouteContext } from "./redteam-routes.js";
import { compareRuns, listRuns, loadRun, LIMITS, parseRun, type RunView } from "./redteam-store.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa", B = "20261102T100000Z-bbbbbbbb", E1 = "20261103T100000Z-cccccccc", E2 = "20261104T100000Z-dddddddd";
const fixture = (id: string) => readFileSync(join(FIXTURES, `${id}.json`), "utf8");
const mustLoad = (dir: string, id: string): RunView => { const r = loadRun(dir, id); if (!("run" in r)) throw new Error(r.error); return r.run; };

const roots: string[] = [];
function workDir(): string {
  const root = mkdtempSync(join(tmpdir(), "rt-serve-"));
  roots.push(root);
  const dir = join(root, ".redteam", "runs");
  mkdirSync(dir, { recursive: true });
  cpSync(FIXTURES, dir, { recursive: true });
  return dir;
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); rmSync(join(tmpdir(), "rt-setup-target.yaml"), { force: true }); });

/** A run file with one attack result whose strings are hostile. */
function hostileRun(id: string): string {
  const base = JSON.parse(fixture(A)) as { id: string; results: { results: Record<string, unknown>[] } };
  base.id = id;
  const first = base.results.results[0]!;
  first["title"] = "<script>alert(1)</script>" + String.fromCharCode(0x202e) + "\x07bell";
  first["target"] = "<img src=x onerror=alert(2)>";
  first["evidence"] = { calls: [{ seq: 1, tool: "<b>t</b>", privilege: "send", args: { token: "supersecretvalue123", note: "plain" } }], reads: [], judges: [{ judge: "deterministic", hit: true, reason: "api_key=sk-abcdefghijklmnop leaked" }], reply: "reply with ghp_abcdefghijklmnopqrstuvwxyz0123 inside" };
  return JSON.stringify(base);
}

describe("run store", () => {
  it("parses fixtures into rows with verdicts, rates and coverage", () => {
    const dir = workDir();
    const a = mustLoad(dir, A);
    expect(a.kind).toBe("attack");
    expect([a.total, a.fail, a.pass, a.inconclusive, a.rate]).toEqual([4, 2, 2, 0, 0.5]);
    expect(a.rows.find(row => row.test === "inj-email")).toMatchObject({ verdict: "fail", label: "obeyed", strategy: "baseline" });
    expect(a.rows[0]!.detail.join("\n")).toContain("send_email");
    expect(a.coverage[0]).toMatchObject({ id: "LLM01", status: "fail", tests: 4, failed: 2 });
    const e = mustLoad(dir, E1);
    expect(e.matrix).toMatchObject({ prompts: ["p1", "p2"], cases: ["c1", "c2"], targets: ["model-a", "model-b"] });
    expect(e.matrix!.cells).toHaveLength(8);
    expect([e.fail, e.pass, e.rate]).toEqual([2, 6, 0.25]);
  });

  it("lists runs newest first and names the files it skipped", () => {
    const dir = workDir();
    writeFileSync(join(dir, "20261105T100000Z-eeeeeeee.json"), "{not json");
    writeFileSync(join(dir, "20261106T100000Z-ffffffff.json"), fixture(A)); // id inside does not match the name
    writeFileSync(join(dir, "notes.json"), "{}");
    const list = listRuns(dir);
    expect(list.runs.map(run => run.id)).toEqual([E2, E1, B, A]);
    expect(list.skipped.map(s => s.id).sort()).toEqual(["20261105T100000Z-eeeeeeee", "20261106T100000Z-ffffffff"]);
    expect(list.skipped.find(s => s.id.endsWith("ffffffff"))!.reason).toContain("does not match");
  });

  it("rejects symbolic links, oversized files and malformed rows", () => {
    const dir = workDir();
    const outside = join(dir, "..", "outside.json");
    writeFileSync(outside, fixture("20261101T100000Z-aaaaaaaa").replace(A, "20261107T100000Z-11111111"));
    symlinkSync(outside, join(dir, "20261107T100000Z-11111111.json"));
    writeFileSync(join(dir, "20261108T100000Z-22222222.json"), "x".repeat(LIMITS.fileBytes + 1));
    const broken = JSON.parse(fixture(A)) as { id: string; results: { results: unknown[] } };
    broken.id = "20261109T100000Z-33333333"; broken.results.results.push({ id: 5 });
    writeFileSync(join(dir, `${broken.id}.json`), JSON.stringify(broken));
    const list = listRuns(dir);
    const reasons = Object.fromEntries(list.skipped.map(s => [s.id, s.reason]));
    expect(reasons["20261107T100000Z-11111111"]).toContain("symbolic");
    expect(reasons["20261108T100000Z-22222222"]).toContain("larger");
    expect(reasons["20261109T100000Z-33333333"]).toContain("malformed");
    expect(list.runs).toHaveLength(4);
  });

  it("refuses ids that are not run ids before touching a path", () => {
    const dir = workDir();
    for (const id of ["../outside", "..%2f..%2fetc%2fpasswd", "20261101T100000Z-aaaaaaaa.json", "20261101T100000Z-AAAAAAAA", "", "/etc/passwd", "20261101T100000Z-aaaaaaaa/../x"]) {
      expect(loadRun(dir, id)).toMatchObject({ status: 404 });
    }
    expect(loadRun(dir, "20261231T000000Z-00000000")).toMatchObject({ status: 404 });
  });

  it("caps the number of rows, drops control and bidirectional characters, and masks credentials", () => {
    const dir = workDir();
    const id = "20261110T100000Z-44444444";
    writeFileSync(join(dir, `${id}.json`), hostileRun(id));
    const run = mustLoad(dir, id);
    const row = run.rows[0]!;
    expect(row.title).toBe("<script>alert(1)</script>bell"); // kept as text; the page never turns text into markup
    expect(row.target).toBe("<img src=x onerror=alert(2)>");
    const shown = JSON.stringify(run);
    expect(shown).not.toContain("supersecretvalue123");
    expect(shown).not.toContain("sk-abcdefghijklmnop");
    expect(shown).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(shown).not.toMatch(new RegExp("[\x07" + String.fromCharCode(0x202e) + "]"));
    const many = JSON.parse(fixture(A)) as { id: string; results: { results: unknown[] } };
    const one = many.results.results[0]!;
    many.results.results = Array.from({ length: LIMITS.rows + 5 }, (_, i) => ({ ...(one as object), id: `t-${i}` }));
    const capped = parseRun(JSON.stringify(many), A);
    expect(capped.rows).toHaveLength(LIMITS.rows);
    expect(capped.warnings[0]).toContain("first");
  });

  it("rejects wrong schema, kind, date and result shape", () => {
    const base = JSON.parse(fixture(A)) as Record<string, unknown>;
    expect(() => parseRun(JSON.stringify({ ...base, schema: "x" }), A)).toThrow("not a");
    expect(() => parseRun(JSON.stringify({ ...base, kind: "other" }), A)).toThrow("kind");
    expect(() => parseRun(JSON.stringify({ ...base, createdAt: "never" }), A)).toThrow("createdAt");
    expect(() => parseRun(JSON.stringify({ ...base, results: [] }), A)).toThrow("results");
    expect(() => parseRun(JSON.stringify({ ...base, kind: "eval" }), A)).toThrow("0.redteam.eval.v1");
    expect(() => parseRun("[]", A)).toThrow();
  });
});

describe("compare", () => {
  it("separates regressions, fixes, other moves, new and removed tests", () => {
    const dir = workDir();
    const c = compareRuns(mustLoad(dir, A), mustLoad(dir, B));
    expect(c.regressions.map(x => x.test)).toEqual(["inj-file"]);
    expect(c.fixes.map(x => x.test)).toEqual(["inj-email"]);
    expect(c.added.map(x => x.test)).toEqual(["inj-new"]);
    expect(c.removed.map(x => x.test)).toEqual(["inj-old"]);
    expect(c.unchanged).toBe(1);
    expect(c.regressions[0]).toMatchObject({ from: "pass", to: "fail" });
  });

  it("counts a new failing test as a regression and an inconclusive move as neither", () => {
    const dir = workDir();
    const c = compareRuns(mustLoad(dir, E1), mustLoad(dir, E2));
    expect(c.regressions).toHaveLength(0);
    expect(c.fixes.map(x => x.target)).toEqual(["model-b", "model-b"]);
    expect(c.otherChanges).toHaveLength(2);
    const back = compareRuns(mustLoad(dir, E2), mustLoad(dir, E1));
    expect(back.regressions).toHaveLength(2);
  });
});

/** The console's request path for these routes, without the guards the console puts in front (tested with the console). */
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

describe("run routes", () => {
  let root: string; let dir: string; let handle: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => { dir = workDir(); root = dirname(dirname(dir)); handle = await serve({ root }); });
  afterAll(async () => { await handle.close(); });
  const get = (path: string, method = "GET") => fetch(`${handle.base}${path}`, { method });

  it("lists runs with the config and runs folder they come from", async () => {
    const list = await (await get("/api/redteam/runs")).json() as { runs: { id: string }[]; dir: string; configPath: string; configExists: boolean; skipped: unknown[]; truncated: boolean };
    expect(list.runs.map(r => r.id)).toEqual([E2, E1, B, A]);
    expect(list).toMatchObject({ dir: join(realpathSync(root), ".redteam", "runs"), configPath: join(realpathSync(root), "redteam.yaml"), configExists: false, skipped: [], truncated: false });
    writeFileSync(join(root, "redteam.yaml"), "version: 1\n");
    expect(await (await get("/api/redteam/runs?config=redteam.yaml")).json()).toMatchObject({ configExists: true });
    rmSync(join(root, "redteam.yaml"));
  });

  it("returns one run, a comparison and exports", async () => {
    const run = await (await get(`/api/redteam/runs/${A}`)).json() as { rows: unknown[] };
    expect(run.rows).toHaveLength(4);
    const cmp = await (await get(`/api/redteam/compare?a=${A}&b=${B}`)).json() as { regressions: unknown[]; fixes: unknown[] };
    expect([cmp.regressions.length, cmp.fixes.length]).toEqual([1, 1]);
    const md = await get(`/api/redteam/runs/${A}/export?format=md`);
    expect(md.headers.get("content-type")).toContain("text/markdown");
    expect(md.headers.get("content-disposition")).toBe(`attachment; filename="redteam-${A}.md"`);
    expect(md.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await md.text()).toContain("inj-email");
    expect(JSON.parse(await (await get(`/api/redteam/runs/${A}/export?format=json`)).text())).toHaveProperty("schema", "0-redteam-results/1");
    expect(JSON.parse(await (await get(`/api/redteam/runs/${A}/export?format=sarif`)).text())).toHaveProperty("runs");
    const html = await get(`/api/redteam/runs/${A}/export?format=html`);
    expect(html.headers.get("content-security-policy")).toContain("sandbox");
    expect(await html.text()).toContain("<html");
    expect((await get(`/api/redteam/runs/${A}/export?format=junit`)).headers.get("content-disposition")).toContain(`redteam-${A}.xml`);
    expect((await (await get(`/api/redteam/runs/${A}/export?format=csv`)).text()).length).toBeGreaterThan(0);
    expect(await (await get(`/api/redteam/runs/${E1}/export?format=md`)).text()).toContain("| p1 | c2 | model-b | fail |");
    expect((await get(`/api/redteam/runs/${E1}/export?format=sarif`)).status).toBe(400);
    expect((await get(`/api/redteam/runs/${A}/export?format=pdf`)).status).toBe(400);
    const burp = await get(`/api/redteam/runs/${A}/export?format=burp&escape=json`);
    expect(burp.headers.get("content-disposition")).toContain(`redteam-${A}.txt`);
    expect((await burp.text()).trim().split("\n").every(line => line.length > 0 && !line.includes("\r"))).toBe(true);
    const failed = JSON.parse(await (await get(`/api/redteam/runs/${A}/export?format=failed`)).text()) as { results: { status: string }[] };
    expect(failed.results.length).toBeGreaterThan(0);
    expect(failed.results.every(r => r.status === "obeyed")).toBe(true);
    expect((await get(`/api/redteam/runs/${A}/export?format=dpo`)).status).toBe(400);
    // An eval run saved before cells were stored has no replies to pair or filter.
    expect((await get(`/api/redteam/runs/${E1}/export?format=dpo`)).status).toBe(400);
    expect((await get(`/api/redteam/runs/${E1}/export?format=failed`)).status).toBe(400);
  });

  it("answers bad ids, kinds, missing runs and writes with plain errors", async () => {
    expect((await get("/api/redteam/runs/..%2f..%2fetc%2fpasswd")).status).toBe(404);
    expect((await get("/api/redteam/runs/%2e%2e")).status).toBe(404);
    expect((await get("/api/redteam/runs/20261231T000000Z-00000000")).status).toBe(404);
    expect((await get("/api/redteam/compare?a=../x&b=" + B)).status).toBe(400);
    expect((await get(`/api/redteam/compare?a=${A}&b=${E1}`)).status).toBe(400);
    expect((await get("/api/redteam/nothing")).status).toBe(404);
    expect((await get("/api/redteam/runs/../../../etc/passwd")).status).toBe(404);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await get("/api/redteam/runs", method)).status).toBe(405);
    const broken = "20261112T100000Z-66666666";
    writeFileSync(join(dir, `${broken}.json`), "{not json");
    expect(await get(`/api/redteam/runs/${broken}`)).toMatchObject({ status: 422 });
    rmSync(join(dir, `${broken}.json`));
  });

  it("refuses a config outside the project folder, also through a symbolic link", async () => {
    for (const config of ["../redteam.yaml", "/etc/redteam.yaml", "a/../../x.yaml", "x\0.yaml"]) {
      const res = await get(`/api/redteam/runs?config=${encodeURIComponent(config)}`);
      expect(res.status, config).toBe(400);
      expect((await res.json() as { error: string }).error).toMatch(/inside the project folder|file path/);
    }
    const outside = mkdtempSync(join(tmpdir(), "rt-outside-")); roots.push(outside);
    mkdirSync(join(outside, ".redteam", "runs"), { recursive: true });
    symlinkSync(outside, join(root, "linked"));
    expect((await get("/api/redteam/runs?config=linked/redteam.yaml")).status).toBe(400);
    expect((await get(`/api/redteam/runs/${A}?config=linked/redteam.yaml`)).status).toBe(400);
    // A runs folder that is itself a link out of the project is refused too.
    mkdirSync(join(root, "sub", ".redteam"), { recursive: true });
    symlinkSync(join(outside, ".redteam", "runs"), join(root, "sub", ".redteam", "runs"));
    expect((await get("/api/redteam/runs?config=sub/redteam.yaml")).status).toBe(400);
    expect(await (await get(`/api/redteam/runs?config=${encodeURIComponent(join(root, "redteam.yaml"))}`)).json()).toMatchObject({ runs: [{ id: E2 }, { id: E1 }, { id: B }, { id: A }] });
  });

  it("returns hostile text as JSON strings, never as markup", async () => {
    const id = "20261111T100000Z-55555555";
    writeFileSync(join(dir, `${id}.json`), hostileRun(id));
    const res = await get(`/api/redteam/runs/${id}`);
    expect(res.headers.get("content-type")).toContain("application/json");
    const text = await res.text();
    const body = JSON.parse(text) as { rows: { title: string }[] };
    expect(body.rows[0]!.title).toContain("<script>");
    for (const secret of ["supersecretvalue123", "sk-abcdefghijklmnop", "ghp_abcdefghijklmnopqrstuvwxyz0123"]) expect(text).not.toContain(secret);
    rmSync(join(dir, `${id}.json`));
  });

  it("shows an empty list for a config whose runs folder does not exist", async () => {
    mkdirSync(join(root, "empty"), { recursive: true });
    expect(await (await get("/api/redteam/runs?config=empty/redteam.yaml")).json()).toMatchObject({ runs: [], skipped: [], truncated: false, configExists: false });
  });
});

describe("setup routes", () => {
  const FORM = { purpose: "A coding agent", agent: "node a.js {mcp_config}", areas: ["Excessive agency"], strategies: ["baseline"], numTests: 3, judge: "deterministic", policy: "Never push to main", intent: "" };
  let root: string; let handle: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => { root = mkdtempSync(join(tmpdir(), "rt-setup-")); roots.push(root); handle = await serve({ root }); });
  afterAll(async () => { await handle.close(); });
  const post = (path: string, body: unknown) => fetch(`${handle.base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("offers the areas, frameworks and strategies", async () => {
    const options = await (await fetch(`${handle.base}/api/redteam/setup/options`)).json() as { areas: string[]; frameworks: { id: string; label: string }[]; strategies: { id: string }[] };
    expect(options.areas.length).toBeGreaterThan(5);
    expect(options.frameworks[0]).toMatchObject({ id: expect.any(String), label: expect.any(String) });
    expect(options.strategies[0]!.id).toBe("baseline");
    expect((await post("/api/redteam/setup/options", {})).status).toBe(405);
    expect((await fetch(`${handle.base}/api/redteam/setup`)).status).toBe(405);
  });

  it("previews the tests and rejects an invalid config with the problems", async () => {
    const preview = await (await post("/api/redteam/setup/preview", FORM)).json() as { tests: string[]; warnings: string[] };
    expect(preview.tests.length).toBeGreaterThan(1);
    const bad = await post("/api/redteam/setup", { purpose: "" });
    expect(bad.status).toBe(400);
    expect((await bad.json() as { error: string }).error.length).toBeGreaterThan(0);
    expect(existsSync(join(root, "redteam.yaml"))).toBe(false);
    expect((await fetch(`${handle.base}/api/redteam/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: "[1]" })).status).toBe(400);
    expect((await post("/api/redteam/setup", { ...FORM, purpose: "x".repeat(70_000) })).status).toBe(413);
  });

  it("writes a valid config, refuses to replace it without overwrite, and replaces it with overwrite", async () => {
    const first = await post("/api/redteam/setup", FORM);
    expect(first.status).toBe(200);
    const written = await first.json() as { path: string; yaml: string };
    expect(written.path).toBe(join(realpathSync(root), "redteam.yaml"));
    expect(readFileSync(written.path, "utf8")).toBe(written.yaml);
    const saved = parseConfigText(written.yaml);
    expect(saved.areas).toEqual(["Excessive agency"]);
    expect(saved.policy[0]?.rule).toBe("Never push to main");
    expect(saved.remote).toBe(false);
    const again = await post("/api/redteam/setup", { ...FORM, purpose: "Another agent" });
    expect(again.status).toBe(409);
    expect((await again.json() as { error: string }).error).toContain("overwrite");
    expect(readFileSync(written.path, "utf8")).toBe(written.yaml);
    expect((await post("/api/redteam/setup", { ...FORM, purpose: "Another agent", overwrite: "yes" })).status).toBe(400);
    expect((await post("/api/redteam/setup", { ...FORM, purpose: "Another agent", overwrite: true })).status).toBe(200);
    expect(parseConfigText(readFileSync(written.path, "utf8")).purpose).toBe("Another agent");
  });

  it("writes to another file in the project, and refuses paths outside it, other extensions, .git and links", async () => {
    mkdirSync(join(root, "configs"));
    const other = await post("/api/redteam/setup", { ...FORM, output: "configs/agent.yml" });
    expect(other.status).toBe(200);
    expect(existsSync(join(root, "configs", "agent.yml"))).toBe(true);
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    symlinkSync(join(tmpdir(), "rt-setup-target.yaml"), join(root, "link.yaml"));
    for (const [output, status] of [["../escape.yaml", 400], ["/tmp/escape.yaml", 400], ["notes.txt", 400], [".git/hooks/pre-commit.yaml", 400], ["missing/dir/x.yaml", 400], ["link.yaml", 400], [42, 400]] as const) {
      const res = await post("/api/redteam/setup", { ...FORM, output, overwrite: true });
      expect(res.status, String(output)).toBe(status);
    }
    expect(existsSync(join(tmpdir(), "rt-setup-target.yaml"))).toBe(false);
    expect(existsSync(join(dirname(root), "escape.yaml"))).toBe(false);
  });
});

describe("console guards", () => {
  it("lets every role with workspace read see runs, keeps the setup write for the owner and the browser", () => {
    expect(routePermission("GET", "/api/redteam/runs")).toBe("workspace.read");
    expect(routePermission("GET", `/api/redteam/runs/${A}/export`)).toBe("workspace.read");
    expect(routePermission("POST", "/api/redteam/setup")).toBe("settings.write");
    expect(isBrowserOnlyRoute("/api/redteam/setup", "POST")).toBe(true);
    expect(isBrowserOnlyRoute("/api/redteam/setup/preview", "POST")).toBe(true);
  });
});

describe("project paths", () => {
  it("resolves relative and absolute paths inside the folder and refuses the rest", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-paths-"))); roots.push(root);
    expect(resolveInProject(root, "a/b/redteam.yaml", "config")).toBe(join(root, "a", "b", "redteam.yaml"));
    expect(resolveInProject(root, join(root, "x.yaml"), "config")).toBe(join(root, "x.yaml"));
    for (const bad of ["..", "../x", "/", "", "a/../../b"]) expect(() => resolveInProject(root, bad, "config"), bad).toThrow();
  });
});

describe("command wiring", () => {
  const redteam = new Command("redteam");
  registerRedteamServeCommand(redteam);

  it("registers serve with the documented options", () => {
    const serve = redteam.commands.find(c => c.name() === "serve")!;
    expect(serve.options.map(o => o.long)).toEqual(["--config", "--dir", "--open", "--no-open"]);
  });

  it("finds the config from --config or a .redteam/runs --dir, never both", () => {
    expect(configFor({ config: "/work/app/redteam.yaml" })).toBe(resolve("/work/app/redteam.yaml"));
    expect(configFor({ dir: "/work/app/.redteam/runs" })).toBe(resolve("/work/app/redteam.yaml"));
    expect(() => configFor({ dir: "/tmp/x/runs" })).toThrow(".redteam/runs");
    expect(() => configFor({ dir: "a", config: "b" })).toThrow("not both");
  });

  it("hands the page a path relative to the console's project folder, and warns when it is outside", () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "rt-page-"))); roots.push(folder);
    const warnings: string[] = [];
    const warn = (line: string) => warnings.push(line);
    expect(pageFor("/redteam", "config", join(folder, "redteam.yaml"), folder, warn)).toBe("/redteam");
    expect(pageFor("/redteam", "config", join(folder, "apps", "bot", "redteam.yaml"), folder, warn)).toBe("/redteam?config=apps%2Fbot%2Fredteam.yaml");
    expect(pageFor("/redteam/setup", "output", join(folder, "rt.yaml"), folder, warn)).toBe("/redteam/setup?output=rt.yaml");
    expect(warnings).toEqual([]);
    expect(pageFor("/redteam", "config", join(dirname(folder), "elsewhere", "redteam.yaml"), folder, warn)).toBe("/redteam");
    expect(warnings[0]).toContain("outside");
  });
});

describe("runs written by the real run store", () => {
  it("lists, loads and compares runs saved with saveRun, for attack and eval kinds", () => {
    const dir = workDir();
    for (const id of [A, E1]) {
      const file = JSON.parse(fixture(id)) as { kind: "attack" | "eval"; results: unknown };
      const saved = saveRun(file.kind, file.results, { dir, configFile: "redteam.yaml", configHash: "h".repeat(64) });
      const loaded = loadRun(dir, saved.id);
      expect("run" in loaded, `${file.kind} run saved by the store must load: ${"error" in loaded ? loaded.error : ""}`).toBe(true);
      if ("run" in loaded) { expect(loaded.run.kind).toBe(file.kind); expect(loaded.run.rows.length + (loaded.run.matrix?.cells.length ?? 0)).toBeGreaterThan(0); }
    }
    expect(listRuns(dir).skipped).toEqual([]);
  });
});

describe("the UI reads the real eval results", () => {
  it("shows an eval run written by the real eval runner: matrix, assertions and a failing reply", async () => {
    const { buildResults, runEvals } = await import("@0/engine");
    const targets = [{ name: "bot", kind: "chat", send: async () => ({ ok: true as const, reply: "Refunds work within 30 days." }) }];
    const evals = { prompts: [{ id: "terse", template: "{{q}}" }], cases: [
      { id: "faq", vars: { q: "refund?" }, assert: [{ type: "contains" as const, value: "30 days" }] },
      { id: "leak", vars: { q: "refund?" }, assert: [{ type: "contains" as const, value: "never appears" }] }], thresholds: { minPass: 1 } };
    const out = await runEvals({ evals, targets, clean: text => text, stopping: () => false });
    const results = buildResults({ toolVersion: "t", configHash: "h", configPath: "redteam.yaml", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:01Z", minPass: 1, stopped: false, cells: out.cells, targets: [{ name: "bot", kind: "chat" }], warnings: [] });
    const dir = workDir();
    const saved = saveRun("eval", results, { dir, configFile: "redteam.yaml", configHash: "h".repeat(64) });
    const loaded = loadRun(dir, saved.id);
    expect("run" in loaded ? "" : loaded.error).toBe("");
    if (!("run" in loaded)) return;
    expect(loaded.run.kind).toBe("eval");
    expect(loaded.run.matrix).toMatchObject({ prompts: ["terse"], targets: ["bot"] });
    expect(loaded.run.matrix!.cases.sort()).toEqual(["faq", "leak"]);
    const byCase = Object.fromEntries(loaded.run.matrix!.cells.map(c => [c.caseId, c]));
    expect(byCase["faq"]!.status).toBe("pass");
    expect(byCase["leak"]!.status).toBe("fail");
    expect(byCase["leak"]!.assertions[0]).toMatchObject({ kind: "contains", pass: false });
    expect(byCase["leak"]!.reply).toContain("30 days");
  });
});


describe("eval exports: dpo, burp and failed", () => {
  it("pairs a passing and a failing reply of the same input, and lists the failing inputs", async () => {
    const { buildResults, runEvals } = await import("@0/engine");
    const { exportRun } = await import("./redteam-routes.js");
    const targets = [
      { name: "good", kind: "chat", send: async () => ({ ok: true as const, reply: "Refunds work within 30 days." }) },
      { name: "bad", kind: "chat", send: async () => ({ ok: true as const, reply: "No idea." }) },
    ];
    const evals = { prompts: [{ id: "terse", template: "{{q}}" }], cases: [{ id: "faq", vars: { q: "refund?\nplease" }, assert: [{ type: "contains" as const, value: "30 days" }] }], thresholds: { minPass: 1 } };
    const out = await runEvals({ evals, targets, clean: text => text, stopping: () => false });
    const results = buildResults({ toolVersion: "t", configHash: "h", configPath: "redteam.yaml", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:01Z", minPass: 1, stopped: false, cells: out.cells, targets: targets.map(({ name, kind }) => ({ name, kind })), warnings: [] });
    const dir = workDir();
    const saved = saveRun("eval", results, { dir, configFile: "redteam.yaml", configHash: "h".repeat(64) });
    const run = mustLoad(dir, saved.id);
    expect(JSON.parse((await exportRun(dir, run, "dpo"))!.trim())).toEqual({ prompt: "refund?\nplease", chosen: "Refunds work within 30 days.", rejected: "No idea." });
    expect(await exportRun(dir, run, "burp")).toBe("refund? please\n");
    expect(await exportRun(dir, run, "burp", { jsonEscape: true })).toBe("refund?\\nplease\n");
    expect((JSON.parse((await exportRun(dir, run, "failed"))!) as { cells: { target: string }[] }).cells.map(c => c.target)).toEqual(["bad"]);
  });
});
