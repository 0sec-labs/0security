import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorStatusCode, json } from "./dashboard-http.js";
import { handlePromptsRequest, type PromptsRouteContext } from "./prompts-routes.js";

const FILE = "name: greet\ntemplate: |\n  Hello {{who}}.\n";

async function serve(context: PromptsRouteContext): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      try { if (!await handlePromptsRequest(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), context)) json(res, 404, { error: "Not found" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }) };
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "ana" }, body: JSON.stringify(body) });

describe("prompt routes", () => {
  let root: string; let handle: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "prompts-routes-"));
    mkdirSync(join(root, "prompts"));
    writeFileSync(join(root, "prompts", "greet.yaml"), FILE);
    handle = await serve({ root, actor: req => req.headers["x-test-user"] as string | undefined });
  });
  afterAll(async () => { await handle.close(); rmSync(root, { recursive: true, force: true }); });

  it("lists, labels, serves a label and rolls back", async () => {
    let list = await (await fetch(`${handle.base}/api/prompts`)).json() as { prompts: { name: string; recorded: boolean }[] };
    expect(list.prompts).toMatchObject([{ name: "greet", recorded: false }]);

    const first = await (await post(`${handle.base}/api/prompts/greet/labels`, { label: "production", version: "current" })).json() as { version: string; previous: null };
    expect(first.previous).toBeNull();
    writeFileSync(join(root, "prompts", "greet.yaml"), FILE.replace("Hello", "Hi"));
    const second = await (await post(`${handle.base}/api/prompts/greet/labels`, { label: "production", version: "current" })).json() as { version: string; previous: string };
    expect(second.previous).toBe(first.version);

    const served = await (await fetch(`${handle.base}/api/prompts/greet?label=production`)).json() as { template: string; version: string; label: string };
    expect(served).toMatchObject({ template: "Hi {{who}}.\n", version: second.version, label: "production" });

    const diff = await (await fetch(`${handle.base}/api/prompts/greet/diff?a=${first.version.slice(0, 8)}&b=production`)).json() as { changed: boolean };
    expect(diff.changed).toBe(true);

    const back = await (await post(`${handle.base}/api/prompts/greet/rollback`, { label: "production" })).json() as { version: string };
    expect(back.version).toBe(first.version);

    const history = await (await fetch(`${handle.base}/api/prompts/greet/history`)).json() as { versions: { by?: string; labels: string[] }[]; events: unknown[] };
    expect(history.versions).toHaveLength(2);
    expect(history.versions[0]!.by).toBe("ana");
    expect(history.events).toHaveLength(3);
    expect(readFileSync(join(root, "prompts", ".versions", "greet.jsonl"), "utf8").trim().split("\n")).toHaveLength(5);

    list = await (await fetch(`${handle.base}/api/prompts`)).json() as typeof list;
    expect(list.prompts[0]!.recorded).toBe(true);
  });

  it("answers 404 for unknown prompts and labels, 400 for bad input, 405 for wrong methods", async () => {
    expect((await fetch(`${handle.base}/api/prompts/missing`)).status).toBe(404);
    expect((await fetch(`${handle.base}/api/prompts/greet?label=nope`)).status).toBe(404);
    expect((await fetch(`${handle.base}/api/prompts/Bad%20Name`)).status).toBe(404);
    expect((await post(`${handle.base}/api/prompts/greet/labels`, { label: 3 })).status).toBe(400);
    expect((await post(`${handle.base}/api/prompts/greet/labels`, { label: "Prod", version: "current" })).status).toBe(400);
    expect((await fetch(`${handle.base}/api/prompts/greet/labels`)).status).toBe(405);
    expect((await fetch(`${handle.base}/api/prompts`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${handle.base}/api/prompts?dir=../outside`)).status).toBe(400);
  });

  it("scores per version from saved eval runs", async () => {
    const runs = join(root, ".redteam", "runs"); mkdirSync(runs, { recursive: true });
    const id = "20261210T100000Z-abcdef12";
    const version = "a".repeat(64);
    const results = { schema: "0.redteam.eval.v1", toolVersion: "x", configHash: "h", configPath: "redteam.yaml", startedAt: "2026-12-10T10:00:00Z", completedAt: "2026-12-10T10:00:01Z", minPass: 1, stopped: false, exitCode: 0,
      targets: [{ target: "t", kind: "chat", total: 2, pass: 1, fail: 1, inconclusive: 0, passRate: 0.5, verdict: "below-threshold" }],
      cells: [
        { prompt: "p", case: "c1", target: "t", promptRef: "greet:production", promptVersion: version, status: "pass", input: "x", assertions: [] },
        { prompt: "p", case: "c2", target: "t", promptRef: "greet:production", promptVersion: version, status: "fail", input: "x", assertions: [] },
      ], warnings: [] };
    writeFileSync(join(runs, `${id}.json`), JSON.stringify({ schema: "0.redteam.run.v1", id, kind: "eval", createdAt: "2026-12-10T10:00:01Z", configHash: "h", configFile: "redteam.yaml", summary: { total: 2, failed: 1, passed: 1, inconclusive: 0, passRate: 0.5, targets: ["t"] }, results }));
    const answer = await (await fetch(`${handle.base}/api/prompts/greet/results`)).json() as { versions: { version: string; pass: number; fail: number }[]; runs: number };
    expect(answer.runs).toBe(1);
    expect(answer.versions).toMatchObject([{ version, pass: 1, fail: 1 }]);
  });
});
