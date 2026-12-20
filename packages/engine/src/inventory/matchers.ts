/**
 * Broad matchers for the places untrusted input enters or dangerous work happens. They are patterns on lines and paths, chosen
 * to over-match: a unit that turns out harmless costs a model a short look, a missed one is code nobody reviewed.
 */
import { extname } from "node:path";
import { BUILTIN_MATCHERS_YAML } from "./matchers.generated.js";
import { parseMatcherConfig, type CompiledMatchers, type LineMatcher, type PathMatcher } from "./schema.js";

export { isEntryPointKind, UNIT_KINDS, type LineMatcher, type PathMatcher, type UnitKind } from "./schema.js";

export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte", "py", "go", "java", "kt", "kts", "scala", "rb", "php", "rs", "cs", "swift", "ex", "exs", "erb", "c", "cc", "cpp", "h", "hpp", "sh",
  // The Groovy spellings Foxguard scans (src/engine/scanner.rs in 0sec-labs/foxguard), so a Gradle or Jenkins repository is not counted as empty.
  "groovy", "gradle", "gvy", "gy", "gsh",
  "hh", "tf", "sql", "bash", "ps1", "psm1",
]);

export function isJavaBuildFileName(name: string): boolean {
  return /^(?:pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml)$/.test(name);
}

export function isDeploymentConfigFileName(name: string): boolean {
  return /^(?:(?:Dockerfile|Containerfile)(?:\.[A-Za-z0-9_-]+)?|(?:nginx|httpd|apache2)\.conf|Caddyfile)$/.test(name)
    || /^[A-Za-z0-9_@.-]+\.(?:service|socket|device|mount|automount|swap|target|path|timer|slice|scope)$/.test(name);
}

/** Jenkins pipelines are conventionally extensionless (`Jenkinsfile`, `Jenkinsfile.release`) but are Groovy. */
export function isSourceFileName(name: string): boolean {
  return SOURCE_EXTENSIONS.has(extname(name).slice(1).toLowerCase()) || name === "Jenkinsfile" || name.startsWith("Jenkinsfile.") || isDeploymentConfigFileName(name) || isJavaBuildFileName(name);
}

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
