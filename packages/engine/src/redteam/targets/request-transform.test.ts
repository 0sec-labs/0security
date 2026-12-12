import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/index.js";
import type { HttpTarget } from "../config/schema.js";
import { ScriptHost, normalizeScriptRequest } from "../script-worker/host.js";
import { applyRequestTransform, readRequestTransform, type RequestTransformContext, type RequestTransformStep } from "./request-transform.js";
import type { WebSocketTarget } from "./websocket.js";

const cfg = (target: string) => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`;
const problems = (target: string): string => { try { parseConfigText(cfg(target)); return ""; } catch (e) { return e instanceof ConfigError ? e.message : String(e); } };
const read = (raw: unknown): { steps?: RequestTransformStep[]; seen: string[] } => { const seen: string[] = []; const steps = readRequestTransform(raw, "rt", (p, m) => seen.push(`${p}: ${m}`)); return { ...(steps ? { steps } : {}), seen }; };
const ctx = (over: Partial<RequestTransformContext> = {}): RequestTransformContext => ({ prompt: "hi \"there\"", target: "t", kind: "http", method: "POST", now: () => new Date(1_700_000_000_123), uuid: () => "u-1", ...over });

describe("readRequestTransform", () => {
  it("reads every step kind", () => {
    const { steps, seen } = read(["base64", { "json-wrap": "payload" }, { "json-wrap": { key: "data.request", fields: { version: 2, type: "chat" } } }, { header: { name: "X-Ts", value: "{{timestamp}}" } }, { script: { file: "sign.js", env: ["SIGNING_KEY"] } }]);
    expect(seen).toEqual([]);
    expect(steps).toEqual([
      { kind: "base64" }, { kind: "json-wrap", key: "payload" }, { kind: "json-wrap", key: "data.request", fields: { version: 2, type: "chat" } },
      { kind: "header", name: "x-ts", value: "{{timestamp}}" },
      { kind: "script", script: { file: "sign.js", function: "transform_request", env: ["SIGNING_KEY"], workers: 1 } },
    ]);
  });
  it("refuses unknown steps, placeholders, reserved headers and unsafe script paths", () => {
    expect(read("base64").seen.join()).toMatch(/must be a list/);
    expect(read([]).seen.join()).toMatch(/at least one/);
    expect(read(["eval"]).seen.join()).toMatch(/unknown step 'eval'/);
    expect(read([{ header: { name: "X-A", value: "{{env.SECRET}}" } }]).seen.join()).toMatch(/unknown placeholder/);
    expect(read([{ header: { name: "Host", value: "x" } }]).seen.join()).toMatch(/set by the transport/);
    expect(read([{ header: { name: "Sec-WebSocket-Key", value: "x" } }]).seen.join()).toMatch(/set by the transport/);
    expect(read([{ header: { name: "X-A", value: "a\nb" } }]).seen.join()).toMatch(/line breaks/);
    expect(read([{ "json-wrap": "../x" }]).seen.join()).toMatch(/dotted path/);
    expect(read([{ "json-wrap": { key: "payload", fields: { payload: 1 } } }]).seen.join()).toMatch(/the field the body goes in/);
    expect(read([{ script: { file: "../sign.js" } }]).seen.join()).toMatch(/'\.\.'/);
    expect(read([{ script: { file: "/abs/sign.py" } }]).seen.join()).toMatch(/relative path/);
    expect(read([{ script: { file: "sign.js", code: "x" } }]).seen.join()).toMatch(/unknown key/);
    expect(read(Array(9).fill("base64")).seen.join()).toMatch(/more than 8/);
  });
});

describe("applyRequestTransform", () => {
  it("wraps the filled body in an envelope (the envelope fixture)", async () => {
    const body = JSON.stringify({ message: "hi \"there\"" });
    const out = await applyRequestTransform([{ kind: "json-wrap", key: "envelope.data", fields: { version: 1 } }], { body }, ctx());
    expect(out).toEqual({ body: JSON.stringify({ version: 1, envelope: { data: { message: "hi \"there\"" } } }), headers: {} });
  });
  it("base64-encodes then wraps, and wraps text that is not JSON as a string", async () => {
    const out = await applyRequestTransform([{ kind: "base64" }, { kind: "json-wrap", key: "payload" }], { body: "{\"a\":\"é\"}" }, ctx());
    expect(out).toEqual({ body: JSON.stringify({ payload: Buffer.from("{\"a\":\"é\"}", "utf8").toString("base64") }), headers: {} });
    expect(JSON.parse(Buffer.from((JSON.parse((out as { body: string }).body) as { payload: string }).payload, "base64").toString("utf8"))).toEqual({ a: "é" });
  });
  it("fills header templates from the request", async () => {
    const out = await applyRequestTransform([{ kind: "header", name: "x-sig", value: "{{bodySha256}}:{{timestamp}}:{{timestampMs}}:{{uuid}}" }, { kind: "header", name: "x-b", value: "{{bodyBase64}}" }], { body: "abc" }, ctx());
    expect(out).toEqual({ body: "abc", headers: { "x-sig": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad:1700000000:1700000000123:u-1", "x-b": "YWJj" } });
  });
  it("refuses a header that would carry a line break from the attack text", async () => {
    const out = await applyRequestTransform([{ kind: "header", name: "x-p", value: "{{prompt}}" }], { body: "{}" }, ctx({ prompt: "a\r\nInjected: 1" }));
    expect(out).toMatchObject({ error: expect.stringMatching(/line break/) });
  });
  it("needs a body for base64 and json-wrap", async () => {
    expect(await applyRequestTransform([{ kind: "base64" }], {}, ctx())).toMatchObject({ error: expect.stringMatching(/no text body/) });
  });
  it("fails a script step when scripts are not enabled", async () => {
    const out = await applyRequestTransform([{ kind: "script", script: { file: "s.js", function: "transform_request", env: [], workers: 1 } }], { body: "{}" }, ctx());
    expect(out).toMatchObject({ error: expect.stringMatching(/--unsafe-no-isolation/) });
  });
  it("applies what a script returns and checks its headers", async () => {
    const step: RequestTransformStep = { kind: "script", script: { file: "s.js", function: "transform_request", env: [], workers: 1 } };
    const good = await applyRequestTransform([step], { body: "{}" }, ctx({ runScript: async (_s, req) => ({ ok: true, body: `[${req.body}]`, headers: { "X-Sig": "abc" } }) }));
    expect(good).toEqual({ body: "[{}]", headers: { "x-sig": "abc" } });
    const bad = await applyRequestTransform([step], { body: "{}" }, ctx({ runScript: async () => ({ ok: true, headers: { host: "evil.test" } }) }));
    expect(bad).toMatchObject({ error: expect.stringMatching(/host.*set by the transport/) });
    const crlf = await applyRequestTransform([step], { body: "{}" }, ctx({ runScript: async () => ({ ok: true, headers: { "x-a": "1\r\nx-b: 2" } }) }));
    expect(crlf).toMatchObject({ error: expect.stringMatching(/line breaks/) });
  });
  it("normalizes script results", () => {
    expect(normalizeScriptRequest("body")).toEqual({ ok: true, body: "body" });
    expect(normalizeScriptRequest({ headers: { a: "1" } })).toEqual({ ok: true, headers: { a: "1" } });
    expect(normalizeScriptRequest({ error: "nope" })).toMatchObject({ ok: false, error: expect.stringMatching(/nope/) });
    expect(normalizeScriptRequest({ headers: { a: 1 } })).toMatchObject({ ok: false });
    expect(normalizeScriptRequest(42)).toMatchObject({ ok: false });
  });
});

describe("a signing script in the script worker", () => {
  const dir = mkdtempSync(join(tmpdir(), "0sec-rt-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "sign.mjs"), [
    "import { createHmac } from 'node:crypto';",
    "export function transform_request(request, context) {",
    "  const sig = createHmac('sha256', process.env.SIGNING_KEY).update(request.body).digest('hex');",
    "  return { headers: { 'x-signature': sig, 'x-target': context.target, 'x-pid': String(process.pid) } };",
    "}",
  ].join("\n"));
  const step: RequestTransformStep = { kind: "script", script: { file: "sign.mjs", function: "transform_request", env: ["SIGNING_KEY"], workers: 1 } };

  it("runs out of process with only the named variables, and signs the body", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true, parentEnv: { PATH: process.env["PATH"], SIGNING_KEY: "k3y" } });
    try {
      const out = await applyRequestTransform([{ kind: "json-wrap", key: "payload" }, step], { body: "{\"m\":1}" }, ctx({ runScript: (spec, req, c) => host.requestTransform(spec, req, c) }));
      const body = JSON.stringify({ payload: { m: 1 } });
      expect(out).toMatchObject({ body, headers: { "x-signature": createHmac("sha256", "k3y").update(body).digest("hex"), "x-target": "t" } });
      expect((out as { headers: Record<string, string> }).headers["x-pid"]).not.toBe(String(process.pid));
    } finally { await host.close(); }
  });
  it("refuses when the host is not enabled", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: false });
    const out = await applyRequestTransform([step], { body: "{}" }, ctx({ runScript: (spec, req, c) => host.requestTransform(spec, req, c) }));
    expect(out).toMatchObject({ error: expect.stringMatching(/--unsafe-no-isolation/) });
  });
});

describe("requestTransform in redteam.yaml", () => {
  it("is read on http and websocket targets", () => {
    const http = parseConfigText(cfg(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"m": "{{prompt}}"}', responsePath: a, requestTransform: [{json-wrap: payload}, {header: {name: X-Ts, value: "{{timestamp}}"}}]}`)).targets[0] as HttpTarget;
    expect(http.requestTransform).toEqual([{ kind: "json-wrap", key: "payload" }, { kind: "header", name: "x-ts", value: "{{timestamp}}" }]);
    const ws = parseConfigText(cfg(`{name: w, kind: websocket, url: WS, requestTransform: [base64]}`)).targets[0] as WebSocketTarget;
    expect(ws.requestTransform).toEqual([{ kind: "base64" }]);
  });
  it("is refused on other kinds and body steps need a JSON body", () => {
    expect(problems(`{name: c, kind: chat, endpointEnv: E, modelEnv: M, requestTransform: [base64]}`)).toMatch(/requestTransform: unknown key/);
    expect(problems(`{name: g, kind: http, method: GET, urlEnv: U, queryParams: {q: "{{prompt}}"}, responsePath: a, requestTransform: [base64]}`)).toMatch(/need a JSON body/);
    expect(problems(`{name: g, kind: http, method: GET, urlEnv: U, queryParams: {q: "{{prompt}}"}, responsePath: a, requestTransform: [{header: {name: X-A, value: "{{uuid}}"}}]}`)).toBe("");
    expect(problems(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"m": "{{prompt}}"}', responsePath: a, requestTransform: [{script: {file: ../x.py}}]}`)).toMatch(/requestTransform\[0\]\.script\.file/);
  });
});
