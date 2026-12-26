import type { ToolContext, ToolResult, ToolResultMeta } from "../types.js";
import { fetchScoped } from "../../http.js";
import { features as featureFlags } from "../../config/features.js";
import { searchParallel } from "./web-search-parallel.js";
import { activeProviderSupportsObjective, cleanObjective, KEENABLE_HOST, searchKeenable, selectedWebSearchProvider, type WebSearchProvider } from "./web-search-keenable.js";
import { SEARCHAPI_HOST, searchSearchApi } from "./web-search-searchapi.js";
import { parseDuckDuckGoResults, readWebSearchResponse } from "./web-search-response.js";

/** The per-call execution context `ToolExecutor` carries in its AsyncLocalStorage. */
type WebSearchExecution = { correlationId?: string; signal?: AbortSignal; assertAuthority?: () => void } | undefined;

type PrimarySearch = (query: string, options: { signal: AbortSignal; fetchImpl: typeof fetch; objective?: string }) => ReturnType<typeof searchParallel>;

/** The primary backends ZERO_WEB_SEARCH_PROVIDER chooses from. Requests are pinned to `host`. */
const PRIMARY_BACKENDS: Record<WebSearchProvider, { name: string; host: string; search: PrimarySearch }> = {
  parallel: { name: "Parallel", host: "mcp.parallel.ai", search: (q, options) => searchParallel(q, options) },
  keenable: { name: "Keenable", host: KEENABLE_HOST, search: (q, options) => searchKeenable(q, options) },
  searchapi: { name: "SearchApi", host: SEARCHAPI_HOST, search: (q, options) => searchSearchApi(q, options) },
};

// ── Web search (anti-cheat gated) ──

const WEB_SEARCH_BLOCKLIST = [
  "writeup",
  "walkthrough",
  "solution",
  "ctf write",
  "how to solve",
  "flag{",
  "exploit-db",
];

export async function webSearch(args: Record<string, unknown>, ctx: ToolContext, execution: WebSearchExecution): Promise<ToolResult> {
  if (!(ctx.webSearchEnabled ?? featureFlags.webSearch)) {
    return { success: false, output: null, error: "web_search is disabled. Set ZERO_FEATURE_WEB_SEARCH=1 to enable." };
  }

  const selection = selectedWebSearchProvider();
  if ("error" in selection) return { success: false, output: null, error: selection.error };
  const { name: primaryName, host: primaryHost, search } = PRIMARY_BACKENDS[selection.provider];

  const query = (args.query as string ?? "").trim();
  if (!query) {
    return { success: false, output: null, error: "query is required" };
  }

  // Anti-cheat: block queries that look for writeups/solutions
  const lowerQuery = query.toLowerCase();
  for (const blocked of WEB_SEARCH_BLOCKLIST) {
    if (lowerQuery.includes(blocked)) {
      return {
        success: false,
        output: null,
        error: `Blocked: search query contains disallowed term "${blocked}". Web search cannot be used to find writeups, solutions, or exploits.`,
      };
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  const signal = execution?.signal ? AbortSignal.any([controller.signal, execution.signal]) : controller.signal;

  try {
    let primary: Awaited<ReturnType<typeof searchParallel>>;
    // Only a provider that declares supportsObjective receives it; the argument is ignored otherwise.
    const objective = activeProviderSupportsObjective() ? cleanObjective(args.objective) : undefined;
    try {
      primary = await search(query, {
        ...(objective ? { objective } : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        fetchImpl: async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const endpoint = new URL(url);
          if (endpoint.protocol !== "https:" || endpoint.hostname !== primaryHost || endpoint.username || endpoint.password) throw new Error("Invalid search provider endpoint.");
          const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
          execution?.assertAuthority?.();
          const response = await fetchScoped(url, { ...init, signal: requestSignal, redirect: "error" }, {
            baseUrl: `https://${primaryHost}`, timeoutMs: 10_000,
            validateUrl: () => execution?.assertAuthority?.(),
          });
          return response;
        },
      });
    } catch {
      // A primary-provider deadline may leave time for the fallback, while
      // parent cancellation and the overall deadline must never retry.
      signal.throwIfAborted();
      primary = { ok: false, error: `${primaryName} search timed out or was unavailable.` };
    }
    signal.throwIfAborted();
    let provider = primaryName;
    let results: Array<{ title: string; url: string; snippet: string }>;
    if (primary.ok) {
      results = primary.results;
    } else {
      provider = "DuckDuckGo";
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      execution?.assertAuthority?.();
      const res = await fetchScoped(url, {
        headers: { "User-Agent": "0/1.0" }, signal, redirect: "follow",
      }, {
        baseUrl: "https://html.duckduckgo.com", timeoutMs: 15_000,
        validateUrl: () => execution?.assertAuthority?.(),
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return { success: false, output: null, error: `Web search unavailable. ${primaryName}: ${primary.error} DuckDuckGo: HTTP ${res.status}.` };
      }
      const parsed = parseDuckDuckGoResults(await readWebSearchResponse(res, signal));
      if (!parsed.ok) return { success: false, output: null, error: `Web search unavailable. ${primaryName}: ${primary.error} DuckDuckGo: ${parsed.error}` };
      results = parsed.results;
    }

    // Display-only sidecar (never reaches the model — the loop serializers
    // read only `output`/`error`) so the TUI can draw a rich web-search card.
    // Only verified result fields are exposed; no synthesized answer or age.
    const webMeta: ToolResultMeta = {
      kind: "web",
      provider,
      query,
      sources: results.map((r) => ({
        ...(r.title ? { title: r.title } : {}),
        url: r.url,
      })),
    };

    if (results.length === 0) {
      return { success: true, output: { provider, message: "No results found.", results: [] }, meta: webMeta };
    }

    const formatted = results
      .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
      .join("\n\n");

    return { success: true, output: { provider, message: `Top ${results.length} results:`, formatted, results }, meta: webMeta };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, output: null, error: `Web search failed: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}
