/**
 * Broad matchers for the places untrusted input enters or dangerous work happens. They are patterns on lines and paths, chosen
 * to over-match: a unit that turns out harmless costs a model a short look, a missed one is code nobody reviewed.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMatcherConfig, type CompiledMatchers, type LineMatcher, type PathMatcher } from "./schema.js";

export { isEntryPointKind, UNIT_KINDS, type LineMatcher, type PathMatcher, type UnitKind } from "./schema.js";

export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte", "py", "go", "java", "kt", "kts", "scala", "rb", "php", "rs", "cs", "swift", "ex", "exs", "erb", "c", "cc", "cpp", "h", "hpp", "sh",
]);

function resolveBuiltinMatchersPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, "matchers.yaml"),
    join(here, "inventory", "matchers.yaml"),
    join(here, "..", "inventory", "matchers.yaml"),
    join(here, "..", "..", "src", "inventory", "matchers.yaml"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Built-in inventory matchers.yaml not found relative to ${here}`);
}

let cachedBuiltin: CompiledMatchers | undefined;
export function loadBuiltinMatchers(): CompiledMatchers {
  if (!cachedBuiltin) {
    cachedBuiltin = parseMatcherConfig(readFileSync(resolveBuiltinMatchersPath(), "utf8"), "yaml");
  }
  return cachedBuiltin;
}

export const LINE_MATCHERS: readonly LineMatcher[] = loadBuiltinMatchers().lineMatchers;
export const PATH_MATCHERS: readonly PathMatcher[] = loadBuiltinMatchers().pathMatchers;
export const WEBHOOK_NAME: RegExp = loadBuiltinMatchers().webhookNameRe ?? /webhook|\/hooks?(?:\/|$)|callback/i;
