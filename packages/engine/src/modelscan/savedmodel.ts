/**
 * Lists the operations in a TensorFlow SavedModel (`saved_model.pb`) and flags the ones that leave the graph: PyFunc
 * and EagerPyFunc call back into Python in the serving process, and WriteFile, ReadFile and MatchingFiles touch the
 * host's file system when the graph runs. It reads the protobuf directly (SavedModel > MetaGraphDef > GraphDef >
 * NodeDef, plus every FunctionDef in the library), so no TensorFlow is needed. Variables and other files of the
 * SavedModel folder are not read.
 */
import { DEFAULT_GRAPH_LIMITS, type ContentFinding, type GraphLimits } from "./finding.js";
import { protoFields, protoString, type ProtoBudget } from "./protobuf.js";
import { Reader, ScanError, type Backing } from "./reader.js";

export interface SavedModelScan {
  findings: ContentFinding[];
  metaGraphs: number;
  nodes: number;
  functions: number;
  /** Why the walk stopped early, when it did. Findings before that point are kept. */
  stop?: ScanError;
}

const RISKY_OPS: Record<string, { risk: ContentFinding["risk"]; reason: string }> = {
  PyFunc: { risk: "dangerous", reason: "calls a Python function in the process that runs the model (tf.numpy_function / tf.py_func)" },
  PyFuncStateless: { risk: "dangerous", reason: "calls a Python function in the process that runs the model (tf.py_func, stateless)" },
  EagerPyFunc: { risk: "dangerous", reason: "calls a Python function in the process that runs the model (tf.py_function)" },
  WriteFile: { risk: "dangerous", reason: "writes a file on the host when the graph runs" },
  ReadFile: { risk: "unrecognised", reason: "reads a file from the host when the graph runs; a served model can return what it read" },
  MatchingFiles: { risk: "unrecognised", reason: "lists paths on the host when the graph runs" },
  ImmutableConst: { risk: "unrecognised", reason: "maps a file from the host into memory by path" },
};

export function scanSavedModel(backing: Backing, overrides: Partial<GraphLimits> = {}): SavedModelScan {
  const limits = { ...DEFAULT_GRAPH_LIMITS, ...overrides };
  const reader = new Reader(backing);
  const budget: ProtoBudget = { fields: limits.maxFields };
  const result: SavedModelScan = { findings: [], metaGraphs: 0, nodes: 0, functions: 0 };
  const seen = new Map<string, { finding: ContentFinding; count: number; first: string }>();

  const node = (start: number, end: number, where: string): void => {
    if (++result.nodes > limits.maxNodes) throw new ScanError("limit", `the graph has more than ${limits.maxNodes} nodes (scan limit)`, start);
    let name = "";
    let op = "";
    for (const item of protoFields(reader, start, end, budget)) {
      if (item.wire !== 2) continue;
      if (item.field === 1) name = protoString(reader, item, 256);
      else if (item.field === 2) op = protoString(reader, item, 256);
    }
    const rule = Object.hasOwn(RISKY_OPS, op) ? RISKY_OPS[op] : undefined;
    if (!rule) return;
    const label = `${where}${name ? `node '${name}'` : "a node"}`.replace(/[^\x20-\x7e]/g, "?");
    const existing = seen.get(op);
    if (existing) { existing.count++; return; }
    const finding: ContentFinding = { risk: rule.risk, kind: "tf-op", module: "tensorflow", name: op, qualified: `${op} op`, reason: rule.reason };
    seen.set(op, { finding, count: 1, first: label });
    result.findings.push(finding);
  };
  const functionDef = (start: number, end: number): void => {
    result.functions++;
    let name = "";
    const bodies: Array<[number, number]> = [];
    for (const item of protoFields(reader, start, end, budget)) {
      if (item.wire !== 2) continue;
      if (item.field === 1) for (const sig of protoFields(reader, item.start, item.end, budget)) { if (sig.field === 1 && sig.wire === 2) name = protoString(reader, sig, 256); }
      else if (item.field === 3) bodies.push([item.start, item.end]);
    }
    for (const [from, to] of bodies) node(from, to, name ? `function '${name}', ` : "");
  };
  const graphDef = (start: number, end: number): void => {
    for (const item of protoFields(reader, start, end, budget)) {
      if (item.wire !== 2) continue;
      if (item.field === 1) node(item.start, item.end, "");
      else if (item.field === 2) for (const lib of protoFields(reader, item.start, item.end, budget)) { if (lib.field === 1 && lib.wire === 2) functionDef(lib.start, lib.end); }
    }
  };
  try {
    for (const item of protoFields(reader, 0, backing.size, budget)) {
      if (item.field === 2 && item.wire === 2) {
        result.metaGraphs++;
        for (const meta of protoFields(reader, item.start, item.end, budget)) if (meta.field === 2 && meta.wire === 2) graphDef(meta.start, meta.end);
      } else if (item.field !== 1) throw new ScanError("malformed", "not a SavedModel: unexpected top-level field", item.start);
    }
  } catch (error) {
    if (!(error instanceof ScanError)) throw error;
    result.stop = error;
  }
  for (const { finding, count, first } of seen.values()) finding.reason += ` (${count} use${count === 1 ? "" : "s"}, first in ${first})`;
  return result;
}
