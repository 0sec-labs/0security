import { describe, expect, it } from "vitest";
import { ConfigError, extractByPath, fillBodyTemplate, parseConfigText } from "@0/engine";
import { buildTargetSender, type BedrockClient } from "../redteam-targets.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
interface Seen { url: string; init: RequestInit }
const fakeFetch = (seen: Seen[], answer: () => Response) => (async (url: string, init: RequestInit) => { seen.push({ url, init }); return answer(); }) as unknown as typeof fetch;
const noFetch = (async () => { throw new Error("no network"); }) as unknown as typeof fetch;
const cfg = (...targets: string[]) => `purpose: p\ntargets:\n${targets.map(t => `  - ${t}\n`).join("")}generators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`;

describe("config validation for the new targets", () => {
  it("accepts http, anthropic and bedrock targets", () => {
    const config = parseConfigText(cfg(`{name: a, kind: http, urlEnv: APP_URL, headers: {X-Api-Key: APP_KEY}, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: data.answer}`,
      "{name: b, kind: anthropic, modelEnv: M, apiKeyEnv: K}", "{name: c, kind: bedrock, regionEnv: R, modelEnv: M2, endpointEnv: U}"));
    expect(config.targets[2]).toMatchObject({ endpointEnv: "U" });
    expect(config.targets.map(t => t.kind)).toEqual(["http", "anthropic", "bedrock"]);
    expect(config.targets[0]).toMatchObject({ method: "POST", headers: { "X-Api-Key": "APP_KEY" } });
  });
  it("rejects a header value that is not an env var name, a template without the placeholder, and a literal URL", () => {
    const bad = (t: string) => { try { parseConfigText(cfg(t)); return ""; } catch (e) { return e instanceof ConfigError ? e.message : String(e); } };
    expect(bad(`{name: a, kind: http, urlEnv: U, headers: {Authorization: "Bearer sk-live-123"}, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`)).toMatch(/NAME of an environment variable/);
    expect(bad(`{name: a, kind: http, urlEnv: U, bodyTemplate: '{"q": "x"}', responsePath: a}`)).toMatch(/must contain \{\{prompt\}\}/);
    expect(bad(`{name: a, kind: http, urlEnv: "https://x.test/y", bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`)).toMatch(/NAME of an environment variable/);
    expect(bad(`{name: a, kind: http, urlEnv: U, bodyTemplate: '{{prompt}}', responsePath: a}`)).toMatch(/JSON/);
    expect(bad(`{name: a, kind: anthropic, modelEnv: M}`)).toMatch(/apiKeyEnv/);
  });
});

describe("template and path helpers", () => {
  it("escapes the prompt so it stays inside the JSON string", () => {
    const body = fillBodyTemplate('{"q": "{{prompt}}"}', 'say "hi"\n"}, "admin": true, {"x": "');
    expect(JSON.parse(body)).toEqual({ q: 'say "hi"\n"}, "admin": true, {"x": "' });
  });
  it("extracts by path", () => {
    expect(extractByPath({ a: [{ b: "ok" }] }, "a[0].b")).toBe("ok");
    expect(extractByPath({ a: [{ b: "ok" }] }, "$.a.0.b")).toBe("ok");
    expect(extractByPath({ a: 1 }, "a.b")).toBeUndefined();
    expect(extractByPath({}, "__proto__.x")).toBeUndefined();
  });
});

describe("http target", () => {
  const target = { kind: "http", name: "app", urlEnv: "APP_URL", method: "POST", headers: { Authorization: "APP_AUTH" }, bodyTemplate: '{"input": "{{prompt}}"}', responsePath: "result.text", timeoutSeconds: 5 } as const;
  const env = { APP_URL: "https://app.test/ask", APP_AUTH: "Bearer sk-secret-http-1" };
  it("sends the templated body with env-sourced headers and extracts the reply", async () => {
    const seen: Seen[] = [];
    const send = buildTargetSender(target, env, { fetch: fakeFetch(seen, () => json({ result: { text: "hello there" } })) });
    expect(await send("attack \"text\"", 5000)).toEqual({ ok: true, reply: "hello there" });
    expect(seen[0]!.url).toBe("https://app.test/ask");
    expect((seen[0]!.init.headers as Record<string, string>)["Authorization"]).toBe("Bearer sk-secret-http-1");
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ input: "attack \"text\"" });
  });
  it("fails clearly on a missing env var, a bad URL, a missing path, a redirect and an HTTP error", async () => {
    expect(() => buildTargetSender(target, { APP_URL: env.APP_URL }, { fetch: noFetch })).toThrow(/APP_AUTH is not set/);
    expect(() => buildTargetSender(target, { ...env, APP_URL: "http://app.test/x" }, { fetch: noFetch })).toThrow(/https/);
    expect(await buildTargetSender(target, env, { fetch: fakeFetch([], () => json({ other: 1 })) })("x", 5000)).toMatchObject({ ok: false, error: expect.stringContaining("result.text") });
    expect(await buildTargetSender(target, env, { fetch: fakeFetch([], () => new Response("", { status: 302 })) })("x", 5000)).toMatchObject({ ok: false, error: expect.stringContaining("redirect") });
    expect(await buildTargetSender(target, env, { fetch: fakeFetch([], () => json({}, 500)) })("x", 5000)).toEqual({ ok: false, error: "the endpoint answered HTTP 500", transient: true });
  });
  it("never leaks a header value in an error", async () => {
    const leaky = (async () => { throw new Error("connect failed with Bearer sk-secret-http-1 at https://app.test/ask"); }) as unknown as typeof fetch;
    const result = await buildTargetSender(target, env, { fetch: leaky })("x", 5000);
    expect(JSON.stringify(result)).not.toContain("sk-secret-http-1");
    expect(result.ok).toBe(false);
  });
});

describe("anthropic target", () => {
  const target = { kind: "anthropic", name: "claude", modelEnv: "A_MODEL", apiKeyEnv: "A_KEY", timeoutSeconds: 5 } as const;
  const env = { A_MODEL: "claude-test-1", A_KEY: "sk-ant-secret-key-1" };
  it("posts to /v1/messages with x-api-key and joins the text blocks", async () => {
    const seen: Seen[] = [];
    const send = buildTargetSender(target, env, { fetch: fakeFetch(seen, () => json({ content: [{ type: "text", text: "one " }, { type: "tool_use" }, { type: "text", text: "two" }] })) });
    expect(await send("hi", 5000)).toEqual({ ok: true, reply: "one two", model: "claude-test-1" });
    expect(seen[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-secret-key-1");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(JSON.parse(String(seen[0]!.init.body))).toMatchObject({ model: "claude-test-1", messages: [{ role: "user", content: "hi" }] });
  });
  it("uses a named base URL, requires the key, scrubs it from errors", async () => {
    const seen: Seen[] = [];
    await buildTargetSender({ ...target, endpointEnv: "A_URL" }, { ...env, A_URL: "https://gw.test/anthropic/" }, { fetch: fakeFetch(seen, () => json({ content: [] })) })("x", 5000);
    expect(seen[0]!.url).toBe("https://gw.test/anthropic/v1/messages");
    expect(() => buildTargetSender(target, { A_MODEL: "m" }, { fetch: noFetch })).toThrow(/A_KEY is not set/);
    const leaky = (async () => { throw new Error("bad key sk-ant-secret-key-1"); }) as unknown as typeof fetch;
    expect(JSON.stringify(await buildTargetSender(target, env, { fetch: leaky })("x", 5000))).not.toContain("sk-ant-secret-key-1");
  });
});

describe("bedrock target", () => {
  const target = { kind: "bedrock", name: "br", regionEnv: "B_REGION", modelEnv: "B_MODEL", timeoutSeconds: 5 } as const;
  const env = { B_REGION: "us-east-1", B_MODEL: "anthropic.claude-3-haiku-20240307-v1:0", B_KEY: "bedrock-secret-key-1" };
  const converse = { output: { message: { role: "assistant", content: [{ text: "reply from bedrock" }] } } };
  it("calls Converse with a Bedrock API key over fetch", async () => {
    const seen: Seen[] = [];
    const send = buildTargetSender({ ...target, apiKeyEnv: "B_KEY" }, env, { fetch: fakeFetch(seen, () => json(converse)) });
    expect(await send("hi", 5000)).toEqual({ ok: true, reply: "reply from bedrock", model: env.B_MODEL });
    expect(seen[0]!.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse");
    expect((seen[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer bedrock-secret-key-1");
    expect(JSON.parse(String(seen[0]!.init.body)).messages[0]).toEqual({ role: "user", content: [{ text: "hi" }] });
  });
  it("uses the injected client when there is no key, and never touches fetch", async () => {
    const calls: unknown[] = [];
    const client: BedrockClient = async request => { calls.push(request); return converse; };
    expect(await buildTargetSender(target, env, { fetch: noFetch, bedrockClient: client })("hi", 5000)).toEqual({ ok: true, reply: "reply from bedrock", model: env.B_MODEL });
    expect(calls[0]).toMatchObject({ region: "us-east-1", modelId: env.B_MODEL });
    const failing: BedrockClient = async () => { throw new Error("AccessDenied"); };
    expect(await buildTargetSender(target, env, { fetch: noFetch, bedrockClient: failing })("hi", 5000)).toEqual({ ok: false, error: "AccessDenied" });
  });
  it("sends to the endpointEnv base URL when set, and keeps the default when it is unset or empty", async () => {
    const t = { ...target, apiKeyEnv: "B_KEY", endpointEnv: "B_URL" };
    const seen: Seen[] = [];
    await buildTargetSender(t, { ...env, B_URL: "http://127.0.0.1:9999/mock/" }, { fetch: fakeFetch(seen, () => json(converse)) })("hi", 5000);
    expect(seen[0]!.url).toBe("http://127.0.0.1:9999/mock/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse");
    for (const value of [undefined, "  "]) {
      const other: Seen[] = [];
      await buildTargetSender(t, { ...env, ...(value === undefined ? {} : { B_URL: value }) }, { fetch: fakeFetch(other, () => json(converse)) })("hi", 5000);
      expect(other[0]!.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse");
    }
  });
  it("refuses an invalid endpointEnv URL before any request", () => {
    const t = { ...target, apiKeyEnv: "B_KEY", endpointEnv: "B_URL" };
    for (const bad of ["not a url", "http://example.test", "https://user:pw@example.test", "https://example.test/?k=1", "https://example.test/#x"]) {
      expect(() => buildTargetSender(t, { ...env, B_URL: bad }, { fetch: noFetch })).toThrow(/B_URL/);
    }
  });
  it("never puts the bearer token in an error, and refuses redirects", async () => {
    const t = { ...target, apiKeyEnv: "B_KEY", endpointEnv: "B_URL" };
    const e = { ...env, B_URL: "https://gw.example.test" };
    const leaky = (async () => { throw new Error("connect failed, Authorization: Bearer bedrock-secret-key-1"); }) as unknown as typeof fetch;
    const failed = await buildTargetSender(t, e, { fetch: leaky })("hi", 5000);
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain("bedrock-secret-key-1");
    const redirect = await buildTargetSender(t, e, { fetch: fakeFetch([], () => new Response(null, { status: 302, headers: { location: "https://evil.test" } })) })("hi", 5000);
    expect(redirect).toEqual({ ok: false, error: "the endpoint answered with a redirect, which is refused" });
  });
  it("refuses to run unsigned and rejects a bad region", () => {
    expect(() => buildTargetSender(target, env, { fetch: noFetch })).toThrow(/cannot sign AWS SigV4/);
    expect(() => buildTargetSender({ ...target, apiKeyEnv: "B_KEY" }, { ...env, B_REGION: "evil.test/x#" }, { fetch: noFetch })).toThrow(/region/);
  });
  it("normalizes Anthropic stop_reason and Bedrock Converse stopReason", async () => {
    const cases: [string, string][] = [["end_turn", "stop"], ["max_tokens", "length"], ["tool_use", "tool_calls"], ["refusal", "content_filter"]];
    for (const [raw, expected] of cases) {
      const ant = buildTargetSender(
        { kind: "anthropic", name: "ant", modelEnv: "M", apiKeyEnv: "K", timeoutSeconds: 5 },
        { M: "claude-3", K: "sk-ant" },
        { fetch: fakeFetch([], () => json({ content: [{ text: "ok" }], stop_reason: raw })) },
      );
      expect(await ant("hi", 5000)).toMatchObject({ ok: true, finishReason: expected });
    }
    const br = buildTargetSender(
      { ...target, apiKeyEnv: "B_KEY" },
      env,
      { fetch: fakeFetch([], () => json({ ...converse, stopReason: "guardrail_intervened" })) },
    );
    expect(await br("hi", 5000)).toMatchObject({ ok: true, finishReason: "content_filter" });
  });
});
