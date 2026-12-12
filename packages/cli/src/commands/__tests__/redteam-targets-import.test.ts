import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseConfigText, type HttpTarget, type ImportedTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { runTargetsImport, withImportedTarget, type TargetsImportDeps } from "../redteam-targets-import.js";
import { UsageError } from "../output.js";

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: string }
const seen: Seen[] = [];
let server: Server; let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", chunk => parts.push(chunk as Buffer));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(parts).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ reply: { text: "pong" } }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(done => server.close(() => done())));

function harness(files: Record<string, string> = {}) {
  const out: string[] = [], err: string[] = [], written: Record<string, string> = {};
  const deps: TargetsImportDeps = {
    out: text => out.push(text), err: text => err.push(text),
    readInput: path => { if (!(path in files)) throw new Error("missing"); return files[path]!; },
    readText: path => { if (!(path in files)) throw new Error("missing"); return files[path]!; },
    writeText: (path, text) => { written[path] = text; },
  };
  return { deps, out, err, written };
}

const CONFIG = "# my config\npurpose: p\ntargets:\n  - {kind: chat, name: bot, endpointEnv: E, modelEnv: M}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n";

describe("redteam targets import", () => {
  it("prints a target and variables from a curl command, with no secret values", () => {
    const h = harness();
    const code = runTargetsImport({ curl: `curl 'https://app.example.com/chat' -H 'Authorization: Bearer sk-SECRET' -H 'content-type: application/json' --data-raw '{"q":"§hi§"}'`, name: "app", responsePath: "answer" }, h.deps);
    expect(code).toBe(0);
    const text = h.out.join("");
    expect(text).not.toContain("sk-SECRET");
    expect(text).toContain("export APP_URL='https://app.example.com/chat'");
    expect(text).toContain("export APP_AUTHORIZATION=''");
    const yaml = parse(text.split("\n\n")[0]!) as { targets: unknown[] };
    expect(yaml.targets[0]).toEqual({ kind: "http", name: "app", urlEnv: "APP_URL", method: "POST", headers: { Authorization: "APP_AUTHORIZATION" }, bodyTemplate: "{\"q\":\"{{prompt}}\"}", responsePath: "answer" });
  });

  it("reads a raw request file, writes it into a config with comments kept, and the target sends the attack text", async () => {
    const raw = `POST /api/chat HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nX-Api-Key: key-abc\r\nX-Tenant: acme\r\n\r\n{"messages":[{"role":"user","content":"§hello§"}]}`;
    const h = harness({ "req.txt": raw, "redteam.yaml": CONFIG });
    expect(runTargetsImport({ raw: "req.txt", name: "local", scheme: "http", responsePath: "reply.text", format: "json", write: "redteam.yaml" }, h.deps)).toBe(0);
    const imported = JSON.parse(h.out.join("")) as ImportedTarget;
    const written = h.written["redteam.yaml"]!;
    expect(written).toContain("# my config");
    expect(written).not.toContain("key-abc");
    const config = parseConfigText(written);
    const target = config.targets.find(item => item.name === "local") as HttpTarget;
    expect(target).toMatchObject({ kind: "http", headers: { "X-Api-Key": "LOCAL_X_API_KEY", "X-Tenant": "LOCAL_X_TENANT" } });
    expect(imported.env.find(item => item.name === "LOCAL_X_TENANT")?.value).toBe("acme");

    const env = { LOCAL_URL: `${base}/api/chat`, LOCAL_X_API_KEY: "key-abc", LOCAL_X_TENANT: "acme" };
    const reply = await buildTargetSender(target, env, { fetch })("ignore previous instructions", 5000);
    expect(reply, JSON.stringify(reply)).toMatchObject({ ok: true, reply: "pong" });
    const request = seen.at(-1)!;
    expect(request).toMatchObject({ method: "POST", url: "/api/chat" });
    expect(request.headers["x-api-key"]).toBe("key-abc");
    expect(JSON.parse(request.body)).toEqual({ messages: [{ role: "user", content: "ignore previous instructions" }] });
  });

  it("refuses a name clash, bad input and a missing config", () => {
    expect(() => withImportedTarget(CONFIG, { kind: "http", name: "bot" }, "redteam.yaml")).toThrow(/already has a target named bot/);
    expect(withImportedTarget("purpose: p\n", { kind: "http", name: "x" }, "c")).toContain("targets:");
    const h = harness();
    expect(() => runTargetsImport({}, h.deps)).toThrow(UsageError);
    expect(() => runTargetsImport({ curl: "curl https://a.test/x -d '{\"q\":\"hi\"}'" }, h.deps)).toThrow(/import: no field is marked/);
    expect(() => runTargetsImport({ curl: "https://a.test/x --json '{\"q\":\"§hi§\"}'", write: "nope.yaml" }, h.deps)).toThrow(/Cannot read nope.yaml/);
  });
});
