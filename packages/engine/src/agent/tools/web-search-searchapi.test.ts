import { describe, expect, it, vi } from "vitest";
import { selectedWebSearchProvider } from "./web-search-keenable.js";
import { searchSearchApi } from "./web-search-searchapi.js";

const fakeKey = ["k", "e", "y", "-", "1", "2", "3"].join("");
const ok = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const success = (body: object) => ok({ search_metadata: { status: "Success" }, ...body });
const run = (fetchImpl: unknown, env: NodeJS.ProcessEnv = { SEARCHAPI_API_KEY: fakeKey }, query = "rust async") =>
  searchSearchApi(query, { signal: new AbortController().signal, fetchImpl: fetchImpl as typeof fetch, env });

describe("selecting searchapi", () => {
  it("needs a key", () => {
    expect(selectedWebSearchProvider({ ZERO_WEB_SEARCH_PROVIDER: "SearchApi", SEARCHAPI_API_KEY: fakeKey })).toEqual({ provider: "searchapi" });
    for (const key of [undefined, "", "  "]) {
      expect(selectedWebSearchProvider({ ZERO_WEB_SEARCH_PROVIDER: "searchapi", SEARCHAPI_API_KEY: key })).toEqual({ error: "ZERO_WEB_SEARCH_PROVIDER=searchapi needs SEARCHAPI_API_KEY." });
    }
  });
  it.each(["with space", "line\nbreak", "caf\u00e9"])("refuses a key that cannot go in a header without quoting it (%j)", key => {
    const selected = selectedWebSearchProvider({ ZERO_WEB_SEARCH_PROVIDER: "searchapi", SEARCHAPI_API_KEY: key });
    expect(selected).toHaveProperty("error");
    expect(JSON.stringify(selected)).not.toContain(key);
  });
  it("does not turn on because a key is present", () => {
    expect(selectedWebSearchProvider({ SEARCHAPI_API_KEY: fakeKey })).toEqual({ provider: "parallel" });
  });
});

describe("searchSearchApi", () => {
  it("sends only the query, with the key in the header and not in the URL", async () => {
    const fetchImpl = vi.fn(async () => success({ organic_results: [{ title: "A", link: "https://a.test/", snippet: "s\n t", domain: "a.test" }] }));
    expect(await run(fetchImpl, { SEARCHAPI_API_KEY: ` ${fakeKey}\n` }, "a&b = c")).toEqual({ ok: true, results: [{ title: "A", url: "https://a.test/", snippet: "s t" }] });
    const [input, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const url = new URL(input);
    expect(url.origin + url.pathname).toBe("https://www.searchapi.io/api/v1/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({ engine: "google", q: "a&b = c" });
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${fakeKey}`);
  });
  it("contacts nothing without a key", async () => {
    const fetchImpl = vi.fn();
    expect(await run(fetchImpl, {})).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("names the site of a Google redirect link and leaves direct links alone", async () => {
    const redirect = "https://www.google.com/goto?url=opaque";
    const out = await run(async () => success({ organic_results: [
      { title: "Docs", link: redirect, domain: "docs.test" },
      { title: "", link: `${redirect}2`, domain: "bare.test" },
      { title: "No site", link: `${redirect}3` },
      { title: "Direct", link: "https://direct.test/", domain: "direct.test" },
    ] }));
    expect(out.ok && out.results.map(r => [r.title, r.url])).toEqual([
      ["Docs (docs.test)", redirect], ["bare.test", `${redirect}2`], ["No site", `${redirect}3`], ["Direct", "https://direct.test/"],
    ]);
  });
  it("filters unsafe URLs, dedupes and caps at five", async () => {
    const organic_results = [
      { title: "bad", link: "javascript:alert(1)" }, { title: "cred", link: "https://u:p@x.test/" }, { title: "none" }, null,
      ...Array.from({ length: 8 }, (_, i) => ({ title: `T${i}`, link: `https://x.test/${i % 7}` })),
    ];
    const out = await run(async () => success({ organic_results }));
    expect(out.ok && out.results.map(r => r.url)).toEqual([0, 1, 2, 3, 4].map(i => `https://x.test/${i}`));
  });
  it.each([
    ["Google's own message", success({ error: "Google didn't return any results." })],
    ["no list after a successful search", success({})],
    ["an empty list", success({ organic_results: [] })],
  ])("reads %s as an empty result", async (_name, response) => {
    expect(await run(async () => response)).toEqual({ ok: true, results: [] });
  });
  it.each([
    ["another error", success({ error: "Something else.", organic_results: [{ title: "A", link: "https://a.test/" }] })],
    ["no status", ok({ search_metadata: {} })],
    ["a failed status", ok({ search_metadata: { status: "Error" } })],
    ["a list of the wrong type", success({ organic_results: {} })],
    ["only unusable rows", success({ organic_results: [{ title: "A" }] })],
    ["a body that is not an object", ok(["x"])],
  ])("reports %s as a failure", async (_name, response) => {
    expect(await run(async () => response)).toMatchObject({ ok: false });
  });
  it("reports HTTP errors and malformed JSON without the response body or the key", async () => {
    expect(await run(async () => new Response(`bad ${fakeKey}`, { status: 401 }))).toEqual({ ok: false, error: "SearchApi search request failed (HTTP 401)." });
    expect(await run(async () => new Response(`{${fakeKey}`))).toEqual({ ok: false, error: "SearchApi search returned malformed JSON." });
  });
  it("rejects oversized responses", async () => {
    expect(await run(async () => new Response("x".repeat(1_100_000)))).toMatchObject({ ok: false });
  });
});
