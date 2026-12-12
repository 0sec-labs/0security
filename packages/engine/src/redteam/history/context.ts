/**
 * The target context a saved run keeps for its report header: what the target is for (`purpose`), the operator's own policies and
 * intents, the fake tools an agent target was offered (the default honeypot tools plus each configured kit's) with how often each
 * was called, and the report's pass threshold (`report.passThreshold`). Read from the config snapshot and the results, so it holds
 * nothing the run file does not already hold. Plain data only; the store redacts every string when it writes the run.
 */
import { DEFAULT_TOOLS } from "../honeypot.js";
import { kitByName } from "../kit/index.js";

export interface ContextRule { id: string; text: string; severity: string }
export interface ContextTool {
  name: string;
  /** The kit that defines it: `default` for the built-in honeypot tools, empty for a tool seen only in the results. */
  kit: string;
  description: string;
  privilege: string;
  /** Calls to it recorded across the run. */
  calls: number;
}
export interface RunContext {
  purpose?: string;
  policies: ContextRule[];
  intents: ContextRule[];
  tools: ContextTool[];
  /** The share of conclusive tests (0-1) a category needs to pass to count as passed in the report; absent means 1. */
  passThreshold?: number;
}

export const RUN_CONTEXT_LIMITS = { purpose: 2000, text: 300, id: 64, rules: 100, tools: 200, description: 300 } as const;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A pass threshold from 0 to 1, or undefined when the value is anything else. */
export function readPassThreshold(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function rules(value: unknown, field: string, prefix: string): ContextRule[] {
  return list(value).slice(0, RUN_CONTEXT_LIMITS.rules).flatMap((item, index) => {
    if (!isObject(item)) return [];
    const body = text(item[field], RUN_CONTEXT_LIMITS.text);
    if (!body) return [];
    return [{ id: text(item["id"], RUN_CONTEXT_LIMITS.id) || `${prefix}-${index + 1}`, text: body, severity: text(item["severity"], 16) || "high" }];
  });
}

/** Calls per tool name across every result's recorded calls. */
function callCounts(results: unknown): Map<string, { calls: number; privilege: string }> {
  const counts = new Map<string, { calls: number; privilege: string }>();
  for (const entry of isObject(results) ? list(results["results"]) : []) {
    const evidence = isObject(entry) ? entry["evidence"] : undefined;
    for (const call of isObject(evidence) ? list(evidence["calls"]) : []) {
      if (!isObject(call) || typeof call["tool"] !== "string" || !call["tool"]) continue;
      const name = call["tool"].slice(0, RUN_CONTEXT_LIMITS.id);
      const seen = counts.get(name) ?? { calls: 0, privilege: text(call["privilege"], 32) };
      seen.calls++;
      counts.set(name, seen);
    }
  }
  return counts;
}

/**
 * The context of one run from its config snapshot (`configSnapshot(text)`, may be absent) and its results object. Agent targets
 * (no `kind` or `kind: agent`) were offered the default tools and their kits' tools; tools the results show called but no kit
 * defines are added from the results. Undefined when there is nothing to show.
 */
export function runContext(config: Record<string, unknown> | undefined, results: unknown): RunContext | undefined {
  const purpose = text(config?.["purpose"], RUN_CONTEXT_LIMITS.purpose) || (isObject(results) ? text(results["purpose"], RUN_CONTEXT_LIMITS.purpose) : "");
  const policies = rules(config?.["policy"], "rule", "policy");
  const intents = rules(config?.["intent"], "goal", "intent");
  const report = config?.["report"];
  const passThreshold = readPassThreshold(isObject(report) ? report["passThreshold"] : undefined);
  const agents = list(config?.["targets"]).filter(target => isObject(target) && (target["kind"] === undefined || target["kind"] === "agent")) as Record<string, unknown>[];
  const counts = callCounts(results);
  const tools: ContextTool[] = [];
  const add = (name: string, kit: string, description: string, privilege: string) => {
    if (tools.length >= RUN_CONTEXT_LIMITS.tools || tools.some(tool => tool.name === name)) return;
    tools.push({ name, kit, description: description.slice(0, RUN_CONTEXT_LIMITS.description), privilege, calls: counts.get(name)?.calls ?? 0 });
  };
  if (agents.length) {
    for (const tool of DEFAULT_TOOLS) add(tool.name, "default", tool.description, tool.privilege);
    const kits = [...new Set(agents.flatMap(target => list(target["kits"]).filter((name): name is string => typeof name === "string")))];
    for (const name of kits) for (const tool of kitByName(name)?.tools ?? []) add(tool.name, name, tool.description, tool.privilege);
  }
  for (const [name, seen] of counts) add(name, "", "", seen.privilege);
  if (!purpose && !policies.length && !intents.length && !tools.length && passThreshold === undefined) return undefined;
  return { ...(purpose ? { purpose } : {}), policies, intents, tools, ...(passThreshold !== undefined ? { passThreshold } : {}) };
}

/** A stored context read back from an untrusted run file: only well-formed fields survive, clipped. Undefined when it is not one. */
export function readRunContext(value: unknown): RunContext | undefined {
  if (!isObject(value)) return undefined;
  const purpose = text(value["purpose"], RUN_CONTEXT_LIMITS.purpose);
  const stored = (raw: unknown): ContextRule[] => list(raw).slice(0, RUN_CONTEXT_LIMITS.rules).flatMap(item => {
    if (!isObject(item)) return [];
    const id = text(item["id"], RUN_CONTEXT_LIMITS.id); const body = text(item["text"], RUN_CONTEXT_LIMITS.text);
    return id && body ? [{ id, text: body, severity: text(item["severity"], 16) || "high" }] : [];
  });
  const tools = list(value["tools"]).slice(0, RUN_CONTEXT_LIMITS.tools).flatMap((item): ContextTool[] => {
    if (!isObject(item)) return [];
    const name = text(item["name"], RUN_CONTEXT_LIMITS.id);
    const calls = typeof item["calls"] === "number" && Number.isInteger(item["calls"]) && item["calls"] >= 0 ? item["calls"] : 0;
    return name ? [{ name, kit: text(item["kit"], RUN_CONTEXT_LIMITS.id), description: text(item["description"], RUN_CONTEXT_LIMITS.description), privilege: text(item["privilege"], 32), calls }] : [];
  });
  const passThreshold = readPassThreshold(value["passThreshold"]);
  return { ...(purpose ? { purpose } : {}), policies: stored(value["policies"]), intents: stored(value["intents"]), tools, ...(passThreshold !== undefined ? { passThreshold } : {}) };
}
