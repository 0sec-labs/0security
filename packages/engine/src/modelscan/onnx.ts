/**
 * Reads an ONNX model's protobuf for the two ways it reaches outside itself. An operator from a custom domain needs a
 * native custom-op library registered when the model loads (and onnxruntime-extensions' Py* operators call Python),
 * and a tensor stored as external data names a file that the runtime opens; a path outside the model's folder reads
 * that host file into the model. Subgraphs (If, Loop, Scan) and model-local functions are walked too. Operators from
 * the standard and ONNX Runtime domains, and domains the model defines as its own functions, are expected.
 */
import { posix } from "node:path";
import { DEFAULT_GRAPH_LIMITS, type ContentFinding, type GraphLimits } from "./finding.js";
import { protoFields, protoString, type ProtoBudget, type ProtoField } from "./protobuf.js";
import { Reader, ScanError, type Backing } from "./reader.js";

export interface OnnxScan {
  findings: ContentFinding[];
  nodes: number;
  externalTensors: number;
  irVersion?: number;
  stop?: ScanError;
}

const STANDARD_DOMAINS = new Set(["", "ai.onnx", "ai.onnx.ml", "ai.onnx.training", "ai.onnx.preview", "ai.onnx.preview.training", "com.microsoft", "com.microsoft.nchwc", "com.microsoft.experimental", "com.microsoft.dml", "com.ms.internal.nhwc", "org.pytorch.aten"]);
const EXTENSIONS_DOMAIN = "ai.onnx.contrib";

/** True when an external-data location would resolve outside the folder that holds the model. */
export function escapesModelFolder(location: string): boolean {
  if (!location || location.includes("\0")) return true;
  const slashed = location.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed) || /^[a-z][a-z0-9+.-]*:\/\//i.test(slashed)) return true;
  const normal = posix.normalize(slashed);
  return normal === ".." || normal.startsWith("../");
}

export function scanOnnx(backing: Backing, overrides: Partial<GraphLimits> = {}): OnnxScan {
  const limits = { ...DEFAULT_GRAPH_LIMITS, ...overrides };
  const reader = new Reader(backing);
  const budget: ProtoBudget = { fields: limits.maxFields };
  const result: OnnxScan = { findings: [], nodes: 0, externalTensors: 0 };
  const localDomains = new Set<string>();
  /** domain -> op types and a count, resolved after the walk (functions may be declared after their use). */
  const domainUses = new Map<string, { ops: Set<string>; count: number }>();
  const seenLocations = new Set<string>();
  const clean = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 200);

  const tensor = (start: number, end: number): void => {
    let name = "";
    const locations: string[] = [];
    let external = false;
    for (const item of protoFields(reader, start, end, budget)) {
      if (item.field === 8 && item.wire === 2) name = protoString(reader, item, 256);
      else if (item.field === 14 && item.wire === 0) external = item.value === 1;
      else if (item.field === 13 && item.wire === 2) {
        let key = "";
        let value = "";
        for (const pair of protoFields(reader, item.start, item.end, budget)) {
          if (pair.wire !== 2) continue;
          if (pair.field === 1) key = protoString(reader, pair, 64);
          else if (pair.field === 2) value = protoString(reader, pair, 4096);
        }
        if (key === "location") locations.push(value);
      }
    }
    if (!locations.length) return;
    if (external) result.externalTensors++;
    for (const location of locations) {
      if (!escapesModelFolder(location) || seenLocations.has(location)) continue;
      seenLocations.add(location);
      result.findings.push({
        risk: "dangerous", kind: "onnx-external-data", module: "onnx", name: location, qualified: `external data '${clean(location)}'`,
        reason: `tensor ${name ? `'${clean(name)}' ` : ""}is loaded from a path outside the model's folder, so loading the model reads that host file`,
      });
    }
  };
  const sparseTensor = (start: number, end: number): void => {
    for (const item of protoFields(reader, start, end, budget)) if ((item.field === 1 || item.field === 2) && item.wire === 2) tensor(item.start, item.end);
  };
  const node = (start: number, end: number, depth: number): void => {
    if (++result.nodes > limits.maxNodes) throw new ScanError("limit", `the graph has more than ${limits.maxNodes} nodes (scan limit)`, start);
    let op = "";
    let domain = "";
    for (const item of protoFields(reader, start, end, budget)) {
      if (item.wire !== 2) continue;
      if (item.field === 4) op = protoString(reader, item, 256);
      else if (item.field === 7) domain = protoString(reader, item, 256);
      else if (item.field === 5) attribute(item, depth);
    }
    if (STANDARD_DOMAINS.has(domain)) return;
    const use = domainUses.get(domain) ?? { ops: new Set<string>(), count: 0 };
    use.count++;
    if (use.ops.size < 20) use.ops.add(op);
    domainUses.set(domain, use);
  };
  const attribute = (item: ProtoField, depth: number): void => {
    for (const part of protoFields(reader, item.start, item.end, budget)) {
      if (part.wire !== 2) continue;
      if (part.field === 5 || part.field === 10) tensor(part.start, part.end);
      else if (part.field === 6 || part.field === 11) graph(part.start, part.end, depth + 1);
      else if (part.field === 22 || part.field === 23) sparseTensor(part.start, part.end);
    }
  };
  const graph = (start: number, end: number, depth: number): void => {
    if (depth > limits.maxDepth) throw new ScanError("limit", `subgraphs are nested more than ${limits.maxDepth} deep (scan limit)`, start);
    for (const item of protoFields(reader, start, end, budget)) {
      if (item.wire !== 2) continue;
      if (item.field === 1) node(item.start, item.end, depth);
      else if (item.field === 5) tensor(item.start, item.end);
      else if (item.field === 15) sparseTensor(item.start, item.end);
    }
  };
  const functionProto = (start: number, end: number): void => {
    for (const item of protoFields(reader, start, end, budget)) {
      if (item.wire !== 2) continue;
      if (item.field === 10) localDomains.add(protoString(reader, item, 256));
      else if (item.field === 7) node(item.start, item.end, 1);
    }
  };
  try {
    for (const item of protoFields(reader, 0, backing.size, budget)) {
      if (item.field === 1 && item.wire === 0) result.irVersion = item.value;
      else if (item.field === 7 && item.wire === 2) graph(item.start, item.end, 0);
      else if (item.field === 25 && item.wire === 2) functionProto(item.start, item.end);
    }
  } catch (error) {
    if (!(error instanceof ScanError)) throw error;
    result.stop = error;
  }
  for (const [domain, use] of domainUses) {
    if (localDomains.has(domain)) continue;
    const ops = [...use.ops].map(clean);
    const pyOps = domain === EXTENSIONS_DOMAIN ? ops.filter(op => op.startsWith("Py")) : [];
    for (const op of pyOps) result.findings.push({ risk: "dangerous", kind: "onnx-op", module: domain, name: op, qualified: `${op} op (${domain})`, reason: "an onnxruntime-extensions Python operator: it calls a Python function registered in the process that runs the model" });
    const others = ops.filter(op => !pyOps.includes(op));
    if (!others.length) continue;
    result.findings.push({
      risk: "unrecognised", kind: "onnx-op", module: clean(domain), name: others.join(","), qualified: `custom-domain ops '${clean(domain)}'`,
      reason: `${use.count} node${use.count === 1 ? "" : "s"} (${others.slice(0, 5).join(", ")}${others.length > 5 ? ", ..." : ""}) need a native custom-op library registered when the model loads; check where that library comes from`,
    });
  }
  return result;
}
