/**
 * Web search tool definition (0#611 — split out of the monolithic
 * agent/tools.ts registry).
 *
 * Pure `ToolDefinition` metadata (name / description / parameter schema). The
 * ./tools/index.ts barrel merges every per-domain map into the canonical
 * `TOOL_DEFINITIONS` registry; the matching runtime handlers live on the
 * `ToolExecutor` class in agent/tools.ts.
 */
import type { ToolDefinition } from "../types.js";
import { activeProviderSupportsObjective } from "./web-search-keenable.js";

const OBJECTIVE_DESCRIPTION =
  "Strongly encouraged: always fill this in. Write 2-3 natural sentences, with no field labels and no line breaks, that cover: the facts, figures, dates or names a useful page would state (only ones you actually know; never guess); task context the query does not state (who, where, when, eligibility, date window); which kinds of sources count or must be excluded; what is already established from earlier steps; and what is still unknown. Do not paste the conversation. At most 1,000 characters.";

export const reconToolDefinitions: Record<string, ToolDefinition> = {
  web_search: {
    name: "web_search",
    description:
      "Search the web for CVE details, API documentation, or security technique references. Cannot be used to find writeups or solutions.",
    parameters: {
      query: { type: "string", description: "Search query" },
    },
    required: ["query"],
  },
};

/** The definition the model sees: `objective` is added only when the active search provider declares `supportsObjective`. */
export function webSearchToolDefinition(env: NodeJS.ProcessEnv = process.env): ToolDefinition {
  const base = reconToolDefinitions.web_search!;
  if (!activeProviderSupportsObjective(env)) return base;
  return { ...base, parameters: { ...base.parameters, objective: { type: "string", description: OBJECTIVE_DESCRIPTION } } };
}

// Tool-name → ToolExecutor handler-method name (0#614). Co-located with
// this domain's definitions so a new tool adds its route here, not in a
// shared dispatch switch. Assembled by ./dispatch.ts; resolved off the
// executor instance in agent/tools.ts (handler bodies stay private methods).
export const reconDispatch: Record<string, string> = {
  web_search: "webSearch",
};

/** Pi can coerce values; the host only accepts a literal query from the provider. */
export function validPiWebSearch(input: Record<string, unknown>): boolean {
  return !!input && typeof input === "object" && !Array.isArray(input)
    && Object.keys(input).every(key => key === "query" || (key === "objective" && activeProviderSupportsObjective()))
    && typeof input.query === "string" && input.query.trim().length > 0
    && (input.objective === undefined || typeof input.objective === "string");
}
