/** Which part of a policy document covers this run: its `defaults`, then every scope whose repository and business unit match. */
import { globToRegExp } from "../scan-tiers.js";
import type { PolicyDocument, PolicyRules } from "./schema.js";

export interface RunTarget {
  /** `owner/name`, lower case. Unknown when the folder has no recognisable git remote and none was configured. */
  repo?: string | undefined;
  businessUnit?: string | undefined;
}

export interface ScopedRules { rules: PolicyRules; matched: string[]; target: RunTarget }

const matchesRepo = (patterns: readonly string[], repo: string | undefined): boolean => repo !== undefined && patterns.some(p => globToRegExp(p.toLowerCase(), true).test(repo));
const matchesUnit = (units: readonly string[], unit: string | undefined): boolean => unit !== undefined && units.some(u => u.toLowerCase() === unit.toLowerCase());

/** Same-key values from a later layer replace earlier ones inside each section; sections are never merged across a key the later layer leaves out. */
export function mergeRules(base: PolicyRules, over: PolicyRules): PolicyRules {
  const out: Record<string, unknown> = { ...base };
  for (const [section, value] of Object.entries(over)) {
    const before = out[section];
    out[section] = before && typeof before === "object" && !Array.isArray(before) && value && typeof value === "object" ? { ...before, ...value } : value;
  }
  return out as PolicyRules;
}

/**
 * A scope that names a list the run cannot satisfy (a repository pattern when the repository is unknown) does not apply. A run whose
 * repository is unknown therefore gets `defaults` only, so keep the safe floor in `defaults`.
 */
export function scopeRules(document: PolicyDocument, target: RunTarget): ScopedRules {
  let rules: PolicyRules = document.defaults;
  const matched: string[] = [];
  for (const scope of document.scopes) {
    const { businessUnits, repos } = scope.match;
    if ((businessUnits && !matchesUnit(businessUnits, target.businessUnit)) || (repos && !matchesRepo(repos, target.repo))) continue;
    rules = mergeRules(rules, scope.rules);
    matched.push(scope.name);
  }
  return { rules, matched, target };
}
