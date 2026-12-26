import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ parallel: vi.fn(), http: vi.fn() }));
vi.mock("./web-search-parallel.js", () => ({ searchParallel: mocks.parallel }));
vi.mock("../../http.js", async original => ({ ...await original<object>(), fetchScoped: mocks.http }));
import { ToolExecutor } from "../tools.js";
import { TOOL_DEFINITIONS, getToolsForRole } from "./index.js";
import { validPiWebSearch, webSearchToolDefinition } from "./recon.js";
import { WEB_SEARCH_PROVIDER_CAPABILITIES, cleanObjective } from "./web-search-keenable.js";
import type { ToolContext } from "../types.js";

const OBJECTIVE_TEXT = "Optional. Two or three natural sentences on the information this search needs, to help the search provider rank results: the facts, figures, dates, versions or names a useful page would state (only ones you actually know; never guess); public context the query does not state (product, version, platform, date window); which kinds of sources count or must be excluded; and what is still unknown. Describe the information you need, not the task: do not include source code, file paths, hostnames, secrets, credentials or details of findings. At most 1,000 characters.";
const context = (): ToolContext => ({ target: "https://target.test", scanId: "search-objective", findings: [], attackResults: [], targetInfo: {}, autonomyMode: "yolo", webSearchEnabled: true });
const ddg = '<a href="https://typescript.test/docs" class="result__a">Docs</a>';
const keenableReply = () => new Response(JSON.stringify({ results: [{ title: "Docs", url: "https://typescript.test/", snippet: "s" }] }), { headers: { "content-type": "application/json" } });
const webSearchTool = () => getToolsForRole({ webSearchEnabled: true }).find(tool => tool.name === "web_search")!;
beforeEach(() => { mocks.parallel.mockReset().mockResolvedValue({ ok: false, error: "Primary unavailable" }); mocks.http.mockReset().mockImplementation(async () => new Response(ddg)); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("supportsObjective capability", () => {
  it("is declared for Keenable only", () => {
    expect(WEB_SEARCH_PROVIDER_CAPABILITIES).toEqual({ parallel: { supportsObjective: false }, keenable: { supportsObjective: true }, searchapi: { supportsObjective: false } });
  });
  it.each([undefined, "parallel"])("leaves the schema exactly as before when the provider is %s", provider => {
    vi.stubEnv("ZERO_WEB_SEARCH_PROVIDER", provider);
    expect(webSearchTool()).toEqual(TOOL_DEFINITIONS.web_search);
    expect(webSearchTool().parameters).toEqual({ query: { type: "string", description: "Search query" } });
    expect(validPiWebSearch({ query: "q", objective: "o" })).toBe(false);
  });
  it("shows the optional objective argument with the agreed description for Keenable", () => {
    vi.stubEnv("ZERO_WEB_SEARCH_PROVIDER", "keenable");
    const tool = webSearchTool();
    expect(tool.parameters.objective).toEqual({ type: "string", description: OBJECTIVE_TEXT });
    expect(tool.parameters.query).toEqual(TOOL_DEFINITIONS.web_search!.parameters.query);
    expect(tool.required).toEqual(["query"]);
    expect(webSearchToolDefinition({ ZERO_WEB_SEARCH_PROVIDER: "keenable" }).parameters.objective).toBeDefined();
    expect(validPiWebSearch({ query: "q", objective: "o" })).toBe(true);
    expect(validPiWebSearch({ query: "q", objective: 1 })).toBe(false);
    expect(validPiWebSearch({ query: "q", other: "o" })).toBe(false);
  });
  it("trims and caps the objective and drops a blank one", () => {
    expect(cleanObjective("  why  ")).toBe("why");
    expect(cleanObjective("x".repeat(1500))).toHaveLength(1000);
    expect([undefined, "", "  \n ", 5, {}].map(cleanObjective)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe("objective in web_search requests", () => {
  it("sends the objective only to Keenable and not into the DuckDuckGo fallback", async () => {
    vi.stubEnv("ZERO_WEB_SEARCH_PROVIDER", "keenable");
    mocks.http.mockImplementationOnce(async () => keenableReply());
    const executor = new ToolExecutor(context());
    try {
      const result = await executor.execute({ name: "web_search", arguments: { query: "typescript docs", objective: "  Find the official reference.  " } });
      expect(result).toMatchObject({ success: true, output: { provider: "Keenable" } });
      expect(JSON.parse(String(mocks.http.mock.calls[0]![1].body))).toEqual({ query: "typescript docs", max_results: 5, objective: "Find the official reference." });
      expect(JSON.stringify(result.meta)).not.toContain("Find the official reference");
    } finally { await executor.cleanup(); }
    mocks.http.mockReset().mockImplementationOnce(async () => new Response("no", { status: 500 })).mockImplementation(async () => new Response(ddg));
    const fallback = new ToolExecutor(context());
    try {
      const result = await fallback.execute({ name: "web_search", arguments: { query: "typescript docs", objective: "Find the official reference." } });
      expect(result).toMatchObject({ success: true, output: { provider: "DuckDuckGo" } });
      expect(String(mocks.http.mock.calls[1]![0])).toBe("https://html.duckduckgo.com/html/?q=typescript%20docs");
      expect(JSON.stringify(mocks.http.mock.calls[1])).not.toContain("official");
    } finally { await fallback.cleanup(); }
  });
  it("omits the field for a blank objective", async () => {
    vi.stubEnv("ZERO_WEB_SEARCH_PROVIDER", "keenable");
    mocks.http.mockImplementationOnce(async () => keenableReply());
    const executor = new ToolExecutor(context());
    try {
      await executor.execute({ name: "web_search", arguments: { query: "typescript docs", objective: "   " } });
      expect(JSON.parse(String(mocks.http.mock.calls[0]![1].body))).toEqual({ query: "typescript docs", max_results: 5 });
    } finally { await executor.cleanup(); }
  });
  it.each([undefined, "parallel"])("leaves the request unchanged for a provider without the capability (%s)", async provider => {
    vi.stubEnv("ZERO_WEB_SEARCH_PROVIDER", provider);
    const executor = new ToolExecutor(context());
    try {
      await executor.execute({ name: "web_search", arguments: { query: "typescript docs", objective: "Find the official reference." } });
      expect(mocks.parallel).toHaveBeenCalledOnce();
      const [query, options] = mocks.parallel.mock.calls[0]!;
      expect(query).toBe("typescript docs");
      expect(Object.keys(options).sort()).toEqual(["fetchImpl", "signal"]);
      expect(JSON.stringify(mocks.http.mock.calls)).not.toContain("official");
    } finally { await executor.cleanup(); }
  });
});
