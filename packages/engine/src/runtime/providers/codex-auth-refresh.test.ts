import { afterEach, describe, expect, it, vi } from "vitest";
import { redactedErrorSnippet, refreshChatGptCodexAccessToken } from "./codex-auth.js";

afterEach(() => vi.unstubAllGlobals());

describe("refreshChatGptCodexAccessToken", () => {
  it("refuses redirects so the refresh token is never replayed to another host", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: "a", expires_in: 1 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await refreshChatGptCodexAccessToken("rt-fixture");
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.redirect).toBe("error");
  });

  it("puts a short, token-free snippet of a failed response in the error", async () => {
    const jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
    const body = JSON.stringify({ error: "invalid_grant", refresh_token: "rt-secret-value", access_token: jwt, detail: "x".repeat(300) });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 400 })));
    const error = await refreshChatGptCodexAccessToken("rt-fixture").catch((e: Error) => e);
    const message = (error as Error).message;
    expect(message).toContain("400");
    expect(message).not.toContain("rt-secret-value");
    expect(message).not.toContain(jwt);
    expect(message).not.toContain("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
    expect(message.length).toBeLessThan(140);
  });

  it("redactedErrorSnippet masks tokens and caps the length", () => {
    expect(redactedErrorSnippet("refresh_token=abc123&x=1")).toBe("refresh_token=[redacted]&x=1");
    expect(redactedErrorSnippet("a".repeat(500))).toBe("[redacted]");
    expect(redactedErrorSnippet("word ".repeat(100)).length).toBe(80);
  });
});
