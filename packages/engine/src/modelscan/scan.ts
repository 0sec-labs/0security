/**
 * Scans model files for unsafe deserialization without Python and without running anything. It recognises pickle
 * streams (.pkl, .joblib, old .pt), zip containers with pickle members (PyTorch >= 1.6), numpy .npy/.npz with object
 * arrays, and gzip/zlib wrapped pickles, walks the opcodes and classifies every imported callable. Formats that carry
 * code another way get their own readers: Keras configs (Lambda layers, custom objects), TensorFlow SavedModel graphs
 * (PyFunc and file ops) and ONNX graphs (custom-domain ops, external data outside the model folder). Chat templates
 * (in GGUF metadata, `tokenizer_config.json`, `chat_template.json` and `chat_template.jinja`) are checked for Jinja2
 * template-injection patterns, since a server that renders one outside the sandbox runs what it reaches. Zip and tar
 * archives (plain or gzip-compressed) are opened in place, members that are model files or archives themselves are
 * scanned to a nesting depth, and the archive is checked for what would hurt on extraction: member paths that escape
 * the folder, links that point outside it and compression ratios that would exhaust disk or memory. 7z, bzip2 and xz
 * are recognised and reported as not scanned. Content decides, not the extension: a pickle named `.safetensors` is
 * scanned as a pickle. "None found" always means only that no
 * dangerous import was found in what was read; it is never a statement that a file is safe.
 */
import { closeSync, lstatSync, openSync, readdirSync } from "node:fs";
import { basename, extname, join, posix, relative, sep } from "node:path";
import { inflateRawSync, inflateSync, gunzipSync } from "node:zlib";
import { scanChatTemplate, tokenizerConfigTemplates, type ChatTemplateLimits } from "./chat-template.js";
import { classifyImport } from "./classify.js";
import { cveTags } from "./cves.js";
import { ARCHIVE_KINDS, METADATA_KINDS, type ContentFinding, type ContentKind, type GraphLimits } from "./finding.js";
import { readGgufTemplates, type GgufLimits } from "./gguf.js";
import { findH5Configs, parseKerasConfig, scanKerasConfig, type KerasLimits } from "./keras.js";
import { blocklistHits, isMetadataFileName, scanMetadataText, type MetadataLimits } from "./metadata.js";
import { scanOnnx } from "./onnx.js";
import { scanPickleStream, type PickleLimits } from "./pickle.js";
import { bufferBacking, fileBacking, readExact, Reader, ScanError, sliceBacking, type Backing } from "./reader.js";
import { scanSavedModel } from "./savedmodel.js";
import { MODEL_SCANNER_IDS, type ModelScannerId } from "./scanners.js";
import { isSkopsSchema, scanSkopsSchema, type SkopsLimits } from "./skops.js";
import { isTarHeader, linkEscapes, listTar, type TarLimits } from "./tar.js";
import { entryDataStart, isZipSymlink, listZip, unsafeMemberName, type ZipEntry, type ZipLimits } from "./zip.js";
import { safetensorsWeightStats, type WeightOutlier, type WeightStatsLimits } from "./weights.js";

export type ModelVerdict = "dangerous" | "unrecognised" | "none-found" | "not-pickle" | "not-scanned";
export interface ImportFinding {
  risk: "dangerous" | "unrecognised";
  module: string;
  name: string;
  qualified: string;
  reason: string;
  opcodes: string[];
  called: boolean;
  /** The archive member it was found in, when the file is an archive. Nested members read `outer.zip!/inner.pkl`. */
  member?: string;
  /** Set for findings that are not pickle imports: a Keras layer or object, a TensorFlow op, an ONNX op or external data, or an archive problem. */
  kind?: ContentKind;
  /** Published loader vulnerabilities this finding triggers (see cves.ts), such as `CVE-2025-54412`. */
  cves?: string[];
}
export interface ModelFileResult {
  path: string;
  size: number;
  format: string;
  verdict: ModelVerdict;
  summary: string;
  findings: ImportFinding[];
  /** References on the expected-ML list, counted and not listed. */
  expectedImports: number;
  warnings: string[];
  /**
   * Low-confidence hints from the opt-in weight statistics (`weightStats`): an output layer with rows whose norm is far
   * above the rest, a pattern some backdoors leave. Never part of the verdict.
   */
  hints?: WeightHint[];
  /** False when part of the file could not be read (truncated, over a limit, unsupported compression). */
  complete: boolean;
  protocol?: number;
}
export interface WeightHint {
  /** The archive member, when the safetensors file was inside an archive. */
  member?: string;
  tensor: string;
  rows: number;
  columns: number;
  medianNorm: number;
  /** The most extreme rows, at most ten. */
  outliers: WeightOutlier[];
  outlierCount: number;
  message: string;
}
export interface ModelScanOptions {
  maxInflatedBytes?: number;
  maxTotalInflatedBytes?: number;
  /** Members scanned in total, across an archive and the archives inside it. */
  maxMembers?: number;
  /** How many archives deep to open (a tar holding a zip holding a pickle is two). Default 3. */
  maxArchiveDepth?: number;
  /** A member that expands by more than this factor is a possible compression bomb. Default 100. */
  maxCompressionRatio?: number;
  pickle?: Partial<PickleLimits>;
  zip?: Partial<ZipLimits>;
  tar?: Partial<TarLimits>;
  /** Keras config limits: config size, how far into an HDF5 file to search, values walked. */
  keras?: Partial<KerasLimits>;
  /** SavedModel and ONNX graph limits: nodes, protobuf fields, subgraph depth. */
  graph?: Partial<GraphLimits>;
  /** GGUF metadata limits: entries, array items, template size. */
  gguf?: Partial<GgufLimits>;
  /** Chat template limits: characters checked per template. */
  chatTemplate?: Partial<ChatTemplateLimits>;
  /**
   * Off by default. When set, the output layer of each safetensors file is read and rows whose L2 norm is a strong
   * outlier are reported as hints (never findings). `true` uses the default limits.
   */
  weightStats?: boolean | Partial<WeightStatsLimits>;
  /**
   * On by default. Model configs, model cards and YAML files next to the weights are checked for credentials, suspicious
   * links and blocklist matches. `false` skips them.
   */
  metadata?: boolean;
  metadataLimits?: Partial<MetadataLimits>;
  /** Case-insensitive patterns that are reported wherever they occur: metadata text, file names and archive member names. */
  blocklist?: string[];
  /** skops schema limits: nodes walked and nesting depth. */
  skops?: Partial<SkopsLimits>;
  /**
   * The readers that run (see MODEL_SCANNERS); all when missing. Content that needs a reader that is turned off is
   * reported as not scanned. Leaving out "metadata" has the same effect as `metadata: false`.
   */
  scanners?: readonly ModelScannerId[];
  /** Files larger than this many bytes are reported as not scanned and never opened. */
  maxFileBytes?: number;
  /**
   * A time (milliseconds since the epoch) after which a folder scan stops opening files; the rest are reported as not
   * scanned. A file already being read is finished first.
   */
  deadline?: number;
}
export interface ModelScanReport {
  root: string;
  files: ModelFileResult[];
  skippedSymlinks: number;
  /** True when the folder walk stopped at its entry limit. */
  truncated: boolean;
}

const PICKLE_EXTENSIONS = new Set([".pkl", ".pickle", ".joblib", ".pt", ".pth", ".ckpt", ".dill", ".sav"]);
const MODEL_EXTENSIONS = new Set([...PICKLE_EXTENSIONS, ".bin", ".npy", ".npz", ".safetensors", ".gguf", ".onnx", ".tflite", ".h5", ".hdf5", ".keras", ".skops"]);
export const MODEL_FILE_EXTENSIONS: readonly string[] = [...MODEL_EXTENSIONS].sort();
/** Tokenizer files that carry a Jinja2 chat template, picked by name. */
const TEMPLATE_FILE_NAMES = new Set(["tokenizer_config.json", "chat_template.json", "chat_template.jinja"]);
/** Files picked by name rather than extension (a `.pb` is only a model when it is a SavedModel's graph). */
const MODEL_FILE_NAMES = new Set(["saved_model.pb", ...TEMPLATE_FILE_NAMES]);
const HDF5_MAGIC = "\x89HDF\r\n\x1a\n";
const MAX_CONFIG_BYTES = 32 * 1024 * 1024;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_INFLATED = 128 * 1024 * 1024;
const MAX_TOTAL_INFLATED = 256 * 1024 * 1024;
const MAX_MEMBERS = 64;
const MAX_ARCHIVE_DEPTH = 3;
const MAX_COMPRESSION_RATIO = 100;
/** A high ratio below the decompression limits is listed for review once the member is at least this large. */
const RATIO_REVIEW_BYTES = 16 * 1024 * 1024;
/** Archives picked up in a folder walk, besides model files. */
const ARCHIVE_EXTENSIONS = new Set([".zip", ".tar", ".tgz", ".7z"]);
const MAX_LINK_TARGET = 4096;
const MAX_WALK_ENTRIES = 50_000;
const MAX_WALK_DEPTH = 16;
const SKIP_DIRS = new Set([".git", "node_modules"]);

interface Acc {
  options: Required<Pick<ModelScanOptions, "maxInflatedBytes" | "maxTotalInflatedBytes" | "maxMembers" | "maxArchiveDepth" | "maxCompressionRatio">> & ModelScanOptions;
  findings: Map<string, ImportFinding>;
  expected: number;
  warnings: string[];
  unscanned: string[];
  complete: boolean;
  protocol: number | undefined;
  pickles: number;
  arrays: number;
  inflated: number;
  /** Archive members scanned so far, across nesting levels. */
  members: number;
  nonPickle: string | undefined;
  archiveWithoutPickles: boolean;
  /** Set when a Keras, SavedModel or ONNX reader examined the file: what to say when it found nothing. */
  examined: { verdict: "none-found" | "not-pickle"; summary: string } | undefined;
  hints: WeightHint[];
  /** The scanned file's own name, as written (scanContent sees it lower-cased). */
  fileName: string;
  /** Scanners turned off for this scan. */
  off: ReadonlySet<ModelScannerId>;
}

/** True (with one note) when the scanner this content needs is turned off. */
function turnedOff(acc: Acc, id: ModelScannerId, member: string | undefined, what: string): boolean {
  if (!acc.off.has(id)) return false;
  const note = `${where(member)}${what} needs the ${id} scanner, which is turned off; not scanned`;
  if (!acc.unscanned.includes(note)) acc.unscanned.push(note);
  return true;
}

const offScanners = (options: ModelScanOptions): Set<ModelScannerId> => new Set(options.scanners ? MODEL_SCANNER_IDS.filter(id => !options.scanners!.includes(id)) : []);
const metadataOn = (options: ModelScanOptions): boolean => options.metadata !== false && (!options.scanners || options.scanners.includes("metadata"));

function addContent(acc: Acc, items: ContentFinding[], member?: string): void {
  for (const item of items) {
    const key = `${member ?? ""}\u0000${item.kind}\u0000${item.qualified}`;
    if (acc.findings.has(key)) continue;
    acc.findings.set(key, { risk: item.risk, module: item.module, name: item.name, qualified: item.qualified, reason: item.reason, opcodes: [], called: false, kind: item.kind, ...(member ? { member } : {}) });
  }
}

/** Walk one Keras config and record what it found; false when the text is not a Keras config. */
function absorbKerasConfig(acc: Acc, config: unknown, member?: string): boolean {
  if (!config || typeof config !== "object" || typeof (config as { class_name?: unknown }).class_name !== "string") return false;
  const scan = scanKerasConfig(config, acc.options.keras ?? {});
  addContent(acc, scan.findings, member);
  if (scan.truncated) acc.unscanned.push(`${member ? `${member}: ` : ""}the Keras config has more values than the scan limit; the rest were not walked`);
  acc.examined = { verdict: "none-found", summary: "no Lambda layers, custom objects or code-running references found in the Keras config" };
  return true;
}

/** Prefix for a note about one member. */
const where = (member: string | undefined): string => (member ? `${member}: ` : "");
const printable = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
const megabytes = (value: number): number => Math.floor(value / 1048576);
const sizeText = (bytes: number): string => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${bytes} bytes`;
/** How a member is named in findings and notes; a member of a nested archive reads `outer.tar!/model.pt!/archive/data.pkl`. */
const memberLabel = (container: string | undefined, name: string): string => `${container ? `${container}!/` : ""}${printable(name)}`;

function scanH5(backing: Backing, acc: Acc, member?: string): string {
  if (turnedOff(acc, "keras", member, "an HDF5 file")) return "keras-h5";
  const search = findH5Configs(backing, acc.options.keras ?? {});
  acc.warnings.push(...search.warnings.map(text => `${where(member)}${text}`));
  let found = 0;
  for (const config of search.configs) if (absorbKerasConfig(acc, config, member)) found++;
  if (!search.complete) {
    const searched = Math.min(backing.size, acc.options.keras?.maxSearchBytes ?? Number.POSITIVE_INFINITY);
    acc.unscanned.push(`${where(member)}${searched < backing.size ? `only the first ${megabytes(searched)} MB were searched for a Keras config (limit)` : "a Keras config could not be read completely"}`);
  }
  if (!found && search.complete) acc.nonPickle = "an HDF5 file with no Keras model config: weights only, no layers that could run code";
  return "keras-h5";
}

function scanSavedModelFile(backing: Backing, acc: Acc, member?: string): string {
  if (turnedOff(acc, "savedmodel", member, "a SavedModel graph")) return "tf-savedmodel";
  const scan = scanSavedModel(backing, acc.options.graph ?? {});
  if (!scan.metaGraphs) { acc.unscanned.push(`${where(member)}does not parse as a TensorFlow SavedModel${scan.stop ? ` (${scan.stop.message})` : ""}`); return "unknown"; }
  addContent(acc, scan.findings, member);
  if (scan.stop) acc.unscanned.push(`${where(member)}graph walk stopped at byte ${scan.stop.offset}: ${scan.stop.message}`);
  acc.examined = { verdict: "none-found", summary: `no PyFunc or file-system ops found in ${scan.nodes} graph node${scan.nodes === 1 ? "" : "s"} (${scan.functions} function${scan.functions === 1 ? "" : "s"})` };
  return "tf-savedmodel";
}

function scanOnnxFile(backing: Backing, acc: Acc, member?: string): string {
  if (turnedOff(acc, "onnx", member, "an ONNX graph")) return "onnx";
  const scan = scanOnnx(backing, acc.options.graph ?? {});
  if (scan.stop && !scan.nodes && scan.irVersion === undefined) { acc.unscanned.push(`${where(member)}does not parse as an ONNX model (${scan.stop.message})`); return "onnx"; }
  addContent(acc, scan.findings, member);
  if (scan.stop) acc.unscanned.push(`${where(member)}graph walk stopped at byte ${scan.stop.offset}: ${scan.stop.message}`);
  acc.examined = { verdict: "not-pickle", summary: `not a pickle format, and no custom-domain operators or external data outside the model folder were found in ${scan.nodes} node${scan.nodes === 1 ? "" : "s"}` };
  return "onnx";
}

function absorb(acc: Acc, scan: ReturnType<typeof scanPickleStream>, member?: string): boolean {
  if (scan.stop && scan.stop.offset === 0 && scan.stop.kind !== "limit") return false; // not a pickle at all
  if (scan.protocol !== undefined) acc.protocol = Math.max(acc.protocol ?? 0, scan.protocol);
  for (const item of scan.imports) {
    const computed = item.module === "<computed>";
    const verdict = computed ? { risk: "unrecognised" as const, reason: "STACK_GLOBAL whose module or name is not a constant string, so it could not be resolved" } : classifyImport(item.module, item.name);
    if (verdict.risk === "expected") { acc.expected++; continue; }
    const qualified = computed ? "<unresolved STACK_GLOBAL>" : `${item.module}.${item.name}`;
    const key = `${member ?? ""}\u0000${qualified}`;
    const existing = acc.findings.get(key);
    if (existing) { existing.called ||= item.called; continue; }
    acc.findings.set(key, { risk: verdict.risk, module: item.module, name: item.name, qualified, reason: verdict.reason, opcodes: item.opcodes, called: item.called, ...(member ? { member } : {}) });
  }
  acc.pickles++;
  if (scan.stop) { acc.complete = false; acc.warnings.push(`${where(member)}scan stopped at byte ${scan.stop.offset}: ${scan.stop.message}`); }
  if (scan.trailing) acc.warnings.push(`${where(member)}data after ${scan.pickles === 1 ? "the first pickle" : `the ${scan.pickles} pickles that were read`} was not parsed: ${scan.trailing}`);
  return true;
}

function scanPickleBacking(backing: Backing, acc: Acc, member?: string): boolean {
  if (turnedOff(acc, "pickle", member, "pickle data")) return true;
  return absorb(acc, scanPickleStream(new Reader(backing), acc.options.pickle ?? {}), member);
}

function npyHeader(backing: Backing): { dataStart: number; objects: boolean } | undefined {
  if (backing.size < 10) return undefined;
  const head = readExact(backing, 0, 10);
  if (head[0] !== 0x93 || head.toString("latin1", 1, 6) !== "NUMPY") return undefined;
  const major = head[6]!;
  const lengthWidth = major === 1 ? 2 : 4;
  const prefix = 8 + lengthWidth;
  if (backing.size < prefix) return undefined;
  const lengthBytes = readExact(backing, 8, lengthWidth);
  const headerLength = lengthWidth === 2 ? lengthBytes.readUInt16LE(0) : lengthBytes.readUInt32LE(0);
  if (headerLength > 1024 * 1024 || prefix + headerLength > backing.size) throw new ScanError("malformed", "numpy header is larger than any real one", 8);
  const text = readExact(backing, prefix, headerLength).toString("latin1");
  const descr = /'descr'\s*:\s*([\s\S]*?),\s*'fortran_order'/.exec(text)?.[1] ?? text;
  return { dataStart: prefix + headerLength, objects: /['"][|<>=]?O\d*['"]/.test(descr) };
}

function scanNpy(backing: Backing, acc: Acc, member?: string): void {
  const header = npyHeader(backing);
  if (!header) { acc.unscanned.push(`${member ?? "file"} does not have a numpy header`); return; }
  if (!header.objects) { acc.arrays++; return; }
  if (!scanPickleBacking(sliceBacking(backing, header.dataStart, backing.size - header.dataStart), acc, member)) acc.unscanned.push(`${member ?? "file"}: object array whose data is not a pickle stream`);
}

// ---- chat templates --------------------------------------------------------------------------------------------
/** Check templates and record what was found; returns how many were checked. */
function checkTemplates(acc: Acc, templates: Array<{ location: string; template: string; truncated?: boolean }>, member?: string): number {
  for (const item of templates) {
    const scan = scanChatTemplate(item.template, item.location, acc.options.chatTemplate ?? {});
    addContent(acc, scan.findings, member);
    if (scan.truncated || item.truncated) acc.unscanned.push(`${where(member)}${item.location} is longer than the template limit; only its start was checked`);
  }
  return templates.length;
}

const templateNames = (templates: Array<{ location: string }>): string => templates.map(item => item.location).slice(0, 3).join(", ") + (templates.length > 3 ? ` and ${templates.length - 3} more` : "");

function scanGguf(backing: Backing, acc: Acc, member?: string): string {
  if (turnedOff(acc, "gguf", member, "GGUF metadata")) return "gguf";
  const metadata = readGgufTemplates(backing, acc.options.gguf ?? {});
  const templates = metadata.templates.map(item => ({ location: item.key, template: item.text, truncated: item.truncated }));
  checkTemplates(acc, templates, member);
  if (metadata.stop) acc.unscanned.push(`${where(member)}GGUF metadata walk stopped at byte ${metadata.stop.offset}: ${metadata.stop.message}${templates.length ? "" : "; a chat template may not have been checked"}`);
  const what = templates.length ? `no template-injection patterns found in the embedded chat template${templates.length === 1 ? "" : "s"} (${templateNames(templates)})` : metadata.stop ? "no chat template found in the metadata that was read" : "no chat template embedded";
  acc.examined = { verdict: "not-pickle", summary: `not a pickle format; stores tensors and metadata only; ${what}` };
  return "gguf";
}

/** `tokenizer_config.json`, `chat_template.json` (a `chat_template` key) or `chat_template.jinja` (the template itself). */
function scanTemplateFile(backing: Backing, acc: Acc, name: string, member?: string): string {
  if (turnedOff(acc, "chat-template", member, "a tokenizer file")) return "chat-template";
  if (backing.size > MAX_CONFIG_BYTES) { acc.unscanned.push(`${where(member)}over the ${megabytes(MAX_CONFIG_BYTES)} MB limit for a tokenizer file, not scanned`); return "chat-template"; }
  const text = readExact(backing, 0, backing.size).toString("utf8");
  let templates: Array<{ location: string; template: string }>;
  if (name.endsWith(".jinja")) templates = [{ location: name, template: text }];
  else {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { acc.unscanned.push(`${where(member)}${name} is not valid JSON`); return "tokenizer-config"; }
    templates = tokenizerConfigTemplates(parsed).map(item => ({ ...item, location: `${item.location} in ${name}` }));
  }
  const format = name.endsWith(".jinja") ? "chat-template" : "tokenizer-config";
  if (!checkTemplates(acc, templates, member)) { acc.nonPickle = `a tokenizer file with no chat template; nothing in it runs`; return format; }
  acc.examined = { verdict: "none-found", summary: `no template-injection patterns found in ${templateNames(templates)}` };
  return format;
}

// ---- metadata (configs, model cards, YAML) ---------------------------------------------------------------------
function metadataFormat(name: string): string {
  return name.endsWith(".json") ? "model-config" : name.endsWith(".md") ? "model-card" : "yaml";
}

/** A config, model card or YAML file: credentials, suspicious links, blocklist matches. A config.json that is a Keras model config is walked as one too. */
function scanMetadataFile(backing: Backing, acc: Acc, name: string, member?: string): string {
  const format = metadataFormat(name);
  const limit = acc.options.metadataLimits?.maxChars ?? MAX_METADATA_BYTES;
  if (backing.size > limit) acc.unscanned.push(`${where(member)}only the first ${megabytes(limit) || limit} ${megabytes(limit) ? "MB" : "bytes"} of the ${format === "model-card" ? "model card" : "file"} were checked (limit)`);
  const text = readExact(backing, 0, Math.min(backing.size, limit)).toString("utf8");
  const label = member ?? (acc.fileName.toLowerCase() === name ? acc.fileName : name);
  const scan = scanMetadataText(text, label, { ...(acc.options.blocklist ? { blocklist: acc.options.blocklist } : {}), limits: { ...acc.options.metadataLimits, maxChars: limit } });
  addContent(acc, scan.findings, member);
  if (scan.truncated && backing.size <= limit) acc.warnings.push(`${where(member)}more findings than the per-file limit; only the first were listed`);
  if (name.endsWith(".json")) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { /* not JSON; the text checks above still apply */ }
    if (!acc.off.has("keras") && absorbKerasConfig(acc, parsed, member)) return "keras-config";
  }
  acc.examined = { verdict: "not-pickle", summary: "a metadata file, not a model format; no credentials, suspicious links or blocklist matches found" };
  return format;
}

// ---- skops -----------------------------------------------------------------------------------------------------
function scanSkopsMember(member: Backing, acc: Acc, label: string): boolean {
  if (turnedOff(acc, "skops", label, "a skops schema")) return false;
  if (member.size > MAX_CONFIG_BYTES) { acc.unscanned.push(`${label}: skops schema over the ${megabytes(MAX_CONFIG_BYTES)} MB limit, not scanned`); return false; }
  let parsed: unknown;
  try { parsed = JSON.parse(readExact(member, 0, member.size).toString("utf8")); } catch { acc.unscanned.push(`${label}: not valid JSON`); return false; }
  if (!isSkopsSchema(parsed)) { acc.unscanned.push(`${label}: not a skops schema`); return false; }
  const scan = scanSkopsSchema(parsed, acc.options.skops ?? {});
  addContent(acc, scan.findings, label);
  if (scan.truncated) acc.unscanned.push(`${label}: the skops schema has more nodes or deeper nesting than the scan limits; the parts past them were not walked`);
  acc.examined = { verdict: "none-found", summary: `no code-running references or risky skops loaders found in ${scan.nodes} schema node${scan.nodes === 1 ? "" : "s"}${scan.version ? ` (written by skops ${scan.version})` : ""}` };
  return true;
}

function checkBlockedName(acc: Acc, name: string, container: string | undefined): void {
  for (const pattern of blocklistHits(name, acc.options.blocklist)) {
    addContent(acc, [{ risk: "dangerous", kind: "metadata-blocklist", module: "blocklist", name: printable(pattern), qualified: `blocklist pattern '${printable(pattern)}' in the name '${printable(name)}'`, reason: "matches a pattern passed with --blocklist" }], container);
  }
}

// ---- archive findings ------------------------------------------------------------------------------------------
interface Origin { name: string; container?: string | undefined }

function archiveFinding(acc: Acc, kind: ContentKind, risk: ImportFinding["risk"], origin: Origin, qualified: string, reason: string): void {
  addContent(acc, [{ risk, kind, module: "archive", name: origin.name, qualified, reason }], origin.container);
}

function checkMemberPath(acc: Acc, name: string, container: string | undefined): void {
  if (!unsafeMemberName(name)) return;
  archiveFinding(acc, "archive-path-traversal", "dangerous", { name, container }, `path traversal '${printable(name)}'`,
    "the member name is absolute, has a drive letter or climbs out with '..': extracting the archive writes outside the target folder");
}

/** True when the link stays inside the archive; a link that escapes becomes a finding. */
function checkLink(acc: Acc, name: string, target: string, kind: "symlink" | "hardlink", container: string | undefined): boolean {
  if (!linkEscapes(name, target, kind)) return true;
  archiveFinding(acc, "archive-link", "dangerous", { name, container }, `${kind === "symlink" ? "symbolic" : "hard"} link '${printable(name)}' -> '${printable(target)}'`,
    "points outside the extraction folder: once extracted, reading or writing through it reaches other files on the machine");
  return false;
}

function noteInsideLinks(acc: Acc, count: number, container: string | undefined): void {
  if (count) acc.warnings.push(`${where(container)}${count} link${count === 1 ? "" : "s"} to other members of the archive (not followed)`);
}

function bombFinding(acc: Acc, risk: ImportFinding["risk"], origin: Origin, qualified: string, detail: string): void {
  archiveFinding(acc, "archive-bomb", risk, origin, qualified, `${detail}; extracting or loading it can exhaust disk or memory (possible compression bomb)`);
}

/** Compression ratios the zip directory declares, checked before anything is inflated. At most five members are listed. */
function checkZipRatios(acc: Acc, entries: ZipEntry[], archiveSize: number, container: string | undefined): void {
  const limit = acc.options.maxCompressionRatio;
  let total = 0;
  let listed = 0;
  for (const entry of entries) {
    total += entry.uncompressedSize;
    if (entry.method === 0 || listed >= 5) continue;
    const ratio = entry.uncompressedSize / Math.max(1, entry.compressedSize);
    const over = entry.uncompressedSize > acc.options.maxInflatedBytes;
    if (ratio < limit || (!over && entry.uncompressedSize < RATIO_REVIEW_BYTES)) continue;
    listed++;
    bombFinding(acc, over ? "dangerous" : "unrecognised", { name: entry.name, container }, `compression ratio ${Math.floor(ratio)}x in '${printable(entry.name)}'`,
      `declares ${megabytes(entry.uncompressedSize)} MB from ${entry.compressedSize} bytes (limit ${limit}x)${over ? `, more than the ${megabytes(acc.options.maxInflatedBytes)} MB decompression limit` : ""}`);
  }
  if (total > acc.options.maxTotalInflatedBytes && total / Math.max(1, archiveSize) >= limit) {
    bombFinding(acc, "dangerous", { name: "(all members)", container }, "total compression ratio of the archive",
      `its members declare ${megabytes(total)} MB in total from a ${archiveSize}-byte archive (over ${limit}x); overlapping or repeated members are a known bomb pattern`);
  }
}

function inflateBounded(acc: Acc, data: Buffer, kind: "raw" | "zlib" | "gzip", label: string, origin: Origin): Buffer | undefined {
  const room = Math.min(acc.options.maxInflatedBytes, acc.options.maxTotalInflatedBytes - acc.inflated);
  if (room <= 0) { acc.unscanned.push(`${label}: decompression budget used up`); return undefined; }
  try {
    const out = kind === "raw" ? inflateRawSync(data, { maxOutputLength: room }) : kind === "zlib" ? inflateSync(data, { maxOutputLength: room }) : gunzipSync(data, { maxOutputLength: room });
    acc.inflated += out.length;
    return out;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== "ERR_BUFFER_TOO_LARGE") { acc.unscanned.push(`${label}: could not be decompressed (${(error as Error).message})`); return undefined; }
    const ratio = Math.floor(room / Math.max(1, data.length));
    if (ratio >= acc.options.maxCompressionRatio) {
      // Dangerous when the per-member limit stopped it; a shared budget that was nearly used up proves less.
      bombFinding(acc, room === acc.options.maxInflatedBytes ? "dangerous" : "unrecognised", origin, `compression ratio over ${ratio}x in '${printable(origin.name)}'`,
        `expands to more than ${megabytes(room)} MB from ${data.length} bytes, and decompression was stopped there`);
    }
    acc.unscanned.push(`${label}: inflates to more than ${megabytes(room)} MB (limit; possible zip bomb), not scanned`);
    return undefined;
  }
}

// ---- archives --------------------------------------------------------------------------------------------------
type MemberPlan = "pickle" | "npy" | "keras-config" | "skops-schema" | "nested";

/** Which members are read: pickles, numpy arrays, a Keras config, and model files or archives (scanned as files of their own). */
function memberPlan(name: string, kerasArchive: boolean, ext: string, acc: Acc, skopsArchive = false): MemberPlan | undefined {
  if (/\.(?:pkl|pickle)$/i.test(name)) return "pickle";
  if (/\.npy$/i.test(name)) return "npy";
  if (kerasArchive && name === "config.json") return "keras-config";
  if (skopsArchive && name === "schema.json") return "skops-schema";
  let base = posix.basename(name.replace(/\\/g, "/")).toLowerCase();
  if (ext === ".keras" && name === "model.weights.h5") return undefined; // the weights file at the root of a .keras archive
  if (base.endsWith(".gz")) base = base.slice(0, -3) || base;
  const memberExt = extname(base);
  return MODEL_EXTENSIONS.has(memberExt) || ARCHIVE_EXTENSIONS.has(memberExt) || MODEL_FILE_NAMES.has(base) || (metadataOn(acc.options) && isMetadataFileName(base)) ? "nested" : undefined;
}

/** Counts a member against the scan-wide member limit; false (with one note) once it is reached. */
function takeMember(acc: Acc): boolean {
  if (acc.members < acc.options.maxMembers) { acc.members++; return true; }
  const note = `archive has more than ${acc.options.maxMembers} members to scan (counting nested archives); the rest were not read`;
  if (!acc.unscanned.includes(note)) acc.unscanned.push(note);
  return false;
}

/** Scan one member's bytes; says when it was a Keras config or a skops schema that was read. */
function scanMember(member: Backing, plan: MemberPlan, acc: Acc, depth: number, label: string, name: string): "keras" | "skops" | undefined {
  if (plan === "skops-schema") return scanSkopsMember(member, acc, label) ? "skops" : undefined;
  if (plan === "keras-config") {
    if (turnedOff(acc, "keras", label, "a Keras config")) return undefined;
    const limit = acc.options.keras?.maxConfigBytes ?? MAX_CONFIG_BYTES;
    if (member.size > limit) { acc.unscanned.push(`${label}: Keras config over the ${megabytes(limit)} MB limit, not scanned`); return undefined; }
    if (absorbKerasConfig(acc, parseKerasConfig(readExact(member, 0, member.size).toString("utf8")), label)) return "keras";
    acc.unscanned.push(`${label}: not a Keras model config`);
    return undefined;
  }
  if (plan === "npy") scanNpy(member, acc, label);
  else if (plan === "pickle") { if (!scanPickleBacking(member, acc, label)) acc.unscanned.push(`${label}: does not parse as a pickle stream`); }
  else {
    const base = posix.basename(name.replace(/\\/g, "/")).toLowerCase();
    scanContent(member, extname(base), acc, depth + 1, base, label);
  }
  return undefined;
}

/** After an archive: say what an archive with nothing to unpickle means. */
function finishArchive(acc: Acc): void {
  if (acc.pickles || acc.unscanned.length || acc.examined) return;
  if (acc.arrays) acc.nonPickle = "numeric arrays only; no object arrays, so nothing is unpickled";
  else acc.archiveWithoutPickles = true;
}

/** The target a zip symlink member stores as its data, or undefined when it cannot be read. */
function zipLinkTarget(backing: Backing, entry: ZipEntry): string | undefined {
  try {
    const raw = readExact(backing, entryDataStart(backing, entry), Math.min(entry.compressedSize, MAX_LINK_TARGET));
    if (entry.method === 0) return raw.toString("utf8");
    if (entry.method === 8) return inflateRawSync(raw, { maxOutputLength: MAX_LINK_TARGET }).toString("utf8");
  } catch { /* reported by the caller */ }
  return undefined;
}

function scanZip(backing: Backing, ext: string, acc: Acc, depth: number, container?: string): string {
  const listing = listZip(backing, acc.options.zip ?? {});
  acc.warnings.push(...listing.warnings.map(text => `${where(container)}${text}`));
  checkZipRatios(acc, listing.entries, backing.size, container);
  let sawPickleMember = false;
  let keras = false;
  let skops = false;
  let insideLinks = 0;
  const kerasArchive = ext === ".keras" || (listing.entries.some(entry => entry.name === "metadata.json") && listing.entries.some(entry => entry.name === "config.json"));
  const skopsArchive = ext === ".skops" || listing.entries.some(entry => entry.name === "schema.json");
  for (const entry of listing.entries) {
    checkMemberPath(acc, entry.name, container);
    checkBlockedName(acc, entry.name, container);
    const label = memberLabel(container, entry.name);
    if (isZipSymlink(entry)) {
      const target = zipLinkTarget(backing, entry);
      if (target === undefined) acc.warnings.push(`${label}: a symbolic link whose target could not be read`);
      else if (checkLink(acc, entry.name, target, "symlink", container)) insideLinks++;
      continue;
    }
    const plan = memberPlan(entry.name, kerasArchive, ext, acc, skopsArchive);
    if (!plan) continue;
    if (!takeMember(acc)) break;
    if (plan === "pickle") sawPickleMember = true;
    if (entry.encrypted) { acc.unscanned.push(`${label}: encrypted, not scanned`); continue; }
    try {
      const start = entryDataStart(backing, entry);
      let member: Backing;
      if (entry.method === 0) member = sliceBacking(backing, start, entry.compressedSize);
      else if (entry.method === 8) {
        if (entry.compressedSize > acc.options.maxInflatedBytes) { acc.unscanned.push(`${label}: compressed data over the ${megabytes(acc.options.maxInflatedBytes)} MB limit, not scanned`); continue; }
        if (entry.uncompressedSize > acc.options.maxInflatedBytes) { acc.unscanned.push(`${label}: declares ${megabytes(entry.uncompressedSize)} MB uncompressed (limit ${megabytes(acc.options.maxInflatedBytes)} MB), not scanned`); continue; }
        const inflated = inflateBounded(acc, readExact(backing, start, entry.compressedSize), "raw", label, { name: entry.name, container });
        if (!inflated) continue;
        member = bufferBacking(inflated);
      } else { acc.unscanned.push(`${label}: compression method ${entry.method} is not supported, not scanned`); continue; }
      const read = scanMember(member, plan, acc, depth, label, entry.name);
      if (read === "keras") keras = true;
      if (read === "skops") skops = true;
    } catch (error) {
      if (!(error instanceof ScanError)) throw error;
      acc.unscanned.push(`${label}: ${error.message}`);
    }
  }
  noteInsideLinks(acc, insideLinks, container);
  finishArchive(acc);
  return skops ? "skops" : keras ? "keras" : ext === ".npz" ? "npz" : sawPickleMember ? "pytorch-zip" : "zip";
}

/** Members of a legacy PyTorch tar checkpoint, all read by torch.load as pickles. */
const LEGACY_TORCH_MEMBERS = new Set(["sys_info", "pickle", "storages", "tensors"]);

/** A tar member torch.load would unpickle: a legacy checkpoint member, or any extensionless member that starts with PROTO. */
function legacyTorchMember(backing: Backing, name: string, offset: number, size: number): boolean {
  const base = posix.basename(name.replace(/\\/g, "/"));
  if (LEGACY_TORCH_MEMBERS.has(base)) return true;
  return extname(base) === "" && size > 0 && readExact(backing, offset, 1)[0] === 0x80;
}

function scanTar(backing: Backing, acc: Acc, depth: number, container?: string): string {
  const listing = listTar(backing, acc.options.tar ?? {});
  acc.warnings.push(...listing.warnings.map(text => `${where(container)}${text}`));
  if (listing.truncated) acc.unscanned.push(`${where(container)}the tar archive is damaged, truncated or over the entry limit; the rest was not read`);
  let insideLinks = 0;
  for (const entry of listing.entries) {
    checkMemberPath(acc, entry.name, container);
    checkBlockedName(acc, entry.name, container);
    if (entry.type === "symlink" || entry.type === "hardlink") { if (checkLink(acc, entry.name, entry.linkName, entry.type, container)) insideLinks++; continue; }
    if (entry.type !== "file") continue;
    const plan = memberPlan(entry.name, false, "", acc) ?? (legacyTorchMember(backing, entry.name, entry.dataOffset, entry.size) ? "pickle" : undefined);
    if (!plan) continue;
    if (!takeMember(acc)) break;
    const label = memberLabel(container, entry.name);
    try { scanMember(sliceBacking(backing, entry.dataOffset, entry.size), plan, acc, depth, label, entry.name); } catch (error) {
      if (!(error instanceof ScanError)) throw error;
      acc.unscanned.push(`${label}: ${error.message}`);
    }
  }
  noteInsideLinks(acc, insideLinks, container);
  finishArchive(acc);
  return "tar";
}

// ---- weight statistics (opt-in) --------------------------------------------------------------------------------
function weightHints(backing: Backing, acc: Acc, member?: string): void {
  const limits = typeof acc.options.weightStats === "object" ? acc.options.weightStats : {};
  const stats = safetensorsWeightStats(backing, limits);
  if (stats.note) acc.warnings.push(`${where(member)}weight statistics: ${stats.note}`);
  if (!stats.outlierCount || stats.tensor === undefined || stats.medianNorm === undefined) return;
  const rows = stats.outliers.slice(0, 5).map(item => `${item.row} (norm ${item.norm.toPrecision(3)}, z ${item.z.toFixed(1)})`).join(", ");
  acc.hints.push({
    ...(member ? { member } : {}),
    tensor: stats.tensor, rows: stats.rows!, columns: stats.columns!, medianNorm: stats.medianNorm, outliers: stats.outliers, outlierCount: stats.outlierCount,
    message: `${stats.outlierCount} of ${stats.rows} rows of '${printable(stats.tensor)}' have a weight norm far above the median of ${stats.medianNorm.toPrecision(3)}: row${stats.outlierCount === 1 ? "" : "s"} ${rows}${stats.outlierCount > 5 ? " and more" : ""}. Some backdoors leave this pattern; so do special tokens and rare classes. A hint to review, not a finding`,
  });
}

/** Archive and compression formats that are recognised but not opened. */
function unsupportedArchive(head: Buffer): string | undefined {
  if (head.length >= 6 && head.toString("latin1", 0, 6) === "7z\xbc\xaf\x27\x1c") return "7z";
  if (head.length >= 6 && head.toString("latin1", 0, 6) === "\xfd7zXZ\0") return "xz";
  if (head.length >= 4 && head.toString("latin1", 0, 3) === "BZh" && head[3]! >= 0x31 && head[3]! <= 0x39) return "bzip2";
  return undefined;
}

function safetensorsHeader(backing: Backing, head: Buffer): boolean {
  if (head.length < 9 || backing.size < 9) return false;
  const length = head.readBigUInt64LE(0);
  return length > 0n && length <= 104_857_600n && length <= BigInt(backing.size - 8) && head[8] === 0x7b;
}

/**
 * Scan bytes by what they contain. `depth` counts the archives (and compression layers) already opened around them;
 * `member` labels everything found when the bytes are an archive member.
 */
function scanContent(backing: Backing, ext: string, acc: Acc, depth: number, name = "", member?: string): string {
  const note = (text: string): void => { acc.unscanned.push(`${where(member)}${text}`); };
  if (backing.size === 0) { note("the file is empty"); return "empty"; }
  const head = readExact(backing, 0, Math.min(backing.size, 16));
  if (head.toString("latin1", 0, 8) === HDF5_MAGIC) return scanH5(backing, acc, member);
  if (ext === ".h5" || ext === ".hdf5") { note("the extension says HDF5 but the file has no HDF5 signature"); return "unknown"; }
  if (name === "saved_model.pb") return scanSavedModelFile(backing, acc, member);
  if (TEMPLATE_FILE_NAMES.has(name)) return scanTemplateFile(backing, acc, name, member);
  if (metadataOn(acc.options) && isMetadataFileName(name)) return scanMetadataFile(backing, acc, name, member);
  const isZip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 3 && head[3] === 4) || (head[2] === 5 && head[3] === 6));
  const isTar = !isZip && backing.size >= 512 && isTarHeader(readExact(backing, 0, 512));
  const gzip = head[0] === 0x1f && head[1] === 0x8b;
  const zlibHeader = head.length >= 2 && head[0] === 0x78 && (head[0]! * 256 + head[1]!) % 31 === 0;
  const compressed = (gzip || zlibHeader) && (PICKLE_EXTENSIONS.has(ext) || ext === ".bin" || (gzip && (ext === ".tgz" || ext === ".gz" || ext === ".tar")));
  if ((isZip || isTar || compressed) && depth >= acc.options.maxArchiveDepth) {
    note(`an archive nested more than ${acc.options.maxArchiveDepth} levels deep was not opened (limit)`);
    return isZip ? "zip" : isTar ? "tar" : "compressed";
  }
  // Zips that are a model format of their own (PyTorch, npz, Keras, skops) are read by their own scanners.
  if (isZip && (ext === ".zip" || ext === "") && turnedOff(acc, "archive", member, "a zip archive")) return "zip";
  if (isTar && turnedOff(acc, "archive", member, "a tar archive")) return "tar";
  if (isZip) return scanZip(backing, ext, acc, depth, member);
  if (isTar) return scanTar(backing, acc, depth, member);
  if (head[0] === 0x93 && head.toString("latin1", 1, 6) === "NUMPY") { scanNpy(backing, acc, member); if (acc.arrays && !acc.pickles && !acc.unscanned.length) acc.nonPickle = "numeric array; no object dtype, so nothing is unpickled"; return "npy"; }
  const unsupported = unsupportedArchive(head);
  if (unsupported) { note(`${unsupported} ${unsupported === "7z" ? "archive" : "compression"}: no reader for it is built in; extract it and scan the folder`); return unsupported; }
  if (compressed) {
    if (backing.size > acc.options.maxInflatedBytes) { note("compressed file over the size limit for decompression, not scanned"); return "compressed"; }
    const inflated = inflateBounded(acc, readExact(backing, 0, backing.size), gzip ? "gzip" : "zlib", member ?? "compressed content", { name: name || "compressed content", container: member });
    if (!inflated) return "compressed";
    const innerName = ext === ".tgz" ? `${name.slice(0, -4)}.tar` : ext === ".gz" ? name.slice(0, -3) : name;
    const innerExt = ext === ".tgz" ? ".tar" : ext === ".gz" ? extname(innerName) : ext;
    const inner = scanContent(bufferBacking(inflated), innerExt, acc, depth + 1, innerName, member);
    return `${gzip ? "gzip" : "zlib"}-compressed ${inner}`;
  }
  if (head[0] === 0x80 && head[1] !== undefined && head[1] >= 1 && head[1] <= 5) {
    if (!scanPickleBacking(backing, acc, member)) note("does not parse as a pickle stream");
    return "pickle";
  }
  if (safetensorsHeader(backing, head)) {
    acc.nonPickle = "no code execution possible in this format (a JSON header and raw tensor bytes)";
    if (acc.options.weightStats) weightHints(backing, acc, member);
    return "safetensors";
  }
  if (head.toString("latin1", 0, 4) === "GGUF") return scanGguf(backing, acc, member);
  if (head.length >= 8 && head.toString("latin1", 4, 8) === "TFL3") { acc.nonPickle = "no code execution possible in this format (a FlatBuffers graph and tensors)"; return "tflite"; }
  if (ext === ".onnx") return scanOnnxFile(backing, acc, member);
  if (PICKLE_EXTENSIONS.has(ext)) {
    if (!scanPickleBacking(backing, acc, member)) note("does not parse as a pickle stream (not a recognised model container either)");
    return "pickle";
  }
  note(`content is not a recognised pickle, zip or model format (extension ${ext || "none"})`);
  return "unknown";
}

function describe(findings: ImportFinding[], risk: ImportFinding["risk"]): string {
  const names = [...new Set(findings.filter(item => item.risk === risk).map(item => item.qualified))];
  return `${names.slice(0, 6).join(", ")}${names.length > 6 ? `, and ${names.length - 6} more` : ""}`;
}

/**
 * Scan one file. `shownName` is what blocklist patterns are matched against besides the content (default: the file
 * name; a folder scan passes the path inside the folder).
 */
export function scanModelFile(path: string, options: ModelScanOptions = {}, shownName = basename(path)): ModelFileResult {
  const ext = extname(path).toLowerCase();
  const base = { path, findings: [] as ImportFinding[], expectedImports: 0, warnings: [] as string[] };
  let size = 0;
  let fd: number | undefined;
  try {
    const info = lstatSync(path);
    size = info.size;
    if (!info.isFile()) return { ...base, size, format: "unknown", verdict: "not-scanned", summary: "not a regular file", complete: false };
    if (options.maxFileBytes !== undefined && size > options.maxFileBytes) return { ...base, size, format: "unknown", verdict: "not-scanned", summary: `not scanned: ${sizeText(size)} is over the size limit of ${sizeText(options.maxFileBytes)}`, complete: false };
    fd = openSync(path, "r");
    const acc: Acc = {
      options: { maxInflatedBytes: MAX_INFLATED, maxTotalInflatedBytes: MAX_TOTAL_INFLATED, maxMembers: MAX_MEMBERS, maxArchiveDepth: MAX_ARCHIVE_DEPTH, maxCompressionRatio: MAX_COMPRESSION_RATIO, ...options },
      findings: new Map(), expected: 0, warnings: [], unscanned: [], complete: true, protocol: undefined, pickles: 0, arrays: 0, inflated: 0, members: 0, nonPickle: undefined, archiveWithoutPickles: false, examined: undefined, hints: [], fileName: basename(path), off: offScanners(options),
    };
    let format: string;
    checkBlockedName(acc, shownName, undefined);
    try { format = scanContent(fileBacking(fd, size), ext, acc, 0, basename(path).toLowerCase()); } catch (error) {
      if (!(error instanceof ScanError)) throw error;
      acc.unscanned.push(error.message);
      format = ext === ".npz" || ext === ".pt" || ext === ".pth" ? "zip" : "unknown";
    }
    const findings = [...acc.findings.values()].sort((a, b) => (a.risk === b.risk ? (a.qualified < b.qualified ? -1 : 1) : a.risk === "dangerous" ? -1 : 1));
    for (const item of findings) {
      const tags = cveTags(item, { format, path });
      if (tags.length) item.cves = tags;
    }
    const complete = acc.complete && !acc.unscanned.length;
    const gaps = [...(acc.complete ? [] : acc.warnings.filter(text => /scan stopped|not parsed/.test(text)).slice(0, 2)), ...acc.unscanned.slice(0, 3)];
    const incomplete = complete ? "" : ` (scan incomplete: ${gaps.join("; ")})`;
    const warnings = [...acc.warnings, ...(acc.unscanned.length && (acc.pickles || acc.examined || findings.length) ? acc.unscanned : [])];
    const hasDangerous = findings.some(item => item.risk === "dangerous");
    const hasUnknown = findings.some(item => item.risk === "unrecognised");
    const content = findings.some(item => item.kind);
    const metadataOnly = findings.every(item => item.kind && METADATA_KINDS.has(item.kind));
    const consequences = [
      ...(findings.some(item => item.risk === "dangerous" && !item.kind) ? ["loading this file can run code"] : []),
      ...(findings.some(item => item.risk === "dangerous" && item.kind && !ARCHIVE_KINDS.has(item.kind) && !METADATA_KINDS.has(item.kind) && item.kind !== "chat-template") ? ["loading or running this model can run code or reach the file system"] : []),
      ...(findings.some(item => item.kind === "metadata-secret") ? ["a credential ships with the model"] : []),
      ...(findings.some(item => item.kind === "metadata-blocklist") ? ["it matches the blocklist"] : []),
      ...(findings.some(item => item.risk === "dangerous" && item.kind === "chat-template") ? ["rendering this chat template outside a Jinja2 sandbox can run code on the server"] : []),
      ...(findings.some(item => item.risk === "dangerous" && item.kind && ARCHIVE_KINDS.has(item.kind)) ? ["extracting this archive can write outside its folder or exhaust disk and memory"] : []),
    ];
    let verdict: ModelVerdict;
    let summary: string;
    if (hasDangerous) { verdict = "dangerous"; summary = `${metadataOnly ? "metadata findings" : content ? "dangerous content" : "dangerous imports"}: ${describe(findings, "dangerous")}${hasUnknown ? `; also ${content ? "to review" : "unrecognised"}: ${describe(findings, "unrecognised")}` : ""}; ${consequences.join("; ")}`; }
    else if (hasUnknown) { verdict = "unrecognised"; summary = `${metadataOnly ? "links or settings to review" : content ? "custom code or operators to review" : "unrecognised imports"} (no dangerous ones found): ${describe(findings, "unrecognised")}${incomplete}`; }
    else if (acc.examined) { verdict = acc.examined.verdict; summary = `${acc.examined.summary}${incomplete}`; }
    else if (acc.pickles > 0 || acc.archiveWithoutPickles) { verdict = "none-found"; summary = acc.archiveWithoutPickles ? "no dangerous imports found; the archive has no pickle members" : `no dangerous imports found${incomplete}`; }
    else if (acc.nonPickle && !acc.unscanned.length) { verdict = "not-pickle"; summary = acc.nonPickle; }
    else { verdict = "not-scanned"; summary = `not scanned: ${acc.unscanned.slice(0, 3).join("; ") || "no pickle data found"}`; }
    const mislabelled = ((ext === ".safetensors" || ext === ".gguf" || ext === ".onnx" || ext === ".tflite") && (format === "pickle" || format === "pytorch-zip" || format === "zip" || format === "npz" || format === "npy"));
    if (mislabelled) warnings.push(`the extension says ${ext.slice(1)} but the content is ${format}, which can run code when loaded`);
    return { ...base, size, format, verdict, summary, findings, expectedImports: acc.expected, warnings, ...(acc.hints.length ? { hints: acc.hints } : {}), complete, ...(acc.protocol !== undefined ? { protocol: acc.protocol } : {}) };
  } catch (error) {
    return { ...base, size, format: "unknown", verdict: "not-scanned", summary: `not scanned: could not read the file (${(error as NodeJS.ErrnoException).code ?? "error"})`, complete: false };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to do */ }
  }
}

/**
 * What a folder scan does with a file of this name: "model" (model files and archives), "metadata" (configs, cards and
 * YAML, read when a model sits in the same folder) or undefined (left alone). Remote sources use it to pick downloads.
 */
export function modelScanRole(name: string): "model" | "metadata" | undefined {
  const lower = name.toLowerCase();
  const inner = lower.endsWith(".gz") ? lower.slice(0, -3) : lower;
  if (MODEL_EXTENSIONS.has(extname(inner)) || ARCHIVE_EXTENSIONS.has(extname(inner)) || MODEL_FILE_NAMES.has(lower)) return "model";
  return isMetadataFileName(lower) ? "metadata" : undefined;
}

/** One file a scan would open: where it is, how it is shown, its size and why it was picked. */
export interface ModelScanTarget {
  /** Absolute (or as given) path on disk. */
  file: string;
  /** Path inside the scanned folder, with forward slashes; the file name for a single file. */
  shown: string;
  size: number;
  role: "model" | "metadata";
}
export interface ModelScanPlan {
  root: string;
  files: ModelScanTarget[];
  skippedSymlinks: number;
  truncated: boolean;
}

/**
 * The files a scan of this path would open, without reading any of them: every model file and archive under a folder
 * (skipping `.git`, `node_modules` and symbolic links), plus configs, cards and YAML in folders that hold a model.
 */
export function planModelScan(path: string, options: ModelScanOptions = {}): ModelScanPlan {
  const info = lstatSync(path);
  if (!info.isDirectory()) return { root: path, files: [{ file: path, shown: basename(path), size: info.size, role: modelScanRole(basename(path)) ?? "model" }], skippedSymlinks: 0, truncated: false };
  const files: Array<{ path: string; dir: string; size: number; metadata: boolean }> = [];
  const modelDirs = new Set<string>();
  const metadata = metadataOn(options);
  let visited = 0;
  let skippedSymlinks = 0;
  let truncated = false;
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      if (++visited > MAX_WALK_ENTRIES) { truncated = true; return; }
      const full = join(dir, name);
      let entry;
      try { entry = lstatSync(full); } catch { continue; }
      if (entry.isSymbolicLink()) { skippedSymlinks++; continue; }
      if (entry.isDirectory()) { if (depth < MAX_WALK_DEPTH && !SKIP_DIRS.has(name)) walk(full, depth + 1); if (truncated) return; continue; }
      if (!entry.isFile()) continue;
      const role = modelScanRole(name);
      if (role === "model") { files.push({ path: full, dir, size: entry.size, metadata: false }); modelDirs.add(dir); }
      else if (metadata && role === "metadata") files.push({ path: full, dir, size: entry.size, metadata: true });
    }
  };
  walk(path, 0);
  // Configs, cards and YAML count only in a folder that holds a model, so a repository's own README is left alone.
  const picked = files.filter(file => !file.metadata || modelDirs.has(file.dir));
  return {
    root: path,
    files: picked.map(file => ({ file: file.path, shown: relative(path, file.path).split(sep).join("/"), size: file.size, role: file.metadata ? "metadata" : "model" })),
    skippedSymlinks, truncated,
  };
}

/** The result for a file that was never opened because the scan ran out of time. */
function timedOut(target: ModelScanTarget): ModelFileResult {
  return { path: target.shown, size: target.size, format: "unknown", verdict: "not-scanned", summary: "not scanned: the scan reached its time limit before this file", findings: [], expectedImports: 0, warnings: [], complete: false };
}

/** Scan one file, or every model file and archive under a folder (skipping `.git`, `node_modules` and symbolic links). */
export function scanModelPath(path: string, options: ModelScanOptions = {}, now: () => number = Date.now): ModelScanReport {
  const plan = planModelScan(path, options);
  const folder = lstatSync(path).isDirectory();
  const late = (): boolean => options.deadline !== undefined && now() > options.deadline;
  const files = plan.files.map(target => {
    if (late()) return timedOut(target);
    return folder ? { ...scanModelFile(target.file, options, target.shown), path: target.shown } : scanModelFile(target.file, options);
  });
  return { root: path, files, skippedSymlinks: plan.skippedSymlinks, truncated: plan.truncated };
}

/** How many files of a scan got each verdict, plus the findings and hints in them: the line a history list shows. */
export interface ModelScanCounts {
  files: number;
  dangerous: number;
  unrecognised: number;
  noneFound: number;
  notPickle: number;
  notScanned: number;
  /** Files that were not read completely (over a limit, truncated, unsupported compression). */
  incomplete: number;
  findings: number;
  hints: number;
}

export function modelScanCounts(files: readonly ModelFileResult[]): ModelScanCounts {
  const counts: ModelScanCounts = { files: files.length, dangerous: 0, unrecognised: 0, noneFound: 0, notPickle: 0, notScanned: 0, incomplete: 0, findings: 0, hints: 0 };
  for (const file of files) {
    if (file.verdict === "dangerous") counts.dangerous++;
    else if (file.verdict === "unrecognised") counts.unrecognised++;
    else if (file.verdict === "none-found") counts.noneFound++;
    else if (file.verdict === "not-pickle") counts.notPickle++;
    else counts.notScanned++;
    if (!file.complete) counts.incomplete++;
    counts.findings += file.findings.length;
    counts.hints += file.hints?.length ?? 0;
  }
  return counts;
}

/**
 * From a list of changed paths (a pre-commit hook's file names, a pull request's changed files), the ones a folder
 * scan would have picked: model files and archives, and configs, cards and YAML that sit next to a model. Folders are
 * kept as they are. Paths that no longer exist (deleted files) and every other file are dropped.
 */
export function selectModelScanPaths(paths: readonly string[]): string[] {
  const hasModel = new Map<string, boolean>();
  const modelIn = (dir: string): boolean => {
    let known = hasModel.get(dir);
    if (known === undefined) {
      try { known = readdirSync(dir).some(name => modelScanRole(name) === "model"); } catch { known = false; }
      hasModel.set(dir, known);
    }
    return known;
  };
  const picked: string[] = [];
  for (const path of paths) {
    let info;
    try { info = lstatSync(path); } catch { continue; }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) { picked.push(path); continue; }
    if (!info.isFile()) continue;
    const role = modelScanRole(basename(path));
    if (role === "model" || (role === "metadata" && modelIn(join(path, "..")))) picked.push(path);
  }
  return [...new Set(picked)];
}
