/**
 * Add import evidence to the Maven and npm advisories of `0 sbom check --usage <folder>`. Reads source files as text with
 * the `java-usage` and `npm-usage` scanners (bounded walk, no symbolic links, size caps); nothing runs and nothing goes
 * over the network.
 *
 * The result is evidence and never a verdict. Nothing here lowers a severity, and no status says "not reachable":
 * a dependency can be used through a transitive library, reflection or a service loader without any import.
 */
import { scanJavaUsage, type JavaSymbolHit, type JavaUsageOptions } from "./java-usage.js";
import { scanNpmUsage, type NpmImport, type NpmUsageOptions } from "./npm-usage.js";
import { pypiImportRoots, scanPypiUsage, type PypiImport, type PypiUsageOptions } from "./pypi-usage.js";
import type { Advisory } from "./osv.js";

export type AdvisoryUsageStatus = "imported" | "symbol-imported" | "test-only" | "not-imported" | "unknown";
export interface UsageLocation { path: string; line: number; /** The import, or the vulnerable symbol that was found. */ name: string; test: boolean }
export interface AdvisoryUsage {
  status: AdvisoryUsageStatus;
  /** `group` when only the Maven group id matched a package, so the artifact is a guess. Absent for symbol matches. */
  match?: "package" | "group";
  locations: UsageLocation[];
  /** The vulnerable symbols the advisory lists, when it lists any. */
  symbols?: string[];
  note: string;
}
/** How much one scan read. */
export interface ScanSize { filesScanned: number; truncated: boolean; skipped: number; unresolvedFiles?: number }
export interface UsageScan extends ScanSize { mavenAdvisories: number; /** The scan of JavaScript and TypeScript source. Absent when no advisory is for an npm package. */ npm?: ScanSize & { advisories: number }; /** The scan of Python source. Absent when no advisory is for a PyPI package. */ pypi?: ScanSize & { advisories: number } }

const MAX_LOCATIONS = 10;
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]", "g");
const shownPath = (path: string): string => path.replace(CONTROL, "?").slice(0, 300);

/** A scan that stopped at a limit or could not read some source cannot show that an import is absent. */
/** The sentence that says how much was not read. */
export function scanLimitText(scan: ScanSize): string {
  const skipped = scan.skipped ? `${scan.skipped} files not scanned` : scan.truncated ? "the scan stopped early" : undefined;
  const unresolved = scan.unresolvedFiles ? `unresolved npm imports in ${scan.unresolvedFiles} source files` : undefined;
  const what = [skipped, unresolved].filter(Boolean).join(", ") || "the scan stopped early";
  return `${scan.truncated ? "Scan limit reached" : "Scan incomplete"}: ${what}.`;
}
export const scanIsComplete = (scan: ScanSize): boolean => !scan.truncated && scan.skipped === 0 && !scan.unresolvedFiles;

export const USAGE_NOTES: Record<AdvisoryUsageStatus, string> = {
  imported: "Source code imports a package of this component. This does not show that the vulnerable code runs.",
  "symbol-imported": "Source code names a class or symbol that this advisory lists as vulnerable. This does not show that the vulnerable code runs.",
  "test-only": "Only test source imports this component. This does not show that the vulnerable code is unused.",
  unknown: "The scan did not cover all source, so no statement is made.",
  "not-imported": "No import found in the scanned source: a transitive or reflection use is not ruled out.",
};

/** `group/artifact` and version of a Maven package URL, or undefined for any other ecosystem. */
function mavenName(purl: string): { name: string; version: string } | undefined {
  const match = /^pkg:maven\/([^/@?#]+)\/([^/@?#]+)(?:@([^?#]*))?/.exec(purl);
  if (!match) return undefined;
  try { return { name: `${decodeURIComponent(match[1]!)}/${decodeURIComponent(match[2]!)}`, version: decodeURIComponent(match[3] ?? "") }; } catch { return undefined; }
}

export function attachJavaUsage(advisories: Advisory[], folder: string, limits?: JavaUsageOptions["limits"]): { advisories: Advisory[]; scan: UsageScan } {
  const components = new Map<string, { name: string; version: string; purl: string }>();
  const symbols = new Set<string>();
  for (const advisory of advisories) {
    const parsed = mavenName(advisory.purl);
    if (!parsed || advisory.malicious) continue;
    components.set(advisory.purl, { ...parsed, purl: advisory.purl });
    for (const symbol of advisory.vulnerableSymbols ?? []) symbols.add(symbol);
  }
  if (!components.size) return { advisories, scan: { filesScanned: 0, truncated: false, skipped: 0, mavenAdvisories: 0 } };
  const report = scanJavaUsage(folder, [...components.values()], { symbols: [...symbols], ...(limits ? { limits } : {}) });
  const byPurl = new Map(report.usage.map(item => [item.purl, item]));
  const hitsOf = (symbol: string): JavaSymbolHit[] => (report.symbolHits ?? []).filter(hit => hit.symbol === symbol);
  const scan: UsageScan = { filesScanned: report.filesScanned, truncated: report.truncated, skipped: report.skipped, mavenAdvisories: advisories.filter(advisory => byPurl.has(advisory.purl) && !advisory.malicious).length };
  const unknownNote = (advisory: Advisory): string => `${advisory.vulnerableSymbolsTruncated ? "This advisory lists more vulnerable symbols than were searched. " : ""}${scanIsComplete(scan) ? "" : `${scanLimitText(scan)} `}No import was found in the part that was scanned, so a missing import proves nothing.`;
  const enriched = advisories.map((advisory): Advisory => {
    const item = byPurl.get(advisory.purl);
    if (!item || advisory.malicious) return advisory;
    const wanted = advisory.vulnerableSymbols ?? [];
    const symbolHits = wanted.flatMap(hitsOf).filter(hit => !hit.test);
    const testSymbolHits = wanted.flatMap(hitsOf).filter(hit => hit.test);
    const nonTest = item.imports.filter(entry => !entry.test);
    const incomplete = !scanIsComplete(scan) || advisory.vulnerableSymbolsTruncated === true;
    const base = (status: AdvisoryUsageStatus, locations: UsageLocation[], match?: "package" | "group"): AdvisoryUsage => ({
      status, ...(match ? { match } : {}), locations: locations.slice(0, MAX_LOCATIONS), ...(wanted.length ? { symbols: wanted } : {}), note: status === "unknown" ? unknownNote(advisory) : status === "test-only" && incomplete ? `${USAGE_NOTES[status]} ${scanLimitText(scan)}` : USAGE_NOTES[status],
    });
    const place = (entry: { path: string; line: number; test: boolean }, name: string): UsageLocation => ({ path: shownPath(entry.path), line: entry.line, name, test: entry.test });
    let usage: AdvisoryUsage;
    if (symbolHits.length) usage = base("symbol-imported", symbolHits.map(hit => place(hit, hit.symbol)));
    else if (nonTest.length) usage = base("imported", nonTest.map(entry => place(entry, entry.import)), item.verdict === "imported-by-group" ? "group" : "package");
    else if (item.imports.length || testSymbolHits.length) usage = base("test-only", [...item.imports.map(entry => place(entry, entry.import)), ...testSymbolHits.map(hit => place(hit, hit.symbol))], item.imports.length ? (item.verdict === "imported-by-group" ? "group" : "package") : undefined);
    else usage = base(incomplete ? "unknown" : "not-imported", []);
    return { ...advisory, usage };
  });
  return { advisories: enriched, scan };
}

const NPM_NOT_IMPORTED = "No import found in the scanned source: a use through another package, a computed import or a config file is not ruled out.";

/** The name in an npm package URL (`pkg:npm/%40scope/name@1.0.0` is `@scope/name`), or undefined for any other ecosystem. */
function npmName(purl: string): string | undefined {
  const match = /^pkg:npm\/((?:(?:@|%40)[^/@?#]+\/)?[^/@?#]+)(?:[@?#]|$)/i.exec(purl);
  if (!match) return undefined;
  try { return decodeURIComponent(match[1]!); } catch { return undefined; }
}

export function attachNpmUsage(advisories: Advisory[], folder: string, limits?: NpmUsageOptions["limits"]): { advisories: Advisory[]; scan: ScanSize & { advisories: number } } {
  const names = new Map<string, string>();
  for (const advisory of advisories) { const name = advisory.malicious ? undefined : npmName(advisory.purl); if (name) names.set(advisory.purl, name); }
  if (!names.size) return { advisories, scan: { filesScanned: 0, truncated: false, skipped: 0, advisories: 0 } };
  const report = scanNpmUsage(folder, names.values(), limits ? { limits } : {});
  const scan = { filesScanned: report.filesScanned, truncated: report.truncated, skipped: report.skipped, ...(report.unresolvedFiles ? { unresolvedFiles: report.unresolvedFiles } : {}), advisories: advisories.filter(advisory => names.has(advisory.purl) && !advisory.malicious).length };
  const complete = scanIsComplete(scan);
  const place = (entry: NpmImport): UsageLocation => ({ path: shownPath(entry.path), line: entry.line, name: entry.import.replace(CONTROL, "?"), test: entry.test });
  const usageOf = (name: string): AdvisoryUsage => {
    const imports = report.imports.get(name) ?? [];
    const app = imports.filter(entry => !entry.test);
    if (app.length) return { status: "imported", match: "package", locations: app.slice(0, MAX_LOCATIONS).map(place), note: USAGE_NOTES.imported };
    if (imports.length) return { status: "test-only", match: "package", locations: imports.slice(0, MAX_LOCATIONS).map(place), note: complete ? USAGE_NOTES["test-only"] : `${USAGE_NOTES["test-only"]} ${scanLimitText(scan)}` };
    if (complete) return { status: "not-imported", locations: [], note: NPM_NOT_IMPORTED };
    return { status: "unknown", locations: [], note: `${scanLimitText(scan)} No import was found in the part that was scanned, so a missing import proves nothing.` };
  };
  return { advisories: advisories.map((advisory): Advisory => names.has(advisory.purl) && !advisory.malicious ? { ...advisory, usage: usageOf(names.get(advisory.purl)!) } : advisory), scan };
}

const PYPI_NOT_IMPORTED = "No import found in the scanned source: a use through another package, a computed import or a config file is not ruled out.";
const PYPI_UNKNOWN_NAME = "The import name for this package is not known to the scan, so no statement is made.";

/** The name in a PyPI package URL (`pkg:pypi/Pillow@10.0.0` is `Pillow`), or undefined for any other ecosystem. */
function pypiName(purl: string): string | undefined {
  const match = /^pkg:pypi\/([^/@?#]+)(?:@[^?#]*)?(?:[?#]|$)/i.exec(purl);
  if (!match) return undefined;
  try { return decodeURIComponent(match[1]!); } catch { return undefined; }
}

export function attachPypiUsage(advisories: Advisory[], folder: string, limits?: PypiUsageOptions["limits"]): { advisories: Advisory[]; scan: ScanSize & { advisories: number } } {
  const names = new Map<string, string>();
  for (const advisory of advisories) { const name = advisory.malicious ? undefined : pypiName(advisory.purl); if (name) names.set(advisory.purl, name); }
  if (!names.size) return { advisories, scan: { filesScanned: 0, truncated: false, skipped: 0, advisories: 0 } };
  const report = scanPypiUsage(folder, names.values(), limits ? { limits } : {});
  const scan = { filesScanned: report.filesScanned, truncated: report.truncated, skipped: report.skipped, advisories: advisories.filter(advisory => names.has(advisory.purl) && !advisory.malicious).length };
  const complete = scanIsComplete(scan);
  const place = (entry: PypiImport): UsageLocation => ({ path: shownPath(entry.path), line: entry.line, name: entry.import.replace(CONTROL, "?"), test: entry.test });
  const usageOf = (name: string): AdvisoryUsage => {
    const imports = report.imports.get(name) ?? [];
    const app = imports.filter(entry => !entry.test);
    if (app.length) return { status: "imported", match: "package", locations: app.slice(0, MAX_LOCATIONS).map(place), note: USAGE_NOTES.imported };
    if (imports.length) return { status: "test-only", match: "package", locations: imports.slice(0, MAX_LOCATIONS).map(place), note: complete ? USAGE_NOTES["test-only"] : `${USAGE_NOTES["test-only"]} ${scanLimitText(scan)}` };
    if (!complete) return { status: "unknown", locations: [], note: `${scanLimitText(scan)} No import was found in the part that was scanned, so a missing import proves nothing.` };
    return pypiImportRoots(name).known
      ? { status: "not-imported", locations: [], note: PYPI_NOT_IMPORTED }
      : { status: "unknown", locations: [], note: PYPI_UNKNOWN_NAME };
  };
  return { advisories: advisories.map((advisory): Advisory => names.has(advisory.purl) && !advisory.malicious ? { ...advisory, usage: usageOf(names.get(advisory.purl)!) } : advisory), scan };
}

/** Import evidence for every ecosystem that has a scanner. Each scan stands alone: a limit hit in one leaves the labels of the other as they are. */
export function attachUsage(advisories: Advisory[], folder: string): { advisories: Advisory[]; scan: UsageScan } {
  const java = attachJavaUsage(advisories, folder);
  const npm = attachNpmUsage(java.advisories, folder);
  const pypi = attachPypiUsage(npm.advisories, folder);
  return { advisories: pypi.advisories, scan: { ...java.scan, ...(npm.scan.advisories ? { npm: npm.scan } : {}), ...(pypi.scan.advisories ? { pypi: pypi.scan } : {}) } };
}

/** `--ignore-not-imported` is for Maven advisories only: it can turn a failing build green, and most npm packages in a lockfile are used through another package. */
export const canIgnoreNotImported = (advisory: Advisory): boolean => !advisory.malicious && advisory.usage?.status === "not-imported" && advisory.purl.startsWith("pkg:maven/");
