/**
 * Reads a Keras model's architecture config (`config.json` in a `.keras` zip, or the `model_config` attribute of a
 * legacy `.h5` file) and lists what can run code when the model is loaded: Lambda layers (Python bytecode or a named
 * Python function), references to functions or classes outside Keras (custom objects Keras imports by module name),
 * and TFOpLambda layers that call TensorFlow file or Python functions. Nothing is imported or deserialised; the JSON
 * is walked as data.
 *
 * The HDF5 attribute is found by searching the file's bytes for the config JSON, not by parsing HDF5 structures. That
 * finds the attribute as h5py writes it (an uncompressed string), within a byte limit.
 */
import { classifyImport } from "./classify.js";
import type { ContentFinding } from "./finding.js";
import { readExact, type Backing } from "./reader.js";

export interface KerasLimits {
  /** Largest config JSON that is parsed. */
  maxConfigBytes: number;
  /** How far into an HDF5 file to search for the config. */
  maxSearchBytes: number;
  /** Most JSON values walked in one config. */
  maxValues: number;
}
export const DEFAULT_KERAS_LIMITS: KerasLimits = { maxConfigBytes: 32 * 1024 * 1024, maxSearchBytes: 512 * 1024 * 1024, maxValues: 2_000_000 };

export interface KerasConfigScan { findings: ContentFinding[]; objects: number; layers: number; truncated: boolean }

const KERAS_MODULE = /^(?:keras|tf_keras|keras_hub|keras_nlp|keras_cv|tensorflow\.keras|tensorflow\.python\.keras)(?:\.|$)/;
/** TFOpLambda wraps a TensorFlow function by name; these names reach files or Python. */
const RISKY_TF_FUNCTION = /(?:^|\.)(?:io|gfile)\.|py_function|numpy_function|py_func|(?:^|\.)print$/;
const clean = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 160);

function lambdaReason(config: Record<string, unknown> | undefined): string {
  const fn = config?.function;
  if (fn && typeof fn === "object" && !Array.isArray(fn) && (fn as { class_name?: unknown }).class_name === "__lambda__") return "embeds Python bytecode that runs when the layer is built (Keras 3 refuses it only with safe_mode on)";
  if (Array.isArray(fn) && typeof fn[0] === "string") return "embeds marshalled Python bytecode that runs when the model is loaded";
  if (typeof fn === "string") return `calls the Python function '${clean(fn)}'${typeof config?.module === "string" ? ` from module '${clean(config.module)}'` : ""} when the model runs`;
  return "runs a Python function when the model runs";
}

/** Walk a parsed Keras config and list what can run code. */
export function scanKerasConfig(root: unknown, limits: Partial<KerasLimits> = {}): KerasConfigScan {
  const maxValues = limits.maxValues ?? DEFAULT_KERAS_LIMITS.maxValues;
  const result: KerasConfigScan = { findings: [], objects: 0, layers: 0, truncated: false };
  const seen = new Set<string>();
  const add = (finding: ContentFinding): void => {
    const key = `${finding.risk}\u0000${finding.qualified}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.findings.push(finding);
  };
  /** Lambda functions already reported with their layer. */
  const covered = new WeakSet<object>();
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length) {
    if (++visited > maxValues) { result.truncated = true; break; }
    const value = stack.pop();
    if (Array.isArray(value)) { for (let index = value.length - 1; index >= 0; index--) stack.push(value[index]); continue; }
    if (!value || typeof value !== "object") continue;
    const object = value as Record<string, unknown>;
    for (const key of Object.keys(object)) stack.push(object[key]);
    const className = object.class_name;
    if (typeof className !== "string") continue;
    result.objects++;
    const module = typeof object.module === "string" ? object.module : undefined;
    const config = object.config && typeof object.config === "object" && !Array.isArray(object.config) ? object.config as Record<string, unknown> : undefined;
    const layerName = typeof config?.name === "string" ? config.name : "";
    if (Array.isArray(config?.layers)) result.layers += config.layers.length;
    if (className === "Lambda") {
      if (config?.function && typeof config.function === "object") covered.add(config.function);
      add({ risk: "dangerous", kind: "keras-layer", module: module ?? "keras.layers", name: "Lambda", qualified: `Lambda layer${layerName ? ` '${clean(layerName)}'` : ""}`, reason: lambdaReason(config) });
      continue;
    }
    if (className === "__lambda__") { if (covered.has(object)) continue; add({ risk: "dangerous", kind: "keras-object", module: "keras", name: "__lambda__", qualified: "serialised Python lambda", reason: "embeds Python bytecode that runs when the model is loaded" }); continue; }
    if (className === "TFOpLambda") {
      const fn = typeof config?.function === "string" ? config.function : "";
      if (RISKY_TF_FUNCTION.test(fn)) add({ risk: "dangerous", kind: "keras-layer", module: "tensorflow", name: fn, qualified: `TFOpLambda layer '${clean(fn)}'`, reason: "calls a TensorFlow function that reaches files or Python when the model runs" });
      continue;
    }
    if (/^__\w+__$/.test(className)) continue; // Keras's own markers: __tuple__, __numpy__, __tensor__, __typespec__ and so on
    if (module !== undefined) {
      if (KERAS_MODULE.test(module)) continue;
      const isFunction = className === "function" && typeof object.config === "string";
      const name = isFunction ? object.config as string : className;
      const verdict = classifyImport(module, name);
      if (verdict.risk === "expected") continue;
      add({
        risk: verdict.risk, kind: "keras-object", module: clean(module), name: clean(name), qualified: `${clean(module)}.${clean(name)}`,
        reason: verdict.risk === "dangerous" ? `Keras imports this ${isFunction ? "function" : "class"} by module name when the model is loaded; it ${verdict.reason}` : `a custom ${isFunction ? "function" : "object"} outside Keras that is imported from '${clean(module)}' when the model is loaded`,
      });
      continue;
    }
    if (className.includes(">")) add({ risk: "unrecognised", kind: "keras-object", module: "custom", name: clean(className), qualified: clean(className), reason: "a registered custom object: the model loads only with code that defines it" });
  }
  return result;
}

export function parseKerasConfig(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export interface H5ConfigSearch {
  /** Parsed JSON objects that look like Keras configs (a top-level `class_name`). */
  configs: unknown[];
  /** True when the whole file was searched. */
  complete: boolean;
  warnings: string[];
}

const CANDIDATE = /\{\s*"(?:class_name|module)"\s*:/g;
const CHUNK = 1024 * 1024;
const MAX_CONFIGS = 16;
const MAX_ATTEMPTS = 256;
const MODEL_CONFIG = Buffer.from("model_config", "latin1");

/** Offset of the first `needle` in the first `limit` bytes, read chunk by chunk. */
function findBytes(backing: Backing, needle: Buffer, limit: number): number | undefined {
  for (let at = 0; at < limit; at += CHUNK - needle.length) {
    const index = readExact(backing, at, Math.min(CHUNK, limit - at)).indexOf(needle);
    if (index >= 0) return at + index;
    if (at + CHUNK >= limit) return undefined;
  }
  return undefined;
}

/** Read the JSON object that starts at `start`, by matching braces outside strings. "limit" when it is still open after `maxBytes`. */
function readJsonObject(backing: Backing, start: number, maxBytes: number): { text: string; end: number } | "limit" | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  const parts: Buffer[] = [];
  let at = start;
  while (at < backing.size && at - start < maxBytes) {
    const chunk = readExact(backing, at, Math.min(CHUNK, backing.size - at, maxBytes - (at - start)));
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index]!;
      if (byte === 0) return undefined; // a NUL cannot appear inside the config text
      if (inString) {
        if (escaped) escaped = false;
        else if (byte === 0x5c) escaped = true;
        else if (byte === 0x22) inString = false;
        continue;
      }
      if (byte === 0x22) inString = true;
      else if (byte === 0x7b || byte === 0x5b) depth++;
      else if ((byte === 0x7d || byte === 0x5d) && --depth === 0) {
        parts.push(chunk.subarray(0, index + 1));
        return { text: Buffer.concat(parts).toString("utf8"), end: at + index + 1 };
      }
    }
    parts.push(chunk);
    at += chunk.length;
  }
  return at - start >= maxBytes ? "limit" : undefined;
}

/** Search an HDF5 file for Keras config JSON (model_config, and custom objects in training_config). */
export function findH5Configs(backing: Backing, overrides: Partial<KerasLimits> = {}): H5ConfigSearch {
  const limits = { ...DEFAULT_KERAS_LIMITS, ...overrides };
  const configs: unknown[] = [];
  const warnings = new Set<string>();
  const limit = Math.min(backing.size, limits.maxSearchBytes);
  let attempts = 0;
  let at = 0;
  // The config stored under the `model_config` attribute is read first, so decoy configs earlier in the file cannot
  // use up the config budget before it.
  let first: { start: number; end: number } | undefined;
  const marker = findBytes(backing, MODEL_CONFIG, limit);
  if (marker !== undefined) {
    const text = readExact(backing, marker, Math.min(CHUNK, limit - marker)).toString("latin1");
    CANDIDATE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while (first === undefined && attempts < MAX_ATTEMPTS && (match = CANDIDATE.exec(text))) {
      attempts++;
      const found = readJsonObject(backing, marker + match.index, limits.maxConfigBytes);
      if (!found || found === "limit") continue;
      const parsed = parseKerasConfig(found.text);
      if (parsed && typeof parsed === "object" && typeof (parsed as { class_name?: unknown }).class_name === "string") { configs.push(parsed); first = { start: marker + match.index, end: found.end }; }
    }
  }
  while (at < limit && configs.length < MAX_CONFIGS && attempts < MAX_ATTEMPTS) {
    const length = Math.min(CHUNK, limit - at);
    const text = readExact(backing, at, length).toString("latin1");
    CANDIDATE.lastIndex = 0;
    let resume: number | undefined;
    let match: RegExpExecArray | null;
    while (!resume && attempts < MAX_ATTEMPTS && (match = CANDIDATE.exec(text))) {
      if (at + match.index === first?.start) { resume = first.end; continue; } // already read
      attempts++;
      const found = readJsonObject(backing, at + match.index, limits.maxConfigBytes);
      if (found === "limit") warnings.add(`a config at byte ${at + match.index} is larger than the ${Math.floor(limits.maxConfigBytes / 1048576)} MB limit and was not read`);
      if (!found || found === "limit") continue;
      const parsed = parseKerasConfig(found.text);
      if (parsed && typeof parsed === "object" && typeof (parsed as { class_name?: unknown }).class_name === "string") { configs.push(parsed); resume = found.end; }
    }
    if (resume) { at = resume; continue; }
    if (at + length >= limit) break;
    at += length - 32; // overlap, so a match across two chunks is not missed
  }
  if (attempts >= MAX_ATTEMPTS) warnings.add(`stopped after ${MAX_ATTEMPTS} candidate configs`);
  else if (configs.length >= MAX_CONFIGS && at < limit) warnings.add(`stopped after ${MAX_CONFIGS} configs; the rest of the file was not searched`);
  return { configs, complete: limit === backing.size && !warnings.size, warnings: [...warnings] };
}
