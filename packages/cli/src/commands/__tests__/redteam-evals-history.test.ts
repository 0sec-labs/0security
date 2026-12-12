import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockJudge } from "@0/engine";
import { afterAll, describe, expect, it } from "vitest";
import { runHistoryCompare, runHistoryList } from "../redteam-history.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { handleRedteamRequest } from "../../web/redteam-routes.js";
import type { RunDeps } from "../redteam-run.js";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const CONFIG = `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:
    - id: refund
      vars: {q: "refund after 30 days?"}
      assert:
        - {type: contains, value: "30 days"}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1" };

/** One real evals run against a real temp directory, so history, compare and serve read exactly what the command wrote. */
async function evalsRun(config: string, reply: string, minute: number, labels: { description?: string; tag?: string[] } = {}): Promise<number> {
  const out: string[] = []; const written = new Map<string, string>();
  const deps: RunDeps = {
    out: t => out.push(t), err: () => {}, env: ENV, cli: { command: "x", args: [] },
    readText: p => readFileSync(p, "utf8"), writeText: () => {}, writeOutput: (p, t) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  const fetcher = async (): Promise<Response> => new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200, headers: { "content-type": "application/json" } });
  return runRedteamEvals({ config, results: join(config, "..", "r.json"), ...labels }, deps, { fetch: fetcher as unknown as typeof fetch, now: () => new Date(Date.UTC(2026, 0, 1, 0, minute)), createJudgeModel: () => createMockJudge([]) });
}

describe("eval runs in the run history", () => {
  it("stores --description and --tag with the saved run, and refuses a bad tag before running", async () => {
    const root = mkdtempSync(join(tmpdir(), "rt-evals-labels-")); roots.push(root);
    const config = join(root, "redteam.yaml");
    writeFileSync(config, CONFIG);
    await expect(evalsRun(config, "x", 1, { tag: ["no-value"] })).rejects.toThrow(/key=value/);
    expect(await evalsRun(config, "Refunds work within 30 days.", 1, { description: "baseline", tag: ["model=a-1"] })).toBe(0);
    const listed: string[] = [];
    runHistoryList({ config, format: "json", tag: ["model=a-1"] }, { out: t => listed.push(t), err: () => {}, fs: (await import("@0/engine")).nodeHistoryFs, writeText: () => {} });
    expect((JSON.parse(listed.join("")) as { runs: unknown[] }).runs).toEqual([expect.objectContaining({ description: "baseline", tags: { "model": "a-1" } })]);
  });

  it("lists, compares and serves two saved eval runs consistently, and gates a new failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "rt-evals-history-")); roots.push(root);
    const config = join(root, "redteam.yaml");
    writeFileSync(config, CONFIG);
    expect(await evalsRun(config, "Refunds work within 30 days.", 1)).toBe(0);
    expect(await evalsRun(config, "No idea.", 2)).toBe(1);

    const listed: string[] = [];
    runHistoryList({ config, format: "json" }, { out: t => listed.push(t), err: () => {}, fs: (await import("@0/engine")).nodeHistoryFs, writeText: () => {} });
    const runs = (JSON.parse(listed.join("")) as { runs: { id: string; kind: string; summary: { failed?: number } }[] }).runs;
    expect(runs.map(r => r.kind)).toEqual(["eval", "eval"]);
    // Both runs were saved within the same moment, so tell them apart by what they hold.
    const newer = runs.find(r => r.summary.failed === 1)!; const older = runs.find(r => r.summary.failed === 0)!;
    expect(newer).toBeDefined(); expect(older).toBeDefined();

    const compared: string[] = [];
    const deps = { out: (t: string) => compared.push(t), err: () => {}, fs: (await import("@0/engine")).nodeHistoryFs, writeText: () => {} };
    expect(runHistoryCompare(older.id, newer.id, { config, format: "json" }, deps)).toBe(1);
    const cmp = JSON.parse(compared.join("")) as { regressions: { id: string; target: string; before: string; after: string }[] };
    expect(cmp.regressions.map(r => [r.id, r.target, r.before, r.after])).toEqual([["terse/refund", "bot", "pass", "fail"]]);
    // The other direction is a fix, not a regression, and --fail-on-new stays quiet.
    expect(runHistoryCompare(newer.id, older.id, { config, format: "json", failOnNew: true }, { ...deps, out: () => {} })).toBe(0);

    // The console's Red team routes, with the project folder the config lives in.
    const server = createServer((req, res) => { void handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), { root }); });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/redteam`;
      const get = (path: string) => fetch(`${base}${path}`);
      const served = await (await get("/compare?a=" + older.id + "&b=" + newer.id)).json() as { regressions: unknown[] };
      expect(served.regressions).toHaveLength(1);
      const junit = await get(`/runs/${newer.id}/export?format=junit`);
      expect(junit.status).toBe(200);
      expect(junit.headers.get("content-type")).toContain("application/xml");
      const xml = await junit.text();
      expect(xml).toContain('failures="1"');
      expect(xml).toContain('name="terse / refund"');
      expect((await (await get(`/runs/${older.id}/export?format=csv`)).text()).split("\r\n")[1]).toContain("bot,bot,terse,terse / refund,pass");
      expect((await get(`/runs/${newer.id}/export?format=sarif`)).status).toBe(400);
    } finally { await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }); }
  });
});
