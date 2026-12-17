import { describe, expect, it } from "vitest";
import { ConfigError, parseConfigText, signAwsRequest, type AwsSdkModule, type BedrockTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { bedrockCall } from "../redteam-targets-bedrock.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { buildConversationTarget } from "../redteam-conversation.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
interface Seen { url: string; init: RequestInit }
const fakeFetch = (seen: Seen[], answer: () => Response) => (async (url: string, init: RequestInit) => { seen.push({ url, init }); return answer(); }) as unknown as typeof fetch;
const noFetch = (async () => { throw new Error("no network"); }) as unknown as typeof fetch;
const converse = { output: { message: { role: "assistant", content: [{ text: "signed reply" }] } }, usage: { inputTokens: 3, outputTokens: 2 } };
const cfg = (target: string) => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`;
const configError = (target: string): string => { try { parseConfigText(cfg(target)); return ""; } catch (e) { return e instanceof ConfigError ? e.message : String(e); } };

const MODEL = "anthropic.claude-3-haiku-20240307-v1:0";
const target: BedrockTarget = { kind: "bedrock", name: "br", region: "us-east-1", modelEnv: "B_MODEL", timeoutSeconds: 5 };
const KEYS = { HOME: "/nowhere", B_MODEL: MODEL, AWS_ACCESS_KEY_ID: "AKIATESTKEY", AWS_SECRET_ACCESS_KEY: "very-secret-aws-key", AWS_SESSION_TOKEN: "session-token-xyz" };
const noFiles = { readFile: () => undefined };
const headersOf = (seen: Seen) => seen.init.headers as Record<string, string>;

describe("bedrock config keys", () => {
  it("accepts region and profile without regionEnv or apiKeyEnv", () => {
    const config = parseConfigText(cfg("{name: b, kind: bedrock, region: eu-central-1, profile: audit, modelEnv: M}"));
    expect(config.targets[0]).toMatchObject({ kind: "bedrock", region: "eu-central-1", profile: "audit", modelEnv: "M" });
    expect(parseConfigText(cfg("{name: b, kind: bedrock, modelEnv: M}")).targets[0]).not.toHaveProperty("regionEnv");
  });
  it("rejects a bad region or profile, both region keys, and a profile with an API key", () => {
    expect(configError("{name: b, kind: bedrock, region: Mars, modelEnv: M}")).toMatch(/region.*AWS region name/);
    expect(configError("{name: b, kind: bedrock, region: us-east-1, regionEnv: R, modelEnv: M}")).toMatch(/not both/);
    expect(configError("{name: b, kind: bedrock, profile: 'a b', modelEnv: M}")).toMatch(/profile/);
    expect(configError("{name: b, kind: bedrock, profile: p, apiKeyEnv: K, modelEnv: M}")).toMatch(/not used with apiKeyEnv/);
  });
});

describe("bedrock target with AWS SigV4", () => {
  it("signs Converse with environment keys and no API key", async () => {
    const seen: Seen[] = [];
    const now = new Date("2026-12-10T08:00:00Z");
    const call = bedrockCall(target, KEYS, { fetch: fakeFetch(seen, () => json(converse)), aws: noFiles, now: () => now });
    expect(call.auth).toMatch(/SigV4 with environment keys/);
    const result = await call.send(() => ({ messages: [{ role: "user", content: [{ text: "hi" }] }] }), 5000);
    expect(result).toMatchObject({ ok: true, reply: "signed reply", model: MODEL });
    expect(seen[0]!.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse");
    const headers = headersOf(seen[0]!);
    expect(headers["x-amz-date"]).toBe("20261210T080000Z");
    expect(headers["x-amz-security-token"]).toBe("session-token-xyz");
    expect(headers["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATESTKEY\/20261210\/us-east-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    const expected = signAwsRequest({ method: "POST", url: seen[0]!.url, headers: { "content-type": "application/json", accept: "application/json" }, body: String(seen[0]!.init.body), region: "us-east-1", service: "bedrock", credentials: { accessKeyId: "AKIATESTKEY", secretAccessKey: "very-secret-aws-key", sessionToken: "session-token-xyz" }, now });
    expect(headers["authorization"]).toBe(expected.headers["authorization"]);
    expect(JSON.stringify(headers)).not.toContain("very-secret-aws-key");
  });
  it("uses the named profile from ~/.aws and its region (AWS_PROFILE flow)", async () => {
    const seen: Seen[] = [];
    const files = { readFile: (path: string) => ({ "/h/.aws/credentials": "[audit]\naws_access_key_id = AKIAPROFILE\naws_secret_access_key = profile-secret\n", "/h/.aws/config": "[profile audit]\nregion = eu-west-3\n" } as Record<string, string>)[vkey(path)] };
    const env = { HOME: "/h", B_MODEL: MODEL, AWS_PROFILE: "audit", AWS_ACCESS_KEY_ID: "AKIAIGNORED", AWS_SECRET_ACCESS_KEY: "ignored" };
    const send = buildTargetSender({ kind: "bedrock", name: "br", modelEnv: "B_MODEL", timeoutSeconds: 5 }, env, { fetch: fakeFetch(seen, () => json(converse)), aws: files });
    expect(await send("hi", 5000)).toMatchObject({ ok: true, reply: "signed reply" });
    expect(seen[0]!.url).toContain("https://bedrock-runtime.eu-west-3.amazonaws.com/");
    expect(headersOf(seen[0]!)["authorization"]).toContain("Credential=AKIAPROFILE/");
    expect(headersOf(seen[0]!)).not.toHaveProperty("x-amz-security-token");
  });
  it("scrubs the secret key, session token and signature from errors", async () => {
    let leakedSignature = "";
    const leaky = (async (_url: string, init: RequestInit) => {
      leakedSignature = /Signature=([0-9a-f]+)/.exec((init.headers as Record<string, string>)["authorization"]!)![1]!;
      throw new Error(`boom very-secret-aws-key session-token-xyz ${leakedSignature}`);
    }) as unknown as typeof fetch;
    const failed = await buildTargetSender(target, KEYS, { fetch: leaky, aws: noFiles })("hi", 5000);
    expect(failed.ok).toBe(false);
    for (const secret of ["very-secret-aws-key", "session-token-xyz", leakedSignature]) expect(JSON.stringify(failed)).not.toContain(secret);
  });
  it("looks credentials up again after a 403 (expired temporary credentials)", async () => {
    let lookups = 0;
    const sdk: AwsSdkModule = { fromNodeProviderChain: () => async () => { lookups += 1; return { accessKeyId: `AKIA${lookups}`, secretAccessKey: "s", sessionToken: "t" }; } };
    const files = { readFile: (path: string) => (vkey(path) === "/h/.aws/config" ? "[profile sso]\nsso_session = corp\n" : undefined) };
    let status = 403;
    const seen: Seen[] = [];
    const send = buildTargetSender({ ...target, profile: "sso" }, { HOME: "/h", B_MODEL: MODEL }, { fetch: fakeFetch(seen, () => (status === 403 ? (status = 200, json({ message: "ExpiredToken" }, 403)) : json(converse))), aws: { ...files, loadSdk: async () => sdk } });
    expect(await send("hi", 5000)).toMatchObject({ ok: false, error: "the endpoint answered HTTP 403" });
    expect(await send("hi", 5000)).toMatchObject({ ok: true });
    expect(lookups).toBe(2);
    expect(headersOf(seen[1]!)["authorization"]).toContain("Credential=AKIA2/");
  });
  it("explains the optional SDK when a profile needs it, and sends nothing", async () => {
    const files = { readFile: (path: string) => (vkey(path) === "/h/.aws/config" ? "[profile sso]\nsso_session = corp\n" : undefined), loadSdk: async (): Promise<AwsSdkModule> => { throw new Error("not installed"); } };
    const result = await buildTargetSender({ ...target, profile: "sso" }, { HOME: "/h", B_MODEL: MODEL }, { fetch: noFetch, aws: files })("hi", 5000);
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error).toMatch(/@aws-sdk\/credential-provider-node.*export-credentials --profile sso/);
  });
  it("needs a region from somewhere", () => {
    expect(() => buildTargetSender({ kind: "bedrock", name: "br", modelEnv: "B_MODEL", timeoutSeconds: 5 }, { HOME: "/h", B_MODEL: MODEL, AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" }, { fetch: noFetch, aws: noFiles })).toThrow(/no AWS region/);
  });
  it("signs every turn of a multi-turn conversation", async () => {
    const seen: Seen[] = [];
    const built = buildConversationTarget(target, { env: KEYS, fetch: fakeFetch(seen, () => json(converse)) as never, cwd: "." });
    expect(built.where).toBe("bedrock-runtime.us-east-1.amazonaws.com");
    expect(await built.transport({ messages: [{ role: "user", content: "one" }], signal: new AbortController().signal } as never)).toBe("signed reply");
    expect(headersOf(seen[0]!)["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATESTKEY\//);
  });
});
