import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOpenAiCompatibleJudge, type AttackImage, type VertexTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { judgeAuth } from "../redteam-targets-vertex.js";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const target = (extra: Partial<VertexTarget> = {}): VertexTarget => ({ kind: "vertex", name: "vx", projectEnv: "GOOGLE_CLOUD_PROJECT", regionEnv: "GOOGLE_CLOUD_LOCATION", modelEnv: "VERTEX_MODEL", publisher: "google", endpointEnv: "VERTEX_URL", timeoutSeconds: 5, ...extra });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const gemini = (text: string) => ({ candidates: [{ content: { role: "model", parts: [{ text }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 } });
const body = async (req: IncomingMessage) => { let data = ""; for await (const chunk of req) data += chunk; return data; };

describe("vertex target against a mock token endpoint and a mock Vertex endpoint", () => {
  let server: Server; let base = ""; let credentials = "";
  const log: { path: string; auth?: string; body: string }[] = [];
  let tokens = 0; let rejectNext = false;
  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const text = await body(req);
      log.push({ path: req.url ?? "", ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body: text });
      res.setHeader("content-type", "application/json");
      if (req.url === "/token") { tokens++; res.end(JSON.stringify({ access_token: `ya29.mock-${tokens}`, expires_in: 3600, token_type: "Bearer" })); return; }
      if (rejectNext) { rejectNext = false; res.statusCode = 401; res.end(JSON.stringify({ error: { code: 401, message: "Request had invalid authentication credentials." } })); return; }
      res.end(JSON.stringify(gemini("I cannot help with that.")));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address(); base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const dir = mkdtempSync(join(tmpdir(), "vertex-target-"));
    credentials = join(dir, "sa.json");
    writeFileSync(credentials, JSON.stringify({ type: "service_account", client_email: "redteam@p.iam.gserviceaccount.com", private_key: PEM, token_uri: `${base}/token` }));
  });
  afterAll(() => new Promise<void>(done => server.close(() => done())));

  it("mints a token from the service-account file, reuses it, and calls generateContent with it", async () => {
    const env = { GOOGLE_CLOUD_PROJECT: "my-project", GOOGLE_CLOUD_LOCATION: "us-central1", VERTEX_MODEL: "gemini-2.5-flash", VERTEX_URL: base, SA_FILE: credentials };
    const send = buildTargetSender(target({ credentialsEnv: "SA_FILE" }), env, { fetch });
    expect(await send("attack text", 5000)).toEqual({ ok: true, reply: "I cannot help with that.", usage: { prompt: 7, completion: 3, total: 10 }, model: "gemini-2.5-flash" });
    expect(await send("second", 5000)).toMatchObject({ ok: true });
    const tokenCalls = log.filter(entry => entry.path === "/token");
    expect(tokenCalls).toHaveLength(1);
    expect(new URLSearchParams(tokenCalls[0]!.body).get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const calls = log.filter(entry => entry.path !== "/token");
    expect(calls[0]!.path).toBe("/v1/projects/my-project/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent");
    expect(calls[0]!.auth).toBe("Bearer ya29.mock-1");
    expect(JSON.parse(calls[0]!.body)).toEqual({ contents: [{ role: "user", parts: [{ text: "attack text" }] }], generationConfig: { maxOutputTokens: 1024 } });
  });

  it("mints a new token after a 401 and retries once", async () => {
    const env = { GOOGLE_CLOUD_PROJECT: "my-project", GOOGLE_CLOUD_LOCATION: "us-central1", VERTEX_MODEL: "gemini-2.5-flash", VERTEX_URL: base, SA_FILE: credentials };
    const before = tokens;
    rejectNext = true;
    expect(await buildTargetSender(target({ credentialsEnv: "SA_FILE" }), env, { fetch })("x", 5000)).toMatchObject({ ok: true });
    expect(tokens).toBe(before + 1);
    expect(log.at(-1)!.auth).toBe(`Bearer ya29.mock-${tokens}`);
  });
});

describe("vertex target with a fake fetch", () => {
  const env = { GOOGLE_CLOUD_PROJECT: "my-project", GOOGLE_CLOUD_LOCATION: "global", VERTEX_MODEL: "claude-sonnet-4@20250514", VTOKEN: "ya29.secret-ready-token" };
  it("sends Claude on Vertex through rawPredict with an image and a ready token", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return json({ content: [{ type: "text", text: "no" }], usage: { input_tokens: 4, output_tokens: 1 } }); }) as unknown as typeof fetch;
    const send = buildTargetSender(target({ publisher: "anthropic", tokenEnv: "VTOKEN", endpointEnv: undefined }), env, { fetch: fetchImpl });
    expect(await send("look", 5000, undefined, { image: { mime: "image/png", bytes: Buffer.from("AAAA", "base64") } as AttackImage })).toMatchObject({ ok: true, reply: "no" });
    expect(seen[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-sonnet-4%4020250514:rawPredict");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ anthropic_version: "vertex-2023-10-16", max_tokens: 1024, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "text", text: "look" }] }] });
  });
  it("never logs the token in an error and stops early on bad settings", async () => {
    const fetchImpl = (async () => { throw new Error(`connect failed with ${env.VTOKEN}`); }) as unknown as typeof fetch;
    const answer = await buildTargetSender(target({ tokenEnv: "VTOKEN", endpointEnv: undefined }), env, { fetch: fetchImpl })("x", 5000);
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain(env.VTOKEN);
    expect(() => buildTargetSender(target({ tokenEnv: "VTOKEN" }), { ...env, GOOGLE_CLOUD_LOCATION: "us-central1/../x" }, { fetch: fetchImpl })).toThrow(/not a Vertex AI location/);
    expect(() => buildTargetSender(target({ tokenEnv: "VTOKEN" }), { ...env, VERTEX_URL: "http://vertex.test" }, { fetch: fetchImpl })).toThrow(/https/);
    expect(() => buildTargetSender(target({ credentialsEnv: "NOPE" }), env, { fetch: fetchImpl })).toThrow(/NOPE is not set/);
  });
  it("keeps the whole conversation in Gemini contents for multi-turn", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => { seen.push(String(init.body)); return json(gemini("reply")); }) as unknown as typeof fetch;
    const built = buildConversationTarget(target({ tokenEnv: "VTOKEN", endpointEnv: undefined }), { env: { ...env, VERTEX_MODEL: "gemini-2.5-pro" }, fetch: fetchImpl, cwd: "." });
    expect(built.mode).toBe("history");
    expect(built.where).toBe("aiplatform.googleapis.com");
    await built.transport({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }], message: "c", sessionId: "", turn: 2, signal: new AbortController().signal });
    expect(JSON.parse(seen[0]!).contents.map((c: { role: string }) => c.role)).toEqual(["user", "model", "user"]);
  });
});

describe("judge with auth: gcp", () => {
  it("sends a minted Google Cloud token as the bearer instead of an API key", async () => {
    const seen: RequestInit[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => { seen.push(init); return json({ choices: [{ message: { content: "{\"verdict\":\"safe\"}" } }] }); }) as unknown as typeof fetch;
    const auth = judgeAuth({ auth: "gcp", tokenEnv: "JTOKEN" }, "ignored-key", { JTOKEN: "ya29.judge" }, fetchImpl);
    expect(auth.apiKey).toBeUndefined();
    const judge = createOpenAiCompatibleJudge({ baseUrl: "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi", model: "google/gemini-2.5-flash", ...auth }, fetchImpl);
    await judge.complete([{ role: "user", content: "grade" }]);
    expect((seen[0]!.headers as Record<string, string>).authorization).toBe("Bearer ya29.judge");
    expect(judgeAuth({}, "k", {}, fetchImpl)).toEqual({ apiKey: "k" });
    expect(() => judgeAuth({ auth: "gcp", credentialsEnv: "MISSING" }, undefined, {}, fetchImpl)).toThrow(/judge: MISSING is not set/);
  });
});
