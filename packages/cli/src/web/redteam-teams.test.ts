import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorStatusCode, json } from "./dashboard-http.js";
import { RedteamJobs, type JobSpawner } from "./redteam-jobs.js";
import type { RedteamJobsContext } from "./redteam-jobs-routes.js";
import { handleRedteamRequest } from "./redteam-routes.js";
import { configTeam, configVisible } from "./redteam-teams.js";
import { TeamAuth } from "./team-auth.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const SHARED = "20261101T100000Z-aaaaaaaa", PAY = "20261102T100000Z-bbbbbbbb", SEARCH = "20261110T100000Z-99999999";
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A project folder: the fixture runs, one of them given to payments and one more for search, and a config per team. */
function project(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-teams-")));
  roots.push(root);
  const dir = join(root, ".redteam", "runs");
  mkdirSync(dir, { recursive: true });
  cpSync(FIXTURES, dir, { recursive: true });
  const tag = (id: string, team: string, from = id) => {
    const run = JSON.parse(readFileSync(join(FIXTURES, `${from}.json`), "utf8")) as Record<string, unknown>;
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ ...run, id, team }));
  };
  tag(PAY, "payments"); tag(SEARCH, "search", SHARED);
  writeFileSync(join(root, "redteam.yaml"), "version: 1\ntargets: []\n");
  writeFileSync(join(root, "pay.yaml"), "version: 1\npurpose: test\nteam: payments\ntargets:\n  - name: bot\n    agent: echo\n");
  writeFileSync(join(root, "search.yaml"), "version: 1\npurpose: test\nteam: search\ntargets:\n  - name: bot\n    agent: echo\n");
  return root;
}

function fakeSpawner(): JobSpawner {
  return () => ({ stdout: null, stderr: null, onClose: () => undefined, onError: () => undefined, kill: () => undefined });
}

/** The test server reads the account's team limit from a header: absent is no limit, "" is no teams, else a comma list. */
async function serve(context: RedteamJobsContext): Promise<{ base: string; close(): Promise<void> }> {
  const teams = (req: IncomingMessage) => { const value = req.headers["x-teams"]; return typeof value === "string" ? value.split(",").filter(Boolean) : null; };
  const server: Server = createServer((req, res) => {
    void (async () => {
      try { if (!(await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://x"), { teams, teamNames: () => ["payments", "search"], ...context }))) json(res, 404, { error: "nf" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(done => { server.closeAllConnections(); server.close(() => done()); }) };
}

describe("red-team team ownership", () => {
  let root: string; let handle: Awaited<ReturnType<typeof serve>>; let jobs: RedteamJobs;
  beforeAll(async () => {
    root = project();
    jobs = new RedteamJobs({ spawn: fakeSpawner(), launch: () => ({ command: "/bin/node", prefix: [] }), env: {} });
    handle = await serve({ root, jobs });
  });
  afterAll(async () => { jobs.stopAll(); await handle.close(); });
  const as = (teams: string | undefined) => (path: string, init: RequestInit = {}) =>
    fetch(`${handle.base}${path}`, { ...init, headers: { "content-type": "application/json", ...(teams === undefined ? {} : { "x-teams": teams }) } });
  const ids = async (response: Response) => ((await response.json()) as { runs: { id: string; team?: string }[] }).runs.map(run => run.id);

  it("lists every run without a team limit, as before teams", async () => {
    const list = await (await as(undefined)("/api/redteam/runs")).json() as { runs: { id: string; team?: string }[] };
    expect(list.runs.map(run => run.id)).toContain(PAY);
    expect(list.runs.map(run => run.id)).toContain(SEARCH);
    expect(list.runs.find(run => run.id === PAY)!.team).toBe("payments");
  });

  it("a member of payments cannot list, read, export or compare search runs", async () => {
    const pay = as("payments");
    const listed = await ids(await pay("/api/redteam/runs"));
    expect(listed).toContain(PAY);
    expect(listed).toContain(SHARED);
    expect(listed).not.toContain(SEARCH);
    expect((await pay(`/api/redteam/runs/${SEARCH}`)).status).toBe(404);
    expect((await pay(`/api/redteam/runs/${SEARCH}/export?format=json`)).status).toBe(404);
    expect((await pay(`/api/redteam/compare?a=${SHARED}&b=${SEARCH}`)).status).toBe(404);
    expect((await pay(`/api/redteam/reviews/${SEARCH}`)).status).toBe(404);
    expect((await pay(`/api/redteam/runs/${PAY}`)).status).toBe(200);
    expect((await pay(`/api/redteam/reviews/${PAY}`)).status).toBe(200);
    expect(await ids(await as("search")("/api/redteam/runs"))).toContain(SEARCH);
  });

  it("an account in no team sees only shared runs", async () => {
    const listed = await ids(await as("")("/api/redteam/runs"));
    expect(listed).toContain(SHARED);
    expect(listed).not.toContain(PAY);
    expect(listed).not.toContain(SEARCH);
  });

  it("filters the list by team for the console, inside what the account may see", async () => {
    expect(await ids(await as(undefined)("/api/redteam/runs?team=search"))).toEqual([SEARCH]);
    expect(await ids(await as("payments")("/api/redteam/runs?team=search"))).toEqual([]);
    expect((await as(undefined)("/api/redteam/runs?team=Bad!")).status).toBe(400);
  });

  it("names the teams an account can filter by", async () => {
    expect(await (await as(undefined)("/api/redteam/teams")).json()).toEqual({ enabled: true, limited: false, teams: ["payments", "search"] });
    expect(await (await as("search")("/api/redteam/teams")).json()).toEqual({ enabled: true, limited: true, teams: ["search"] });
  });

  it("hides another team's config from the setup form and refuses to write it", async () => {
    const pay = as("payments");
    expect((await pay("/api/redteam/setup/load?config=search.yaml")).status).toBe(404);
    expect((await pay("/api/redteam/setup/load?config=pay.yaml")).status).toBe(200);
    expect(((await (await pay("/api/redteam/setup/load?config=pay.yaml")).json()) as { form: { team: string } }).form.team).toBe("payments");
    const form = { purpose: "x", targets: [{ kind: "agent", name: "bot", agent: "echo" }] };
    const write = (body: Record<string, unknown>) => pay("/api/redteam/setup", { method: "POST", body: JSON.stringify({ ...form, ...body }) });
    expect((await write({ output: "search.yaml", overwrite: true })).status).toBe(403);
    expect((await write({ output: "new-search.yaml", team: "search" })).status).toBe(403);
    const ok = await write({ output: "new-pay.yaml", team: "payments" });
    expect(ok.status).toBe(200);
    expect(readFileSync(join(root, "new-pay.yaml"), "utf8")).toContain("team: payments");
    expect(configTeam(join(root, "new-pay.yaml"))).toEqual({ team: "payments" });
  });

  it("starts, lists and reads jobs only for configs the account may see", async () => {
    const started = await (await as(undefined)("/api/redteam/jobs", { method: "POST", body: JSON.stringify({ config: "search.yaml", kind: "run" }) })).json() as { id: string; team?: string };
    expect(started.team).toBe("search");
    const pay = as("payments");
    expect((await pay("/api/redteam/jobs", { method: "POST", body: JSON.stringify({ config: "search.yaml", kind: "run" }) })).status).toBe(400);
    const list = await (await pay("/api/redteam/jobs?config=search.yaml")).json() as { jobs: { id: string }[]; config: { exists: boolean } };
    expect(list.jobs.map(job => job.id)).not.toContain(started.id);
    expect(list.config.exists).toBe(false);
    expect((await pay(`/api/redteam/jobs/${started.id}`)).status).toBe(404);
    expect((await pay(`/api/redteam/jobs/${started.id}/cancel`, { method: "POST" })).status).toBe(404);
    expect((await as("search")(`/api/redteam/jobs/${started.id}`)).status).toBe(200);
  });

  it("treats a run or config whose team cannot be read as nobody's to share", async () => {
    const dir = join(root, ".redteam", "runs");
    const bad = "20261111T100000Z-12345678";
    const run = JSON.parse(readFileSync(join(FIXTURES, `${SHARED}.json`), "utf8")) as Record<string, unknown>;
    writeFileSync(join(dir, `${bad}.json`), JSON.stringify({ ...run, id: bad, team: "Not A Team" }));
    const list = await (await as("payments")("/api/redteam/runs")).json() as { runs: { id: string }[]; skipped: unknown[] };
    expect(list.runs.map(r => r.id)).not.toContain(bad);
    expect(list.skipped).toEqual([]);
    expect((await as("payments")(`/api/redteam/runs/${bad}`)).status).toBe(404);
    writeFileSync(join(root, "broken.yaml"), "team: [nope\n");
    expect(configVisible(join(root, "broken.yaml"), ["payments"])).toBe(false);
    expect(configVisible(join(root, "broken.yaml"), null)).toBe(true);
    expect(configVisible(join(root, "missing.yaml"), ["payments"])).toBe(true);
  });

  it("blocks cross-team run library disclosure, patch, delete, publish, and import", async () => {
    const pay = as("payments");
    const secretEvalId = "20261112T100000Z-abcdef12";
    const secretPrompt = "PAYMENTS_MUST_NOT_SEE_PROMPT";
    const secretRun = {
      schema: "0.redteam.run.v1", kind: "eval", id: secretEvalId, createdAt: "2026-11-12T10:00:00.000Z",
      configFile: "search.yaml", team: "search", targets: ["bot"],
      results: { schema: "0.redteam.eval.v1", cells: [{ promptId: "p-secret", caseId: "c1", target: "bot", status: "fail", assertions: [{ kind: "contains", pass: false, reason: "ok" }] }] },
      config: { evals: { prompts: [{ id: "p-secret", template: secretPrompt }], cases: [{ id: "c1", dataset: "secret.csv" }] } },
    };
    const runsDir = join(root, ".redteam", "runs");
    writeFileSync(join(runsDir, `${secretEvalId}.json`), JSON.stringify(secretRun));
    const libRes = await pay("/api/redteam/library");
    expect(libRes.status).toBe(200);
    const libText = await libRes.text();
    expect(libText).not.toContain(secretPrompt);
    expect(libText).not.toContain(secretEvalId);
    expect((await pay(`/api/redteam/runs/${secretEvalId}`, { method: "PATCH", body: JSON.stringify({ description: "pwned" }) })).status).toBe(404);
    expect((await pay(`/api/redteam/runs/${secretEvalId}`, { method: "DELETE" })).status).toBe(404);
    expect(readFileSync(join(runsDir, `${secretEvalId}.json`), "utf8")).toContain(secretPrompt);
    expect((await pay("/api/redteam/runs/publish", { method: "POST", body: JSON.stringify({ run: { ...secretRun, createdAt: "2026-11-13T10:00:00.000Z" } }) })).status).toBe(404);
    expect((await pay("/api/redteam/runs/publish?config=search.yaml", { method: "POST", body: JSON.stringify({ run: secretRun }) })).status).toBe(404);
    expect((await pay("/api/redteam/runs/import", { method: "POST", body: JSON.stringify({ text: JSON.stringify({ ...secretRun, summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0, targets: ["bot"] } }), force: true }) })).status).toBe(404);
    expect((await pay("/api/redteam/runs/import?config=search.yaml", { method: "POST", body: JSON.stringify({ text: JSON.stringify(secretRun) }) })).status).toBe(404);
    // An import keeps the run's team, so a member of payments cannot plant a run in search's history.
    expect((await pay("/api/redteam/runs/import", { method: "POST", body: JSON.stringify({ text: JSON.stringify({ ...secretRun, summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0, targets: ["bot"] } }), newId: true }) })).status).toBe(403);
  });

  it("still lets a member of payments label, delete, publish and import its own and shared runs", async () => {
    const pay = as("payments");
    const runsDir = join(root, ".redteam", "runs");
    const ownId = "20261113T100000Z-0a0b0c0d";
    const own = JSON.parse(readFileSync(join(runsDir, `${PAY}.json`), "utf8")) as Record<string, unknown>;
    writeFileSync(join(runsDir, `${ownId}.json`), JSON.stringify({ ...own, id: ownId, team: "payments" }));
    expect((await pay(`/api/redteam/runs/${PAY}`, { method: "PATCH", body: JSON.stringify({ description: "payments run" }) })).status).toBe(200);
    expect((await pay(`/api/redteam/runs/${SHARED}?config=pay.yaml`, { method: "PATCH", body: JSON.stringify({ description: "shared run" }) })).status).toBe(200);
    expect((await pay(`/api/redteam/runs/${ownId}`, { method: "DELETE" })).status).toBe(200);
    expect((await pay("/api/redteam/library")).status).toBe(200);
    const fresh = JSON.parse(readFileSync(join(runsDir, `${SHARED}.json`), "utf8")) as Record<string, unknown>;
    const published = await pay("/api/redteam/runs/publish", { method: "POST", body: JSON.stringify({ run: { ...fresh, id: "20261114T100000Z-1a2b3c4d" } }) });
    expect(published.status).toBe(201);
    const imported = await pay("/api/redteam/runs/import?config=pay.yaml", { method: "POST", body: JSON.stringify({ text: JSON.stringify({ ...fresh, id: "20261115T100000Z-2a3b4c5d" }) }) });
    expect(imported.status).toBe(200);
  });

  it("stamps the config's team on published and imported runs, and a forced import keeps the run's team", async () => {
    const search = as("search"), pay = as("payments");
    const runsDir = join(root, ".redteam", "runs");
    const fresh = JSON.parse(readFileSync(join(runsDir, `${SHARED}.json`), "utf8")) as Record<string, unknown>;
    const stored = (id: string) => JSON.parse(readFileSync(join(runsDir, `${id}.json`), "utf8")) as { team?: string };
    // A published run takes the config's team; a team in the upload that does not match is dropped.
    const publishedId = "20261116T100000Z-3a4b5c6d";
    expect((await search("/api/redteam/runs/publish?config=search.yaml", { method: "POST", body: JSON.stringify({ run: { ...fresh, id: publishedId, team: "payments" } }) })).status).toBe(201);
    expect(stored(publishedId).team).toBe("search");
    expect((await pay(`/api/redteam/runs/${publishedId}`)).status).toBe(404);
    expect((await search(`/api/redteam/runs/${publishedId}`)).status).toBe(200);
    // An imported run takes the config's team too.
    const importedId = "20261117T100000Z-4a5b6c7d";
    expect((await search("/api/redteam/runs/import?config=search.yaml", { method: "POST", body: JSON.stringify({ text: JSON.stringify({ ...fresh, id: importedId }) }) })).status).toBe(200);
    expect(stored(importedId).team).toBe("search");
    expect((await pay(`/api/redteam/runs/${importedId}`)).status).toBe(404);
    // Replacing a payments run with an untagged copy keeps it with payments.
    const before = stored(PAY);
    expect(before.team).toBe("payments");
    expect((await pay("/api/redteam/runs/import", { method: "POST", body: JSON.stringify({ text: JSON.stringify({ ...before, team: undefined }), force: true }) })).status).toBe(200);
    expect(stored(PAY).team).toBe("payments");
    expect((await search(`/api/redteam/runs/${PAY}`)).status).toBe(404);
  });
});

describe("team membership of signed-in accounts", () => {
  const base = { workspace: { id: "w", name: "W" }, users: [{ id: "owner", name: "O", role: "owner" }, { id: "alice", name: "A", role: "editor" }, { id: "bob", name: "B", role: "viewer" }] };
  it("has no team limit when teams are off", () => {
    const auth = new TeamAuth({ origin: "http://127.0.0.1:1", config: base });
    expect(auth.lookupUser("alice")!.teams).toBeUndefined();
    expect(auth.teamNames()).toEqual([]);
  });
  it("limits members to their teams, by id or sign-in group, and never limits an account that manages users", () => {
    const auth = new TeamAuth({ origin: "http://127.0.0.1:1", config: { ...base, teams: { payments: { members: ["alice"] }, search: { groups: ["sec-search"] } } } });
    expect(auth.teamNames()).toEqual(["payments", "search"]);
    expect(auth.lookupUser("alice")!.teams).toEqual(["payments"]);
    expect(auth.lookupUser("bob")!.teams).toEqual([]);
    expect(auth.lookupUser("bob", undefined, ["sec-search"])!.teams).toEqual(["search"]);
    expect(auth.lookupUser("owner")!.teams).toBeNull();
  });
  it("refuses a configuration with bad teams", () => {
    expect(() => new TeamAuth({ origin: "http://127.0.0.1:1", config: { ...base, teams: { Bad: {} } } })).toThrow("Invalid teams");
  });
});
