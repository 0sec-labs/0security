import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    handle = await serve({ root, actor: req => req.headers["x-test-user"] as string | undefined, teams: () => ["support"] });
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

  it("records only the reviewed suggestion from a visible matched run and leaves promotion explicit", async () => {
    const runs = join(root, ".redteam", "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(join(root, "prompts", "reply.yaml"), "template: Hello {{who}}.\nmodel: example\n");
    const base = `${handle.base}/api/prompts/reply`;
    const { version: sourceVersion } = await (await post(`${base}/labels`, { label: "production", version: "current" })).json() as { version: string };
    const id = "20261210T100001Z-abcdef13";
    const body = { runId: id, promptId: "variant", template: "Welcome {{who}}!", sourceVersion };
    const save = (team = "support", target = "t", template = body.template) => {
      const cell = { case: "c", target: "t", status: "pass", input: "x", assertions: [] };
      const results = {
        schema: "0.redteam.eval.v1", toolVersion: "x", configHash: "h", configPath: "redteam.yaml", startedAt: "2026-12-10T10:00:00Z", completedAt: "2026-12-10T10:00:01Z", minPass: 1, stopped: false, exitCode: 0,
        targets: [{ target: "t", kind: "chat", total: 2, pass: 2, fail: 0, inconclusive: 0, passRate: 1, verdict: "pass" }],
        cells: [{ ...cell, prompt: "baseline", promptRef: "reply:production", promptVersion: sourceVersion }, { ...cell, prompt: "variant", target }],
        suggestedPrompts: [{ from: "baseline", id: "variant", template }], warnings: [],
      };
      writeFileSync(join(runs, `${id}.json`), JSON.stringify({ schema: "0.redteam.run.v1", id, team, kind: "eval", createdAt: "2026-12-10T10:00:01Z", configHash: "h", configFile: "redteam.yaml", summary: { total: 2, failed: 0, passed: 2, inconclusive: 0, passRate: 1, targets: ["t"] }, results }));
    };
    const url = `${base}/candidate`;
    save("private");
    expect((await post(url, body)).status).toBe(404);
    expect(await (await fetch(`${base}/results`)).json()).toMatchObject({ versions: [] });
    save("support", "other");
    expect((await post(url, body)).status).toBe(409);
    save("support", "t", "Wrong {{variable}}.");
    expect((await post(url, { ...body, template: "Wrong {{variable}}." })).status).toBe(422);
    save();
    expect((await post(url, { ...body, template: "Changed" })).status).toBe(409);
    const candidate = await (await post(url, body)).json() as { version: string };
    expect(candidate).toMatchObject({ created: true });
    expect(await (await post(url, body)).json()).toMatchObject({ created: false, version: candidate.version });
    expect(await (await fetch(`${base}?version=${candidate.version}`)).json()).toMatchObject({ template: body.template, model: "example" });
    expect(await (await fetch(base)).json()).toMatchObject({ version: sourceVersion });
    expect(await (await fetch(`${base}?label=production`)).json()).toMatchObject({ version: sourceVersion });
    expect(await (await post(`${base}/labels`, { label: "production", version: candidate.version })).json()).toMatchObject({ previous: sourceVersion });
    expect(await (await post(`${base}/rollback`, { label: "production" })).json()).toMatchObject({ version: sourceVersion });
  });

  it("refuses a version log or versions folder that is a symbolic link, also a dangling one", async () => {
    const outside = mkdtempSync(join(tmpdir(), "prompts-outside-"));
    const project = mkdtempSync(join(tmpdir(), "prompts-link-"));
    const own = await serve({ root: project, actor: () => "ana", teams: () => ["support"] });
    try {
      mkdirSync(join(project, "prompts", ".versions"), { recursive: true });
      writeFileSync(join(project, "prompts", "evil.yaml"), FILE.replace("greet", "evil"));
      symlinkSync(join(outside, "planted.jsonl"), join(project, "prompts", ".versions", "evil.jsonl"));
      for (const [path, body] of [["commit", {}], ["labels", { label: "production", version: "current" }], ["rollback", { label: "production" }]] as const) {
        expect((await post(`${own.base}/api/prompts/evil/${path}`, body)).status).toBeGreaterThanOrEqual(400);
      }
      expect(existsSync(join(outside, "planted.jsonl"))).toBe(false);
      writeFileSync(join(outside, "secret.jsonl"), "secret\n");
      rmSync(join(project, "prompts", ".versions", "evil.jsonl"));
      symlinkSync(join(outside, "secret.jsonl"), join(project, "prompts", ".versions", "evil.jsonl"));
      expect((await fetch(`${own.base}/api/prompts/evil/history`)).status).toBe(400);
      rmSync(join(project, "prompts", ".versions"), { recursive: true });
      symlinkSync(join(outside, "gone"), join(project, "prompts", ".versions"));
      expect((await post(`${own.base}/api/prompts/evil/commit`, {})).status).toBe(400);
      expect(existsSync(join(outside, "gone"))).toBe(false);
    } finally { await own.close(); rmSync(project, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
  });
});
