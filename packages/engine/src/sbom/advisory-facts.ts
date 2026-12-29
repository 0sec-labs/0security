/**
 * Facts read from an OSV record for one package: the severity, the version that fixes it and whether the package is
 * malicious. Records are untrusted text; nothing here is executed and every string is bounded by the caller.
 */
export type AdvisorySeverity = "critical" | "high" | "medium" | "low" | "unknown";

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** CVSS 3.x base score from a vector string such as `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H`. Undefined for anything else. */
export function cvss3BaseScore(vector: string): number | undefined {
  if (!/^CVSS:3\.[01]\//.test(vector) || vector.length > 200) return undefined;
  const metrics = new Map(vector.split("/").slice(1).map(part => part.split(":") as [string, string]));
  const pick = (key: string, table: Record<string, number>): number | undefined => table[metrics.get(key) ?? ""];
  const scopeChanged = metrics.get("S") === "C";
  if (metrics.get("S") !== "C" && metrics.get("S") !== "U") return undefined;
  const av = pick("AV", { N: 0.85, A: 0.62, L: 0.55, P: 0.2 });
  const ac = pick("AC", { L: 0.77, H: 0.44 });
  const pr = pick("PR", scopeChanged ? { N: 0.85, L: 0.68, H: 0.5 } : { N: 0.85, L: 0.62, H: 0.27 });
  const ui = pick("UI", { N: 0.85, R: 0.62 });
  const c = pick("C", { H: 0.56, L: 0.22, N: 0 });
  const i = pick("I", { H: 0.56, L: 0.22, N: 0 });
  const a = pick("A", { H: 0.56, L: 0.22, N: 0 });
  if ([av, ac, pr, ui, c, i, a].some(value => value === undefined)) return undefined;
  const iss = 1 - (1 - c!) * (1 - i!) * (1 - a!);
  const impact = scopeChanged ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  const exploitability = 8.22 * av! * ac! * pr! * ui!;
  if (impact <= 0) return 0;
  const raw = scopeChanged ? Math.min(1.08 * (impact + exploitability), 10) : Math.min(impact + exploitability, 10);
  return Math.ceil(Math.round(raw * 100000) / 10000) / 10;
}

export function bandOfScore(score: number): AdvisorySeverity {
  return score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "medium" : score > 0 ? "low" : "unknown";
}

/**
 * The severity of an OSV record. The database's own label (GitHub writes LOW, MODERATE, HIGH or CRITICAL) wins; otherwise
 * a CVSS 3 vector is scored. A CVSS 4 vector, an unknown label or no data stays unknown.
 */
export function severityOf(record: Record<string, unknown>): { severity: AdvisorySeverity; cvss?: number } {
  const database = isObject(record.database_specific) ? record.database_specific : {};
  let cvss: number | undefined;
  for (const entry of Array.isArray(record.severity) ? record.severity : []) {
    if (isObject(entry) && typeof entry.score === "string") { cvss = cvss3BaseScore(entry.score) ?? cvss; if (cvss !== undefined) break; }
  }
  const label = typeof database.severity === "string" ? database.severity.trim().toLowerCase() : "";
  const named: AdvisorySeverity | undefined = label === "critical" ? "critical" : label === "high" ? "high" : label === "moderate" || label === "medium" ? "medium" : label === "low" ? "low" : undefined;
  if (named) return { severity: named, ...(cvss !== undefined ? { cvss } : {}) };
  if (cvss !== undefined) return { severity: bandOfScore(cvss), cvss };
  return { severity: "unknown" };
}

const textOrder = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
/** Two digit strings by value, without converting them, so a long run is not rounded. */
const digitOrder = (a: string, b: string): number => {
  const left = a.replace(/^0+/, ""); const right = b.replace(/^0+/, "");
  return Math.sign(left.length - right.length) || textOrder(left, right);
};

/** Text order, except that a run of digits is compared as one number: rc2 sorts before rc10. */
function numberOrder(a: string, b: string): number {
  const left: string[] = a.match(/\d+|\D/g) ?? []; const right: string[] = b.match(/\d+|\D/g) ?? [];
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const x = left[index]!; const y = right[index]!;
    const diff = /^\d/.test(x) && /^\d/.test(y) ? digitOrder(x, y) : textOrder(x, y);
    if (diff) return diff;
  }
  return Math.sign(left.length - right.length) || textOrder(a, b);
}

/** Package URL types that use SemVer's dot-separated prerelease identifiers. */
const SEMVER_TYPES = new Set(["npm", "cargo", "golang", "nuget", "hex", "pub"]);

/** SemVer identifier order: all-digit parts compare by value and sort below other parts. */
function semverOrder(a: string, b: string): number {
  const left = a ? a.split(".") : [];
  const right = b ? b.split(".") : [];
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const x = left[index]!; const y = right[index]!;
    const xNumber = /^\d+$/.test(x); const yNumber = /^\d+$/.test(y);
    const diff = xNumber && yNumber ? digitOrder(x, y) : xNumber !== yNumber ? (xNumber ? -1 : 1) : textOrder(x, y);
    if (diff) return diff;
  }
  return Math.sign(left.length - right.length);
}

/** The type in a package URL (`npm`, `pypi`, ...), or undefined. */
export function purlType(purl: string): string | undefined {
  return /^pkg:([^/]+)\//.exec(purl)?.[1];
}

function versionParts(value: string, type?: string) {
  const semver = type !== undefined && SEMVER_TYPES.has(type);
  // `s`: without it a newline stops `(.*)$`, and the digits before it are retried in quadratic time.
  const trimmed = value.trim();
  const match = /^v?(?:\d+:)?(\d+(?:[._]\d+)*)(.*)$/is.exec(trimmed);
  if (!match) return { nums: [], rest: trimmed.toLowerCase(), build: "", pre: false, semver };
  const nums = match[1]!.split(/[._]/);
  if (semver) {
    const suffix = type === "nuget" ? match[2]!.toLowerCase() : match[2]!;
    const [rest = "", build = ""] = suffix.split("+", 2);
    return { nums, rest, build, pre: rest.startsWith("-"), semver };
  }
  const rest = match[2]!.replace(/^\+.*$/, "").toLowerCase();
  return { nums, rest, build: "", pre: /^[-._]?(a|b|c|rc|alpha|beta|pre|preview|dev|snapshot|m\d)/.test(rest), semver };
}

export function isPrerelease(version: string, type?: string): boolean {
  return versionParts(version, type).pre;
}

/**
 * A tolerant version order for npm, Cargo, PyPI, Go, Ruby, NuGet, Composer and Maven versions. Pre-release suffixes sort
 * before the release. `type` is the package URL type. SemVer-based types compare dot-separated identifiers, with NuGet's
 * case-insensitive labels and Dart Pub's build suffix ordering. Other types compare digit runs as numbers.
 */
export function compareVersions(a: string, b: string, type?: string): number {
  const left = versionParts(a, type); const right = versionParts(b, type);
  for (let index = 0; index < Math.max(left.nums.length, right.nums.length); index += 1) {
    const diff = digitOrder(left.nums[index] ?? "0", right.nums[index] ?? "0");
    if (diff) return diff;
  }
  if (left.pre !== right.pre) return left.pre ? -1 : 1;
  if (!left.semver) return numberOrder(left.rest, right.rest);
  const order = left.pre ? semverOrder(left.rest.slice(1), right.rest.slice(1)) : textOrder(left.rest, right.rest);
  return order || (type === "pub" ? semverOrder(left.build, right.build) : 0);
}

const norm = (value: string): string => { try { return decodeURIComponent(value).toLowerCase().replace(/[._]+/g, "-"); } catch { return value.toLowerCase(); } };
const baseOf = (purl: string): string => norm(purl.replace(/[?#].*$/s, "").replace(/@[^@/]*$/, ""));

/** The installed version in a package URL, or undefined. */
export function purlVersion(purl: string): string | undefined {
  const match = /@([^@/?#]+)(?:[?#].*)?$/.exec(purl);
  if (!match) return undefined;
  try { return decodeURIComponent(match[1]!); } catch { return match[1]; }
}

/** The `affected` entries of a record that are about this package. An entry with no package field applies to every package. */
function matching(affected: unknown[], purl: string): Record<string, unknown>[] {
  const wanted = baseOf(purl);
  return affected.filter(isObject).filter(entry => {
    const pkg = isObject(entry.package) ? entry.package : undefined;
    if (!pkg) return true;
    return typeof pkg.purl === "string" && baseOf(pkg.purl) === wanted;
  });
}

/**
 * Versions that fix the advisory for this package, and the lowest of them above the installed version. Only the
 * `fixed` events of SEMVER and ECOSYSTEM ranges count (a GIT range names commits). No guess when the record gives none.
 */
export function fixesFor(affected: unknown[], purl: string): { fixed: string[]; fixedVersion?: string } {
  const fixed = new Set<string>();
  for (const entry of matching(affected, purl)) {
    for (const range of Array.isArray(entry.ranges) ? entry.ranges : []) {
      if (!isObject(range) || (range.type !== "SEMVER" && range.type !== "ECOSYSTEM")) continue;
      for (const event of Array.isArray(range.events) ? range.events : []) {
        if (isObject(event) && typeof event.fixed === "string" && event.fixed.trim() && event.fixed.length <= 60) fixed.add(event.fixed.trim());
      }
    }
  }
  const installed = purlVersion(purl);
  const type = purlType(purl);
  const sorted = [...fixed].sort((a, b) => compareVersions(a, b, type));
  const above = installed ? sorted.find(version => compareVersions(version, installed, type) > 0) : sorted[0];
  return { fixed: sorted.slice(0, 5), ...(above ? { fixedVersion: above } : {}) };
}

const SYMBOL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;

/**
 * The classes or symbols a Maven advisory names as vulnerable, as fully qualified names. OSV puts them in
 * `ecosystem_specific.imports` or `database_specific.imports` as `{ path, symbols }` (the shape the Go ecosystem uses).
 * A symbol that starts with a capital letter is qualified with the entry's `path`; a name that cannot be qualified is dropped, never guessed.
 */
export function vulnerableSymbolsFor(affected: unknown[], purl: string): string[] {
  return vulnerableSymbolsWithLimit(affected, purl).symbols;
}

/** The same names, and whether the record had more than were read (a cap was hit), so the caller cannot treat the list as complete. */
export function vulnerableSymbolsWithLimit(affected: unknown[], purl: string): { symbols: string[]; more: boolean } {
  const found = new Set<string>();
  // Stops at 100 names and 10000 looks: the caller keeps 20 and reports that there were more.
  let looks = 0;
  let more = false;
  for (const entry of matching(affected, purl)) {
    for (const holder of [entry.ecosystem_specific, entry.database_specific]) {
      if (!isObject(holder) || !Array.isArray(holder.imports)) continue;
      if (holder.imports.length > 200) more = true;
      for (const item of holder.imports.slice(0, 200)) {
        if (!isObject(item)) continue;
        const path = typeof item.path === "string" && item.path.length <= 200 ? item.path.trim() : "";
        const listed = Array.isArray(item.symbols) ? item.symbols : [];
        if (listed.length > 200) more = true;
        for (const symbol of listed.slice(0, 200)) {
          looks += 1;
          if (looks > 10_000 || found.size >= 100) return { symbols: [...found].sort(), more: true };
          if (typeof symbol !== "string" || symbol.length > 200) continue;
          const bare = symbol.trim();
          // `Server.Serve` is a class and method under the path; `a.b.C` is already qualified.
          const name = !path || /^[a-z]/.test(bare) ? bare : `${path}.${bare}`;
          if (SYMBOL.test(name)) found.add(name);
        }
      }
    }
  }
  return { symbols: [...found].sort(), more };
}
