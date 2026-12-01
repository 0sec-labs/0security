/**
 * Broad matchers for the places untrusted input enters or dangerous work happens. They are patterns on lines and paths, chosen
 * to over-match: a unit that turns out harmless costs a model a short look, a missed one is code nobody reviewed.
 */
import { BUILTIN_MATCHERS_YAML } from "./matchers.generated.js";
import { parseMatcherConfig, type CompiledMatchers, type LineMatcher, type PathMatcher } from "./schema.js";

export { isEntryPointKind, UNIT_KINDS, type LineMatcher, type PathMatcher, type UnitKind } from "./schema.js";

export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte", "py", "go", "java", "kt", "kts", "scala", "rb", "php", "rs", "cs", "swift", "ex", "exs", "erb", "c", "cc", "cpp", "h", "hpp", "sh",
]);

let cachedBuiltin: CompiledMatchers | undefined;
export function loadBuiltinMatchers(): CompiledMatchers {
  if (!cachedBuiltin) {
    cachedBuiltin = parseMatcherConfig(BUILTIN_MATCHERS_YAML, "yaml", { trusted: true });
  }
  return cachedBuiltin;
}

export const LINE_MATCHERS: readonly LineMatcher[] = loadBuiltinMatchers().lineMatchers;
export const PATH_MATCHERS: readonly PathMatcher[] = loadBuiltinMatchers().pathMatchers;
export const WEBHOOK_NAME: RegExp = loadBuiltinMatchers().webhookNameRe ?? /webhook|\/hooks?(?:\/|$)|callback/i;
