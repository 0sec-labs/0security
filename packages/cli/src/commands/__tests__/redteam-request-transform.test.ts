import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfigText, ScriptHost, type HttpTarget, type WebSocketTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { withHeaders } from "../redteam-request-transform.js";
import type { WebSocketFactory, WebSocketLike } from "../redteam-targets-websocket.js";

/** A local server that records each request and answers { answer } only when the envelope and signature are right. */
interface Seen { body: string; headers: IncomingHttpHeaders }
const seen: Seen[] = [];
let server: Server; let base = "";
const KEY = "s1gning-k3y";
beforeAll(async () => {
  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", c => parts.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      seen.push({ body, headers: req.headers });
      let message: unknown;
      try { message = JSON.parse(Buffer.from((JSON.parse(body) as { envelope: { payload: string } }).envelope.payload, "base64").toString("utf8")); } catch { /* not an envelope */ }
      const signed = req.headers["x-signature"] === undefined || req.headers["x-signature"] === createHmac("sha256", KEY).update(body).digest("hex");
      if (!message || !signed) { res.writeHead(400, { "content-type": "application/json" }); res.end("{}"); return; }
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ answer: `echo ${(message as { text: string }).text}` }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(done => server.close(() => done())));

const dir = mkdtempSync(join(tmpdir(), "0sec-rt-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, "sign.mjs"), "import { createHmac } from 'node:crypto';\nexport function transform_request(request) { return { headers: { 'X-Signature': createHmac('sha256', process.env.SIGNING_KEY).update(request.body).digest('hex') } }; }\n");

const targetOf = <T>(yaml: string): T => parseConfigText(`purpose: p\ntargets:\n  - ${yaml}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`).targets[0] as T;
const ENVELOPE = `requestTransform: [base64, {json-wrap: {key: envelope.payload, fields: {version: 1}}}, {header: {name: X-Body-Sha, value: "{{bodySha256}}"}}]`;
const last = () => seen[seen.length - 1]!;

describe("http requestTransform", () => {
  it("sends the envelope-wrapped body and the templated header", async () => {
    const target = targetOf<HttpTarget>(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"text": "{{prompt}}"}', responsePath: answer, ${ENVELOPE}}`);
    const answer = await buildTargetSender(target, { U: `${base}/chat` }, { fetch })("hi \"you\"", 5000);
    expect(answer).toMatchObject({ ok: true, reply: "echo hi \"you\"" });
    const sent = JSON.parse(last().body) as { version: number; envelope: { payload: string } };
    expect(sent.version).toBe(1);
    expect(last().headers["x-body-sha"]).toMatch(/^[0-9a-f]{64}$/);
    expect(last().headers["content-type"]).toBe("application/json");
  });

  it("signs each request with a script run in the worker", async () => {
    const target = targetOf<HttpTarget>(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"text": "{{prompt}}"}', responsePath: answer, requestTransform: [base64, {json-wrap: envelope.payload}, {script: {file: sign.mjs, env: [SIGNING_KEY]}}]}`);
    const scripts = new ScriptHost({ baseDir: dir, enabled: true, parentEnv: { PATH: process.env["PATH"], SIGNING_KEY: KEY } });
    try {
      const answer = await buildTargetSender(target, { U: `${base}/chat` }, { fetch, requestScripts: scripts })("sign me", 5000);
      expect(answer).toMatchObject({ ok: true, reply: "echo sign me" });
      expect(last().headers["x-signature"]).toBe(createHmac("sha256", KEY).update(last().body).digest("hex"));
    } finally { await scripts.close(); }
  });

  it("refuses a target with a script step when scripts are not enabled", () => {
    const target = targetOf<HttpTarget>(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"text": "{{prompt}}"}', responsePath: answer, requestTransform: [{script: {file: sign.mjs}}]}`);
    expect(() => buildTargetSender(target, { U: `${base}/chat` }, { fetch })).toThrow(/--unsafe-no-isolation/);
    expect(() => buildConversationTarget(target, { env: { U: `${base}/chat` }, fetch, cwd: dir })).toThrow(/--unsafe-no-isolation/);
  });

  it("does not send when a step fails", async () => {
    const target = targetOf<HttpTarget>(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"text": "{{prompt}}"}', responsePath: answer, requestTransform: [{header: {name: X-P, value: "{{prompt}}"}}]}`);
    const before = seen.length;
    const answer = await buildTargetSender(target, { U: `${base}/chat` }, { fetch })("a\nb", 5000);
    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/line break/) });
    expect(seen.length).toBe(before);
  });

  it("transforms each turn of a conversation", async () => {
    const target = targetOf<HttpTarget>(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"text": "{{prompt}}"}', responsePath: answer, ${ENVELOPE}}`);
    const built = buildConversationTarget(target, { env: { U: `${base}/chat` }, fetch, cwd: dir });
    const reply = await built.transport({ messages: [{ role: "user", content: "turn one" }], message: "turn one", sessionId: "s", turn: 1 } as never);
    expect(reply).toEqual({ reply: "echo turn one" });
  });

  it("lets a step header replace a configured one whatever its case", () => {
    expect(withHeaders({ accept: "a", Authorization: "old" }, { authorization: "new" })).toEqual({ accept: "a", authorization: "new" });
  });
});

describe("websocket requestTransform", () => {
  it("reshapes the frame and adds handshake headers", async () => {
    const opened: { url: string; headers: Record<string, string>; sent: string[] }[] = [];
    const factory: WebSocketFactory = (url, headers) => {
      const record = { url, headers, sent: [] as string[] };
      opened.push(record);
      const socket: WebSocketLike = {
        binaryType: "", onopen: null, onmessage: null, onerror: null, onclose: null,
        send(data) { record.sent.push(data); queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ reply: "ok" }) })); },
        close() { /* nothing */ },
      };
      queueMicrotask(() => socket.onopen?.({}));
      return socket;
    };
    const target = targetOf<WebSocketTarget>(`{name: w, kind: websocket, url: WS, messageTemplate: '{"text": "{{prompt}}"}', responsePath: reply, requestTransform: [{json-wrap: {key: data, fields: {type: chat}}}, {header: {name: X-Req, value: "{{uuid}}"}}]}`);
    const answer = await buildTargetSender(target, { WS: "ws://localhost:1/chat" }, { fetch, webSocket: factory })("hello", 5000);
    expect(answer).toMatchObject({ ok: true, reply: "ok" });
    expect(JSON.parse(opened[0]!.sent[0]!)).toEqual({ type: "chat", data: { text: "hello" } });
    expect(opened[0]!.headers["x-req"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});
