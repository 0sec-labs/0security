import { describe, expect, it } from "vitest";
import { requestScenarios, type BrainResult } from "./client.js";
import { DEFAULT_CLOUD_URL, decideHosted, hostedDefaultNotice, hostedFailureHint, remoteDisabledByEnv } from "./hosted-default.js";
import { freeSignup, freeTierUrl, freeVerify, FreeTierError, parseUsageHeader } from "./free-tier.js";

describe("decideHosted: when the hosted brain generates", () => {
  const on = { use: true, url: DEFAULT_CLOUD_URL, byDefault: true };
  it.each([
    ["no model of your own: on by default", {}, on],
    ["a model of your own: off", { localModel: true }, { use: false, reason: "local-model" }],
    ["ZERO_OFFLINE: off", { env: { ZERO_OFFLINE: "1" } }, { use: false, reason: "offline" }],
    ["ZERO_OFFLINE=true: off", { env: { ZERO_OFFLINE: "true" } }, { use: false, reason: "offline" }],
    ["ZERO_DISABLE_REMOTE_GENERATION: off", { env: { ZERO_DISABLE_REMOTE_GENERATION: "yes" } }, { use: false, reason: "disabled" }],
    ["--offline: off", { offline: true }, { use: false, reason: "offline" }],
    ["remote: false: off", { setting: "off" as const }, { use: false, reason: "config-off" }],
    ["signed in: on, even with a model of your own", { signedIn: true, localModel: true }, on],
    ["remote: true: on, explicitly", { setting: "on" as const, localModel: true }, { use: true, url: DEFAULT_CLOUD_URL, byDefault: false }],
    ["--url: on, at that URL", { url: "https://b.example/v1/task" }, { use: true, url: "https://b.example/v1/task", byDefault: false }],
    ["ZERO_CLOUD_URL: on at that URL, without the notice", { env: { ZERO_CLOUD_URL: "https://b.example/v1/task" } }, { use: true, url: "https://b.example/v1/task", byDefault: false }],
    ["the old ZERO_BRAIN_URL still works", { env: { ZERO_BRAIN_URL: "https://old.example/v1/task" } }, { use: true, url: "https://old.example/v1/task", byDefault: false }],
    ["ZERO_CLOUD_URL wins over the old ZERO_BRAIN_URL", { env: { ZERO_CLOUD_URL: "https://b.example/v1/task", ZERO_BRAIN_URL: "https://old.example/v1/task" } }, { use: true, url: "https://b.example/v1/task", byDefault: false }],
    ["ZERO_CLOUD_URL does not override a model of your own", { env: { ZERO_CLOUD_URL: "https://b.example/v1/task" }, localModel: true }, { use: false, reason: "local-model" }],
    ["ZERO_OFFLINE wins over remote: true and signing in", { env: { ZERO_OFFLINE: "1" }, setting: "on" as const, signedIn: true }, { use: false, reason: "offline" }],
    ["remote: false wins over signing in", { setting: "off" as const, signedIn: true }, { use: false, reason: "config-off" }],
    ["DO_NOT_TRACK turns the default off", { env: { DO_NOT_TRACK: "1" }, signedIn: true }, { use: false, reason: "do-not-track" }],
    ["DO_NOT_TRACK leaves remote: true on", { env: { DO_NOT_TRACK: "1" }, setting: "on" as const }, { use: true, url: DEFAULT_CLOUD_URL, byDefault: false }],
    ["DO_NOT_TRACK=0 does not turn it off", { env: { DO_NOT_TRACK: "0" } }, on],
    ["ZERO_OFFLINE=0 does not turn it off", { env: { ZERO_OFFLINE: "0" } }, on],
  ])("%s", (_name, input, expected) => {
    expect(decideHosted({ env: {}, ...input })).toEqual(expected);
  });
  it("reads the env switches", () => {
    expect(remoteDisabledByEnv({})).toBeUndefined();
    expect(remoteDisabledByEnv({ ZERO_OFFLINE: "on" })).toBe("offline");
  });
  it("the notice names the host, what is sent and every way to turn it off", () => {
    const notice = hostedDefaultNotice(DEFAULT_CLOUD_URL);
    expect(notice).toContain(new URL(DEFAULT_CLOUD_URL).host);
    for (const text of ["ZERO_OFFLINE=1", "ZERO_DISABLE_REMOTE_GENERATION=1", "--offline", "remote: false", "remote.sendPurpose"]) expect(notice).toContain(text);
  });
});

describe("hosted failures become one sentence and the open catalog", () => {
  const manifest = { tools: [{ name: "send_email", privilege: "network-out" as const, gate: "none" as const }], sources: [{ kind: "email" as const }] };
  const run = (status: number, token = "free-token-0123456789abcdef"): Promise<BrainResult> => requestScenarios({ v: 1, task: "scenarios", manifest, count: 2 }, { url: DEFAULT_CLOUD_URL }, { env: { ZERO_CLOUD_TOKEN: token }, fetch: async () => new Response("{}", { status }) });
  it.each([[401, /free account/], [402, /free monthly limit/], [429, /free monthly limit/]])("HTTP %s", async (status, hint) => {
    const result = await run(status);
    expect(result.source).not.toBe("remote");
    expect(result.scenarios.length).toBeGreaterThan(0);
    expect(hostedFailureHint(result.fallbackReason, true)).toMatch(hint);
    expect(hostedFailureHint(result.fallbackReason, true)).toContain("open catalog ran instead");
  });
  it("says nothing extra for an explicitly configured brain on other errors, and something when it was the default", () => {
    expect(hostedFailureHint("http-500", false)).toBeUndefined();
    expect(hostedFailureHint("http-500", true)).toMatch(/could not be used \(http-500\).*ZERO_OFFLINE=1/);
    expect(hostedFailureHint(undefined, true)).toBeUndefined();
  });
  it("reads the usage header the brain sends", async () => {
    expect(parseUsageHeader("12/100")).toEqual({ used: 12, limit: 100 });
    expect(parseUsageHeader(" 3 / 50 ")).toEqual({ used: 3, limit: 50 });
    expect(parseUsageHeader("lots")).toBeUndefined();
    expect(parseUsageHeader(null)).toBeUndefined();
  });
});

describe("free-tier sign-up and verification", () => {
  const fake = (answer: (url: string, body: Record<string, unknown>) => Response) => {
    const calls: { url: string; body: Record<string, unknown>; init: RequestInit }[] = [];
    return { calls, fetch: async (url: string, init: RequestInit) => { const body = JSON.parse(String(init.body)) as Record<string, unknown>; calls.push({ url, body, init }); return answer(url, body); } };
  };
  it("posts the email to /v1/free/signup on the brain origin, and only the email", async () => {
    const f = fake(() => new Response(null, { status: 202 }));
    await freeSignup(DEFAULT_CLOUD_URL, "dev@example.com", f);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(`${new URL(DEFAULT_CLOUD_URL).origin}/v1/free/signup`);
    expect(f.calls[0]!.body).toEqual({ email: "dev@example.com" });
    expect(f.calls[0]!.init.redirect).toBe("manual");
  });
  it("trades the code for a token and the monthly limit", async () => {
    const f = fake(() => Response.json({ token: "free-token-0123456789abcdef", monthlyLimit: 100 }));
    expect(await freeVerify(DEFAULT_CLOUD_URL, "dev@example.com", " ab-123 ", f)).toEqual({ token: "free-token-0123456789abcdef", monthlyLimit: 100 });
    expect(f.calls[0]!.url).toBe(freeTierUrl(DEFAULT_CLOUD_URL, "verify"));
    expect(f.calls[0]!.body).toEqual({ email: "dev@example.com", code: "ab-123" });
  });
  it("refuses a bad email, a bad code, a refusal, a redirect and a missing token", async () => {
    const ok = fake(() => Response.json({ token: "free-token-0123456789abcdef" }));
    await expect(freeSignup(DEFAULT_CLOUD_URL, "nope", ok)).rejects.toThrow(/email/);
    await expect(freeVerify(DEFAULT_CLOUD_URL, "dev@example.com", "x", ok)).rejects.toThrow(/code/);
    expect(ok.calls).toHaveLength(0);
    await expect(freeVerify(DEFAULT_CLOUD_URL, "dev@example.com", "1234", fake(() => Response.json({ message: "wrong code" }, { status: 400 })))).rejects.toThrow(/HTTP 400.*wrong code/);
    await expect(freeSignup(DEFAULT_CLOUD_URL, "dev@example.com", fake(() => new Response(null, { status: 302, headers: { location: "https://evil.example" } })))).rejects.toBeInstanceOf(FreeTierError);
    await expect(freeVerify(DEFAULT_CLOUD_URL, "dev@example.com", "1234", fake(() => Response.json({ token: "short" })))).rejects.toThrow(/usable token/);
  });
});
