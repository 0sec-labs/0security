/**
 * Reads the `schema.json` of a skops file (a zip that scikit-learn models are saved in instead of a pickle). skops
 * rebuilds objects from that tree by importing `__module__`.`__class__` and, for functions, `module_path`.`function`,
 * so every reference is classified the same way as a pickle import. Two loaders get findings of their own because
 * older skops versions let them run code: OperatorFuncNode (CVE-2025-54412) and MethodNode (CVE-2025-54413).
 */
import { classifyImport } from "./classify.js";
import type { ContentFinding } from "./finding.js";

export interface SkopsLimits { maxNodes: number; maxDepth: number }
export const DEFAULT_SKOPS_LIMITS: SkopsLimits = { maxNodes: 200_000, maxDepth: 64 };
export interface SkopsScan { findings: ContentFinding[]; nodes: number; version?: string; truncated: boolean }

const clean = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);

/** True when the parsed JSON looks like a skops schema (a node with `__loader__`, or a `_skops_version`). */
export function isSkopsSchema(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  return typeof node.__loader__ === "string" || typeof node._skops_version === "string";
}

export function scanSkopsSchema(schema: unknown, options: Partial<SkopsLimits> = {}): SkopsScan {
  const limits = { ...DEFAULT_SKOPS_LIMITS, ...options };
  const findings = new Map<string, ContentFinding>();
  const add = (finding: ContentFinding): void => { if (!findings.has(finding.qualified)) findings.set(finding.qualified, finding); };
  const classify = (module: string, name: string): void => {
    const verdict = classifyImport(module, name);
    if (verdict.risk === "expected") return;
    // Unrecognised classes are the norm in a scikit-learn model; only references that reach code are reported.
    if (verdict.risk !== "dangerous") return;
    add({ risk: "dangerous", kind: "skops-node", module: clean(module), name: clean(name), qualified: `${clean(module)}.${clean(name)}`, reason: `skops imports it when the model is loaded: ${verdict.reason}` });
  };
  let nodes = 0;
  let truncated = false;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: schema, depth: 0 }];
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (!value || typeof value !== "object") continue;
    if (++nodes > limits.maxNodes) { truncated = true; break; }
    if (depth > limits.maxDepth) { truncated = true; continue; }
    if (Array.isArray(value)) { for (const item of value) stack.push({ value: item, depth: depth + 1 }); continue; }
    const node = value as Record<string, unknown>;
    if (typeof node.__module__ === "string" && typeof node.__class__ === "string") classify(node.__module__, node.__class__);
    if (typeof node.module_path === "string" && typeof node.function === "string") classify(node.module_path, node.function);
    if (node.__loader__ === "OperatorFuncNode") {
      add({ risk: "dangerous", kind: "skops-node", module: "skops", name: "OperatorFuncNode", qualified: "skops OperatorFuncNode", reason: "rebuilds an operator function (attrgetter, methodcaller and the like); skops before 0.12.0 runs it without listing it as untrusted" });
    }
    if (node.__loader__ === "MethodNode") {
      add({ risk: "unrecognised", kind: "skops-node", module: "skops", name: "MethodNode", qualified: "skops MethodNode", reason: "rebuilds a bound method; skops before 0.12.0 can be steered to reach object fields the trusted-type list never approved" });
    }
    for (const child of Object.values(node)) if (child && typeof child === "object") stack.push({ value: child, depth: depth + 1 });
  }
  const version = schema && typeof schema === "object" && typeof (schema as { _skops_version?: unknown })._skops_version === "string" ? clean((schema as { _skops_version: string })._skops_version) : undefined;
  return { findings: [...findings.values()], nodes: Math.min(nodes, limits.maxNodes), ...(version ? { version } : {}), truncated };
}
