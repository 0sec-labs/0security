import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ parallel: vi.fn(), http: vi.fn() }));
vi.mock("./web-search-parallel.js", () => ({ searchParallel: mocks.parallel }));
vi.mock("../../http.js", async original => ({ ...await original<object>(), fetchScoped: mocks.http }));
import { ToolExecutor } from "../tools.js";
import type { ToolContext } from "../types.js";
const context = (): ToolContext => ({ target: "https://target.test", scanId: "search-failover", findings: [], attackResults: [], targetInfo: {}, autonomyMode: "yolo", webSearchEnabled: true, authConfig: { type: "bearer", token: "target-secret" } });
const query = { name: "web_search", arguments: { query: "TypeScript official documentation" } };
const html = '<a href="https://typescript.test/docs" class="result__a">Docs</a>';
beforeEach(() => { mocks.parallel.mockReset().mockResolvedValue({ ok: false, error: "Primary unavailable" }); mocks.http.mockReset().mockImplementation(async () => new Response(html)); });
afterEach(() => { vi.useRealTimers(); });
describe("one search tool with bounded provider failover", () => {
  it("uses anonymous primary results through the pinned transport without target credentials", async () => {
    const ctx = context();
    mocks.parallel.mockImplementation(async (_query, options) => {
      await options.fetchImpl("https://mcp.parallel.ai/mcp", { method: "POST", body: "{}" });
      return { ok: true, results: [{ title: "Docs", url: "https://typescript.test/", snippet: "Official reference" }] };
    });
    const executor = new ToolExecutor(ctx);
    try {
      const result = await executor.execute(query);
      expect(result).toMatchObject({ success: true, output: { provider: "Parallel" }, meta: { provider: "Parallel" } });
      expect(mocks.http).toHaveBeenCalledOnce();
      expect(new Headers(mocks.http.mock.calls[0]![1].headers).get("authorization")).toBeNull();
      expect(JSON.stringify(mocks.http.mock.calls)).not.toContain("target-secret");
      expect(ctx.target).toBe("https://target.test");
    } finally { await executor.cleanup(); }
  });
  it("falls back after the primary deadline but does not mask a DDG challenge as empty results", async () => {
    mocks.parallel.mockRejectedValue(new DOMException("Primary deadline", "TimeoutError"));
    mocks.http.mockResolvedValue(new Response('<form id="challenge-form">Challenge</form>', { status: 202 }));
    const executor = new ToolExecutor(context());
    try {
      const result = await executor.execute(query);
      expect(result.success).toBe(false); expect(result.error).toContain("verification challenge");
      expect(mocks.http).toHaveBeenCalledOnce();
      expect(String(mocks.http.mock.calls[0]![0])).toContain("html.duckduckgo.com");
    } finally { await executor.cleanup(); }
  });
  it("reports the real fallback provider when it succeeds", async () => {
    const executor = new ToolExecutor(context());
    try { expect(await executor.execute(query)).toMatchObject({ success: true, output: { provider: "DuckDuckGo", results: [{ title: "Docs" }] }, meta: { provider: "DuckDuckGo" } }); }
    finally { await executor.cleanup(); }
  });
  it("does not fall back after parent cancellation", async () => {
    const controller = new AbortController();
    mocks.parallel.mockImplementation(async () => { controller.abort(); throw new DOMException("Cancelled", "AbortError"); });
    const executor = new ToolExecutor(context());
    try { expect((await executor.execute(query, { signal: controller.signal })).success).toBe(false); expect(mocks.http).not.toHaveBeenCalled(); }
    finally { await executor.cleanup(); }
  });
  it("keeps the overall deadline through a stalled fallback response body", async () => {
    vi.useFakeTimers();
    mocks.http.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({})));
    const executor = new ToolExecutor(context());
    try {
      const pending = executor.execute(query);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await pending).success).toBe(false);
    } finally { await executor.cleanup(); }
  });
});
describe("optional Keenable backend", () => {
  const keenable = '{"results":[{"title":"K","url":"https://k.test/","snippet":"hit"}]}';
  afterEach(() => { delete process.env["ZERO_WEB_SEARCH_PROVIDER"]; });
  it("uses Keenable and never Parallel when selected", async () => {
    process.env["ZERO_WEB_SEARCH_PROVIDER"] = "keenable";
    mocks.http.mockImplementation(async () => new Response(keenable));
    const executor = new ToolExecutor(context());
    try {
      const result = await executor.execute(query);
      expect(result).toMatchObject({ success: true, output: { provider: "Keenable" } });
      expect(mocks.parallel).not.toHaveBeenCalled();
      expect(String(mocks.http.mock.calls[0]![0])).toBe("https://api.keenable.ai/v1/search/public");
    } finally { await executor.cleanup(); }
  });
  it("falls back to DuckDuckGo when Keenable fails", async () => {
    process.env["ZERO_WEB_SEARCH_PROVIDER"] = "keenable";
    mocks.http.mockImplementation(async (url: string) => url.includes("keenable") ? new Response("x", { status: 500 }) : new Response(html));
    const executor = new ToolExecutor(context());
    try {
      expect(await executor.execute(query)).toMatchObject({ success: true, output: { provider: "DuckDuckGo" } });
    } finally { await executor.cleanup(); }
  });
  it("refuses an unknown provider and contacts nothing", async () => {
    process.env["ZERO_WEB_SEARCH_PROVIDER"] = "bing";
    const executor = new ToolExecutor(context());
    try {
      expect((await executor.execute(query)).success).toBe(false);
      expect(mocks.http).not.toHaveBeenCalled();
      expect(mocks.parallel).not.toHaveBeenCalled();
    } finally { await executor.cleanup(); }
  });
});

describe("optional SearchApi backend", () => {
  const key = ["search", "key"].join("-");
  const found = { search_metadata: { status: "Success" }, organic_results: [{ title: "S", link: "https://s.test/", snippet: "hit" }] };
  beforeEach(() => { vi.stubEnv("ZERO_WEB_SEARCH_PROVIDER", "searchapi"); vi.stubEnv("SEARCHAPI_API_KEY", key); });
  afterEach(() => { vi.unstubAllEnvs(); });
  it("uses SearchApi and never Parallel when selected, without target credentials", async () => {
    mocks.http.mockImplementation(async () => Response.json(found));
    const executor = new ToolExecutor(context());
    try {
      expect(await executor.execute({ name: "web_search", arguments: { ...query.arguments, objective: "not supported" } })).toMatchObject({ success: true, output: { provider: "SearchApi" }, meta: { provider: "SearchApi" } });
      expect(mocks.parallel).not.toHaveBeenCalled();
      expect(mocks.http).toHaveBeenCalledOnce();
      const [url, init, scope] = mocks.http.mock.calls[0]!;
      expect(url).toBe("https://www.searchapi.io/api/v1/search?engine=google&q=TypeScript+official+documentation");
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${key}`);
      expect(scope).toMatchObject({ baseUrl: "https://www.searchapi.io" });
      expect(JSON.stringify(mocks.http.mock.calls)).not.toContain("target-secret");
    } finally { await executor.cleanup(); }
  });
  it.each([
    ["an HTTP error", () => new Response("x", { status: 500 })],
    ["only Google redirects", () => Response.json({
      ...found,
      organic_results: [{ title: "Docs", link: "https://www.google.com/goto?url=opaque", domain: "docs.test" }],
    })],
  ])("falls back to DuckDuckGo without the key when SearchApi returns %s", async (_name, primaryResponse) => {
    mocks.http.mockImplementation(async (url: string) => url.includes("searchapi") ? primaryResponse() : new Response(html));
    const executor = new ToolExecutor(context());
    try {
      expect(await executor.execute(query)).toMatchObject({
        success: true,
        output: { provider: "DuckDuckGo", results: [{ url: "https://typescript.test/docs" }] },
        meta: { provider: "DuckDuckGo", sources: [{ url: "https://typescript.test/docs" }] },
      });
      expect(mocks.http).toHaveBeenCalledTimes(2);
      const [url, init] = mocks.http.mock.calls[1]!;
      expect(new URL(url).hostname).toBe("html.duckduckgo.com");
      expect(new Headers(init.headers).get("authorization")).toBeNull();
    } finally { await executor.cleanup(); }
  });
  it.each(["", "two words"])("refuses the key %j and contacts nothing", async value => {
    vi.stubEnv("SEARCHAPI_API_KEY", value);
    const executor = new ToolExecutor(context());
    try {
      const result = await executor.execute(query);
      expect(result.success).toBe(false); expect(result.error).toContain("SEARCHAPI_API_KEY");
      expect(mocks.http).not.toHaveBeenCalled();
      expect(mocks.parallel).not.toHaveBeenCalled();
    } finally { await executor.cleanup(); }
  });
});
