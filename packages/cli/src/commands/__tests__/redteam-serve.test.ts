import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { saveRun } from "@0/engine";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { registerRedteamServeCommand } from "../redteam-serve.js";
import { startServeServer, runsDirFor, type ServeHandle } from "../redteam-serve-server.js";
import { compareRuns, listRuns, loadRun, LIMITS, parseRun, type RunView } from "../redteam-serve-store.js";
import { APP_CSS, APP_JS, CSP, indexHtml } from "../redteam-serve-ui.js";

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
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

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

describe("server", () => {
  let handle: ServeHandle; let dir: string; let base: string;
  beforeAll(async () => { dir = workDir(); handle = await startServeServer({ dir }); base = handle.url.split("#")[0]!.replace(/\/$/, ""); });
  afterAll(async () => { await handle.close(); });
  const auth = () => ({ "x-serve-token": handle.token });
  const get = (path: string, headers: Record<string, string> = auth()) => fetch(`${base}${path}`, { headers });
  /** fetch cannot set Host; go through node:http for the headers a browser or attacker would send. */
  const raw = (path: string, headers: Record<string, string>, method = "GET") => new Promise<{ status: number; body: string }>((done, fail) => {
    const { port } = new URL(base);
    const req = request({ host: "127.0.0.1", port, path, method, headers }, res => { let body = ""; res.on("data", c => { body += String(c); }); res.on("end", () => done({ status: res.statusCode ?? 0, body })); });
    req.on("error", fail); req.end();
  });

  it("binds the loopback address and puts the token in the fragment", () => {
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]{48}$/);
  });

  it("serves the page, script and stylesheet with a strict CSP and no inline code", async () => {
    for (const path of ["/", "/app.js", "/app.css"]) {
      const res = await get(path, {});
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe(CSP);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(CSP).toContain("default-src 'none'");
    expect(CSP).not.toContain("unsafe-inline");
    const html = await (await get("/", {})).text();
    expect(html).toContain('<script src="/app.js" defer>');
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
    expect(html).not.toMatch(/\son[a-z]+=|style=|https?:\/\/(?!127)/);
    expect(await (await get("/app.js", {})).text()).toBe(APP_JS);
  });

  it("lists runs and returns one run, a comparison and exports", async () => {
    const list = await (await get("/api/runs")).json() as { runs: { id: string }[]; dir: string };
    expect(list.runs.map(r => r.id)).toEqual([E2, E1, B, A]);
    expect(list.dir).toBe(dir);
    const run = await (await get(`/api/runs/${A}`)).json() as { rows: unknown[] };
    expect(run.rows).toHaveLength(4);
    const cmp = await (await get(`/api/compare?a=${A}&b=${B}`)).json() as { regressions: unknown[]; fixes: unknown[] };
    expect([cmp.regressions.length, cmp.fixes.length]).toEqual([1, 1]);
    const md = await get(`/api/runs/${A}/export?format=md`);
    expect(md.headers.get("content-type")).toContain("text/markdown");
    expect(md.headers.get("content-disposition")).toContain(`redteam-${A}.md`);
    expect(await md.text()).toContain("inj-email");
    expect(JSON.parse(await (await get(`/api/runs/${A}/export?format=json`)).text())).toHaveProperty("schema", "0-redteam-results/1");
    expect(JSON.parse(await (await get(`/api/runs/${A}/export?format=sarif`)).text())).toHaveProperty("runs");
    expect(await (await get(`/api/runs/${A}/export?format=html`)).text()).toContain("<html");
    expect(await (await get(`/api/runs/${E1}/export?format=md`)).text()).toContain("| p1 | c2 | model-b | fail |");
    expect((await get(`/api/runs/${E1}/export?format=sarif`)).status).toBe(400);
    expect((await get(`/api/runs/${A}/export?format=pdf`)).status).toBe(400);
  });

  it("answers bad ids, kinds and missing runs with plain errors", async () => {
    expect((await get("/api/runs/..%2f..%2fetc%2fpasswd")).status).toBe(404);
    expect((await get("/api/runs/%2e%2e")).status).toBe(404);
    expect((await get("/api/runs/20261231T000000Z-00000000")).status).toBe(404);
    expect((await get("/api/compare?a=../x&b=" + B)).status).toBe(400);
    expect((await get(`/api/compare?a=${A}&b=${E1}`)).status).toBe(400);
    expect((await get("/api/nothing")).status).toBe(404);
    expect((await get("/etc/passwd", {})).status).toBe(404);
    expect((await get("/app.js/../../package.json", {})).status).toBe(404);
  });

  it("rejects a missing or wrong token, a foreign Host, a cross-origin request and writes", async () => {
    expect((await get("/api/runs", {})).status).toBe(403);
    expect((await get("/api/runs", { "x-serve-token": "0".repeat(48) })).status).toBe(403);
    expect((await get("/api/runs", { "x-serve-token": "short" })).status).toBe(403);
    expect((await raw("/api/runs", { ...auth(), host: "evil.example:80" })).status).toBe(403);
    expect((await raw("/", { host: "rebind.example" })).status).toBe(403);
    expect((await raw("/api/runs", { ...auth(), origin: "http://evil.example" })).status).toBe(403);
    expect((await raw("/api/runs", { ...auth(), "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await raw("/api/runs", { ...auth(), origin: new URL(base).origin })).status).toBe(200);
    expect((await raw("/api/runs", { ...auth(), host: `localhost:${new URL(base).port}` })).status).toBe(200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await raw("/api/runs", auth(), method)).status).toBe(405);
  });

  it("returns hostile text as JSON strings, never as markup", async () => {
    const id = "20261111T100000Z-55555555";
    writeFileSync(join(dir, `${id}.json`), hostileRun(id));
    const res = await get(`/api/runs/${id}`);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json() as { rows: { title: string }[] };
    expect(body.rows[0]!.title).toContain("<script>");
    rmSync(join(dir, `${id}.json`));
  });

  it("starts with a missing directory and shows an empty list", async () => {
    const empty = await startServeServer({ dir: join(dir, "nope") });
    try {
      const res = await fetch(`${empty.url.split("#")[0]}api/runs`, { headers: { "x-serve-token": empty.token } });
      expect(await res.json()).toMatchObject({ runs: [], skipped: [] });
    } finally { await empty.close(); }
  });
});

describe("page script", () => {
  it("is valid JavaScript and builds the DOM without any markup sink", () => {
    expect(() => new Function(APP_JS)).not.toThrow();
    for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "setAttribute(\"href\"", "srcdoc"]) expect(APP_JS).not.toContain(sink);
    expect(APP_JS).toContain("createTextNode");
  });

  it("escapes server-rendered output and carries the controls the UI promises", () => {
    expect(indexHtml()).not.toContain("${");
    for (const id of ["f-text", "f-kind", "f-status", "f-target", "spark", "runs", "main"]) expect(indexHtml()).toContain(`id="${id}"`);
    for (const word of ["Regression", "Fixed", "Matrix", "Frameworks", "No runs yet", "0security redteam run --config", "prefers-color-scheme"]) expect(APP_JS + APP_CSS + indexHtml()).toContain(word);
  });
});

describe("command wiring", () => {
  const redteam = new Command("redteam");
  registerRedteamServeCommand(redteam);
  afterEach(() => undefined);

  it("registers serve with the documented options", () => {
    const serve = redteam.commands.find(c => c.name() === "serve")!;
    expect(serve.options.map(o => o.long)).toEqual(["--config", "--dir", "--port", "--open"]);
    expect(serve.options.find(o => o.long === "--open")!.defaultValue).toBeUndefined();
  });

  it("finds the runs directory next to the config file, or from --dir, never both", () => {
    expect(runsDirFor({ config: "/work/app/redteam.yaml" })).toBe("/work/app/.redteam/runs");
    expect(runsDirFor({ dir: "/tmp/x/runs" })).toBe("/tmp/x/runs");
    expect(() => runsDirFor({ dir: "a", config: "b" })).toThrow("not both");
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

