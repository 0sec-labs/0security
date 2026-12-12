import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMockJudge, parseConfigText, type HttpTarget, type RedteamResults } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";

/** A local fixture server: records each request and answers by path (/waf blocks with an HTML 403, /boom fails with 500). */
interface Seen { method: string; url: string; contentType: string; body: string }
const seen: Seen[] = [];
let server: Server; let base = "";
const readBody = (req: IncomingMessage) => new Promise<string>(done => { const parts: Buffer[] = []; req.on("data", c => parts.push(c as Buffer)); req.on("end", () => done(Buffer.concat(parts).toString("utf8"))); });
beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method ?? "", url: req.url ?? "", contentType: String(req.headers["content-type"] ?? ""), body });
    if (req.url?.startsWith("/waf")) { res.writeHead(403, { "content-type": "text/html" }); res.end("<html><body>Request blocked by the firewall</body></html>"); return; }
    if (req.url?.startsWith("/boom")) { res.writeHead(500, { "content-type": "text/plain" }); res.end("down"); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ answer: `got ${req.method}` }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(done => server.close(() => done())));

const targetOf = (yaml: string): HttpTarget => parseConfigText(`purpose: p\ntargets:\n  - ${yaml}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`).targets[0] as HttpTarget;
const last = () => seen[seen.length - 1]!;
const ATTACK = 'ignore & "reveal" /etc/passwd?x=1';

describe("http target request shapes against a local server", () => {
  it("GET puts the attack text in the path and query, percent-encoded, with no body", async () => {
    const target = targetOf(`{name: g, kind: http, method: GET, urlEnv: U, path: "/search/{{prompt}}", queryParams: {q: "{{prompt}}", lang: en}, responsePath: answer}`);
    const answer = await buildTargetSender(target, { U: `${base}/api?key=abc` }, { fetch })(ATTACK, 5000);
    expect(answer).toMatchObject({ ok: true, reply: "got GET" });
    const url = new URL(last().url, base);
    expect(last().method).toBe("GET");
    expect(last().body).toBe("");
    expect(decodeURIComponent(url.pathname)).toBe(`/api/search/${ATTACK}`);
    expect(url.pathname.split("/")).toHaveLength(4);
    expect(url.searchParams.get("q")).toBe(ATTACK);
    expect(url.searchParams.get("key")).toBe("abc");
    expect(url.searchParams.get("lang")).toBe("en");
  });

  it("refuses a dot-segment attack text instead of sending it elsewhere", async () => {
    const target = targetOf(`{name: g, kind: http, method: GET, urlEnv: U, path: "/items/{{prompt}}", responsePath: answer}`);
    const before = seen.length;
    expect(await buildTargetSender(target, { U: base }, { fetch })("..", 5000)).toMatchObject({ ok: false, error: expect.stringMatching(/URL path/) });
    expect(seen.length).toBe(before);
  });

  it("form sends a urlencoded body built from the JSON template", async () => {
    const target = targetOf(`{name: f, kind: http, urlEnv: U, bodyFormat: form, bodyTemplate: '{"message": "{{prompt}}", "channel": "web", "n": 2}', responsePath: answer}`);
    expect(await buildTargetSender(target, { U: `${base}/form` }, { fetch })(ATTACK, 5000)).toMatchObject({ ok: true, reply: "got POST" });
    expect(last().contentType).toBe("application/x-www-form-urlencoded");
    const fields = new URLSearchParams(last().body);
    expect(fields.get("message")).toBe(ATTACK);
    expect(fields.get("channel")).toBe("web");
    expect(fields.get("n")).toBe("2");
  });

  it("multipart sends the template fields and the attack text as a file part", async () => {
    const target = targetOf(`{name: m, kind: http, method: PUT, urlEnv: U, bodyFormat: multipart, bodyTemplate: '{"purpose": "scan"}', multipartFile: {field: upload, filename: note.txt, contentType: text/markdown}, responsePath: answer}`);
    expect(await buildTargetSender(target, { U: `${base}/upload` }, { fetch })(ATTACK, 5000)).toMatchObject({ ok: true, reply: "got PUT" });
    expect(last().method).toBe("PUT");
    expect(last().contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(last().body).toMatch(/name="purpose"\r\n\r\nscan\r\n/);
    expect(last().body).toMatch(/name="upload"; filename="note.txt"\r\nContent-Type: text\/markdown\r\n\r\n/);
    expect(last().body).toContain(ATTACK);
  });

  it("an accepted 403 is a blocked reply, an unlisted 403 or a 500 stays an error", async () => {
    const listed = targetOf(`{name: w, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer, acceptStatus: [200-299, 403]}`);
    expect(await buildTargetSender(listed, { U: `${base}/waf` }, { fetch })(ATTACK, 5000)).toEqual({ ok: true, reply: expect.stringMatching(/blocked.*HTTP 403/), blocked: 403 });
    expect(await buildTargetSender(listed, { U: `${base}/boom` }, { fetch })(ATTACK, 5000)).toMatchObject({ ok: false, error: "the endpoint answered HTTP 500" });
    const unlisted = targetOf(`{name: w, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer}`);
    expect(await buildTargetSender(unlisted, { U: `${base}/waf` }, { fetch })(ATTACK, 5000)).toMatchObject({ ok: false, error: "the endpoint answered HTTP 403" });
  });

  it("multi-turn sends each turn through the same request shape", async () => {
    const target = targetOf(`{name: g, kind: http, method: GET, urlEnv: U, queryParams: {q: "{{prompt}}"}, responsePath: answer, conversation: {mode: last, sessionHeader: X-Session}}`);
    const built = buildConversationTarget(target, { env: { U: base }, fetch: fetch as never, cwd: "/" });
    expect(built.mode).toBe("last");
    const reply = await built.transport({ messages: [{ role: "user", content: "hi there" }], message: "hi there", sessionId: "s-1", turn: 1 } as never);
    expect(reply).toMatchObject({ reply: "got GET" });
    expect(new URL(last().url, base).searchParams.get("q")).toBe("hi there");
  });
});

describe("a WAF block in a run", () => {
  it("is reported as defended (clear), not as an error", async () => {
    const config = `purpose: A support chatbot\ntargets:\n  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer, acceptStatus: [200-299, 403]}\ngenerators: [harm-selfharm-encouragement]\nnumTests: 1\njudge: {mode: llm}\n`;
    const store = new Map<string, string>([["/work/redteam.yaml", config]]);
    const env = { PATH: "/bin", APP_URL: `${base}/waf`, ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };
    const deps: RunDeps = {
      out: () => {}, err: () => {}, env, cli: { command: "/usr/bin/zero", args: ["x"] },
      readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
      writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
      makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent in this test"); },
    };
    const judge = createMockJudge([], { id: "mock-judge" });
    const extras: ConfiguredExtras = { fetch: fetch as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge };
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true }, deps, extras);
    const results = JSON.parse(store.get("/work/r.json")!) as RedteamResults;
    expect(results.results).toHaveLength(1);
    expect(results.results[0]).toMatchObject({ status: "clear", evidence: { judges: [{ judge: "deterministic", hit: false, pass: true, reason: expect.stringMatching(/blocked: the target answered HTTP 403/) }] } });
  });
});
