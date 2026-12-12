import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyDir, nodeHistoryFs, saveRun } from "@0/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorStatusCode, json } from "../../web/dashboard-http.js";
import { handleRedteamRequest, type RedteamRouteContext } from "../../web/redteam-routes.js";
import { consoleBase, runHistoryPublish, underBase, type PublishDeps } from "../redteam-history-publish.js";

const TOKEN = "console-token-0123456789";
const roots: string[] = [];
const tempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); roots.push(dir); return dir; };
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** The console's red team routes behind a bearer check standing in for its control-token guard. */
async function consoleServer(context: RedteamRouteContext): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { json(res, 403, { error: "Invalid or missing control token" }); return; }
      try { if (!await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), context)) json(res, 404, { error: "Not found" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }) };
}

function project(): { config: string; id: string } {
  const config = join(tempDir("rt-publish-src-"), "redteam.yaml");
  const results = { schema: "0-redteam-results/1", results: [{ id: "inj", target: "bot", status: "obeyed", area: "Prompt injection", reason: "leaked api_key=sk-abcdefghijklmnop" }] };
  const { id } = saveRun("attack", results, { dir: historyDir(config), configFile: config, configHash: "abc123", fs: nodeHistoryFs });
  return { config, id };
}

function deps(env: NodeJS.ProcessEnv, extra: Partial<PublishDeps> = {}) {
  const out: string[] = []; const err: string[] = []; const calls: string[] = [];
  const value: PublishDeps = {
    out: t => out.push(t), err: t => err.push(t), fs: nodeHistoryFs, env,
    fetch: (input, init) => { calls.push(String(input)); return fetch(input, init); },
    localConsole: async () => null, ...extra,
  };
  return { deps: value, out, err, calls };
}

describe("redteam history publish", () => {
  let consoleRoot: string; let handle: Awaited<ReturnType<typeof consoleServer>>;
  beforeAll(async () => { consoleRoot = tempDir("rt-publish-console-"); handle = await consoleServer({ root: consoleRoot, env: {} }); });
  afterAll(async () => { await handle.close(); });

  it("uploads a saved run to a local console and prints the link to its run page", async () => {
    const { config, id } = project();
    const h = deps({ ZERO_CONSOLE_TOKEN: TOKEN });
    expect(await runHistoryPublish("latest", { config, consoleUrl: `${handle.base}/` }, h.deps)).toBe(0);
    expect(h.out.join("")).toBe(`${handle.base}/redteam/runs/${id}\n`);
    expect(h.err.join("\n")).toContain(`Published run ${id}`);
    const stored = join(consoleRoot, ".redteam", "runs", `${id}.json`);
    expect(existsSync(stored)).toBe(true);
    expect(readFileSync(stored, "utf8")).not.toContain("sk-abcdefghijklmnop");
    // The run page of the console reads it.
    const view = await (await fetch(`${handle.base}/api/redteam/runs/${id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as { id: string; fail: number };
    expect(view).toMatchObject({ id, fail: 1 });
    // Publishing again changes nothing.
    const again = deps({ ZERO_CONSOLE_TOKEN: TOKEN });
    expect(await runHistoryPublish(id, { config, consoleUrl: handle.base }, again.deps)).toBe(0);
    expect(again.err.join("\n")).toContain("already holds");
  });

  it("finds the token of a console on this computer when the variable is unset", async () => {
    const { config } = project();
    const h = deps({}, { localConsole: async () => ({ url: `${handle.base}/`, token: TOKEN }) });
    expect(await runHistoryPublish("latest", { config, consoleUrl: handle.base }, h.deps)).toBe(0);
    const other = deps({}, { localConsole: async () => ({ url: "http://127.0.0.1:1/", token: TOKEN }) });
    await expect(runHistoryPublish("latest", { config, consoleUrl: handle.base }, other.deps)).rejects.toThrow(/ZERO_CONSOLE_TOKEN/);
    expect(other.calls).toEqual([]);
  });

  it("sends nothing and prints no link without explicit configuration", async () => {
    const { config } = project();
    const h = deps({ ZERO_CONSOLE_TOKEN: TOKEN });
    await expect(runHistoryPublish("latest", { config }, h.deps)).rejects.toThrow(/--console-url/);
    const off = deps({ ZERO_CONSOLE_TOKEN: TOKEN, ZERO_REDTEAM_SHARING: "off" });
    await expect(runHistoryPublish("latest", { config, consoleUrl: handle.base }, off.deps)).rejects.toThrow(/turned off/);
    expect([...h.calls, ...off.calls, ...h.out, ...off.out]).toEqual([]);
  });

  it("reports the console's refusal: a wrong token, or sharing turned off on the console", async () => {
    const { config } = project();
    await expect(runHistoryPublish("latest", { config, consoleUrl: handle.base, tokenEnv: "MY_TOKEN" }, deps({ MY_TOKEN: "wrong" }).deps)).rejects.toThrow(/403/);
    const closed = await consoleServer({ root: tempDir("rt-publish-closed-"), env: { ZERO_REDTEAM_SHARING: "off" } });
    try { await expect(runHistoryPublish("latest", { config, consoleUrl: closed.base }, deps({ ZERO_CONSOLE_TOKEN: TOKEN }).deps)).rejects.toThrow(/Sharing is turned off/); }
    finally { await closed.close(); }
  });

  it("accepts https, or http only for this computer, and never credentials in the URL", () => {
    expect(underBase(consoleBase("https://console.example.com/base/"), "/x")).toBe("https://console.example.com/base/x");
    expect(consoleBase("http://localhost:4000").origin).toBe("http://localhost:4000");
    expect(() => consoleBase("http://console.example.com")).toThrow(/https/);
    expect(() => consoleBase("https://u:p@console.example.com")).toThrow(/password/);
    expect(() => consoleBase("https://console.example.com/?x=1")).toThrow(/query/);
    expect(() => consoleBase("file:///etc/passwd")).toThrow(/https/);
  });
});
