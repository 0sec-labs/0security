/**
 * The central fix policy and the operator's own fix policy, combined. A fix policy steers the model, so the central one wins:
 * rules and forbidden patterns from both apply (central first), and approved libraries are the central list when it has one:
 * a local library the central list does not name is refused.
 */
import type { FixPolicy } from "@0/engine/shared";
import type { Decision } from "./precedence.js";
import type { PolicyRules } from "./schema.js";

const libraryName = (entry: unknown): string => (typeof entry === "string" ? entry : (entry as { name?: string }).name ?? "").toLowerCase();

export function mergeFixPolicy(local: FixPolicy | undefined, central: NonNullable<PolicyRules["fixPolicy"]>): { policy: FixPolicy; decisions: Decision[] } {
  const decisions: Decision[] = [];
  const policy: FixPolicy = { ...(local?.version !== undefined ? { version: local.version } : {}) };
  if (central.approvedLibraries) {
    policy.approvedLibraries = central.approvedLibraries;
    const allowed = new Set(central.approvedLibraries.map(libraryName));
    const extra = (local?.approvedLibraries ?? []).map(libraryName).filter(name => name && !allowed.has(name));
    decisions.push(extra.length
      ? { key: "fixPolicy.approvedLibraries", outcome: "refused", central: `${central.approvedLibraries.length} libraries`, local: extra.join(", "), detail: `Local approved libraries the central list does not name were dropped: ${extra.join(", ")}.` }
      : { key: "fixPolicy.approvedLibraries", outcome: "applied", central: `${central.approvedLibraries.length} libraries`, detail: "The central approved libraries are used." });
  } else if (local?.approvedLibraries) policy.approvedLibraries = local.approvedLibraries;
  const union = <T>(a: T[] | undefined, b: T[] | undefined, same: (x: T) => string): T[] | undefined => {
    if (!a && !b) return undefined;
    const seen = new Set<string>();
    return [...(a ?? []), ...(b ?? [])].filter(item => { const k = same(item); if (seen.has(k)) return false; seen.add(k); return true; });
  };
  const forbidden = union<NonNullable<FixPolicy["forbiddenPatterns"]>[number]>(central.forbiddenPatterns, local?.forbiddenPatterns, p => (typeof p === "string" ? p : p.pattern));
  if (forbidden) policy.forbiddenPatterns = forbidden;
  const rules = union<string>(central.rules, local?.rules, r => r);
  if (rules) policy.rules = rules;
  const notes = [central.notes, local?.notes].filter(Boolean).join("\n");
  if (notes) policy.notes = notes.slice(0, 1000);
  if (central.forbiddenPatterns || central.rules || central.notes) decisions.push({ key: "fixPolicy.rules", outcome: "applied", central: `${central.rules?.length ?? 0} rules, ${central.forbiddenPatterns?.length ?? 0} forbidden patterns`, detail: "The central rules and forbidden patterns apply in addition to any local ones." });
  return { policy, decisions };
}
