/**
 * `0 sbom scan-models [paths...]` lists the code-running imports in pickle-based model files, and Lambda layers, custom
 * objects and risky operators in Keras, TensorFlow SavedModel, ONNX and skops files; configs, model cards and YAML next
 * to the weights are checked for credentials, suspicious links and --blocklist patterns. Several paths can be given (a
 * pre-commit hook passes the staged files), or a list of changed files with --paths-from (a pull request's diff).
 */
import { statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import { DEFAULT_REMOTE_LIMITS, downloadRemoteModel, isDvcPointerPath, MODEL_SCANNERS, modelScanToSarif, parseRemoteSource, planModelScan, RemoteSourceError, resolveDvcPointer, scanModelPath, selectModelScanners, selectModelScanPaths, UnknownScannerError, type ModelFileResult, type ModelScannerId, type ModelScanOptions, type ModelScanTarget, type RemoteDownload } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { finishWithError, UsageError } from "./output.js";
import type { SbomDeps } from "./sbom.js";

const VERDICT_LABEL: Record<ModelFileResult["verdict"], string> = {
  dangerous: "DANGEROUS", unrecognised: "unrecognised imports", "none-found": "no dangerous imports found", "not-pickle": "not a pickle format", "not-scanned": "not scanned",
};

export interface ScanModelsOptions {
  format?: string;
  output?: string;
  weightStats?: boolean;
  blocklist?: string[];
  metadata?: boolean;
  remote?: boolean;
  maxDownload?: string;
  dvcRemote?: string;
  /** Exit 1 also when a file was not scanned, not fully read, or has unrecognised imports. */
  strict?: boolean;
  /** Largest file opened, such as 500MB or 2GB; a plain number is megabytes. */
  maxSize?: string;
  /** Seconds the scan (and a download) may take. */
  timeout?: string;
  dryRun?: boolean;
  scanners?: string[];
  excludeScanners?: string[];
  listScanners?: boolean;
  pathsFrom?: string;
  onlyModelFiles?: boolean;
}

/** How a downloaded folder is shown: under the remote label instead of the temporary path. */
interface ScanView { label: string; uri(file: string): string }
interface ScanContext { view?: ScanView; deadline?: number }

/** Exit code when a remote source could not be downloaded or passed --max-download; 1 stays "something dangerous". */
export const SCAN_MODELS_DOWNLOAD_FAILED = 3;

const FORMATS = ["text", "json", "sarif"];
const UNITS: Record<string, number> = { b: 1, kb: 1024, k: 1024, mb: 1024 ** 2, m: 1024 ** 2, gb: 1024 ** 3, g: 1024 ** 3, tb: 1024 ** 4, t: 1024 ** 4 };
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** `500MB`, `2GB`, `1.5g`, `4096b`; a plain number is megabytes (like --max-download). */
export function parseSize(text: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(text);
  const unit = match ? (match[2] || "mb").toLowerCase() : "";
  const bytes = match && unit in UNITS ? Math.floor(Number(match[1]) * UNITS[unit]!) : NaN;
  if (!Number.isFinite(bytes) || bytes <= 0) throw new UsageError("--max-size must be a size above 0, such as 500MB or 2GB (a plain number is megabytes).");
  return bytes;
}

function parseTimeout(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const seconds = Number(text);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError("--timeout must be a number of seconds above 0.");
  return seconds * 1000;
}

function pickScanners(options: ScanModelsOptions): ModelScannerId[] | undefined {
  if (!options.scanners?.length && !options.excludeScanners?.length) return undefined;
  try { return selectModelScanners(options.scanners ?? [], options.excludeScanners ?? []); } catch (error) {
    if (error instanceof UnknownScannerError) throw new UsageError(error.message);
    throw error;
  }
}

/** Checks every option that needs no file, so a mistake is a usage error before anything is read or downloaded. */
function validate(options: ScanModelsOptions): { scanners: ModelScannerId[] | undefined; maxFileBytes: number | undefined; timeoutMs: number | undefined } {
  if (options.format && !FORMATS.includes(options.format)) throw new UsageError("--format must be text, json or sarif.");
  if (options.dryRun && options.format === "sarif") throw new UsageError("--dry-run lists files as text or json, not sarif.");
  return { scanners: pickScanners(options), maxFileBytes: options.maxSize === undefined ? undefined : parseSize(options.maxSize), timeoutMs: parseTimeout(options.timeout) };
}

function engineOptions(options: ScanModelsOptions, deadline: number | undefined): ModelScanOptions {
  const { scanners, maxFileBytes } = validate(options);
  const blocklist = (options.blocklist ?? []).map(item => item.trim()).filter(Boolean);
  return {
    ...(options.weightStats ? { weightStats: true } : {}), ...(blocklist.length ? { blocklist } : {}), ...(options.metadata === false ? { metadata: false } : {}),
    ...(scanners ? { scanners } : {}), ...(maxFileBytes !== undefined ? { maxFileBytes } : {}), ...(deadline !== undefined ? { deadline } : {}),
  };
}

/** Under --strict a file fails when it was not scanned, not read completely, or has imports nobody has classified. */
const strictFailure = (file: ModelFileResult): boolean => file.verdict === "not-scanned" || file.verdict === "unrecognised" || !file.complete;

function emit(body: string, options: ScanModelsOptions, deps: SbomDeps): void {
  if (options.output) { deps.write(resolve(options.output), body); deps.err(`Wrote ${options.output}`); } else deps.out(body);
}

const cwdPath = (absolute: string): string => { const rel = relative(process.cwd(), absolute); return (rel && !rel.startsWith("..") ? rel : absolute).split(sep).join("/"); };

/** One file of the merged result, with how it is shown in text and the URI it gets in SARIF. */
interface Shown { file: ModelFileResult; uri: string }

/**
 * `0 sbom scan-models <path> [more paths]`: reads model files as bytes and lists the imports their pickle streams
 * would run. Exit 1 when any is dangerous (or, with --strict, not fully scanned).
 */
export function runScanModels(paths: string | readonly string[], options: ScanModelsOptions, deps: SbomDeps, context: ScanContext = {}): number {
  const list = typeof paths === "string" ? [paths] : [...paths];
  for (const path of list) {
    let exists = false;
    try { statSync(resolve(path)); exists = true; } catch { /* reported below */ }
    if (!exists) throw new UsageError(`'${path}' does not exist.`);
  }
  const scanOptions = engineOptions(options, context.deadline ?? (parseTimeout(options.timeout) !== undefined ? Date.now() + parseTimeout(options.timeout)! : undefined));
  if (options.dryRun) return dryRun(list, scanOptions, options, deps, context.view);
  const single = list.length === 1;
  const view = context.view;
  const shown: Shown[] = [];
  let skippedSymlinks = 0;
  let truncated = false;
  for (const path of list) {
    const target = resolve(path);
    const folder = statSync(target).isDirectory();
    const report = scanModelPath(target, scanOptions);
    skippedSymlinks += report.skippedSymlinks;
    truncated ||= report.truncated;
    for (const file of report.files) {
      const absolute = folder ? resolve(target, file.path) : target;
      const uri = view ? view.uri(file.path) : cwdPath(absolute);
      // One path keeps names relative to it (as before); several paths show every file relative to the working folder.
      shown.push({ file: single ? (folder ? file : { ...file, path: view?.label ?? path }) : { ...file, path: uri }, uri });
    }
  }
  const files = shown.map(item => item.file);
  const shownRoot = view?.label ?? list[0] ?? ".";
  const dangerous = files.filter(file => file.verdict === "dangerous");
  const notScanned = files.filter(strictFailure);
  if (options.format === "json") emit(`${JSON.stringify({ ...(single ? { root: shownRoot } : { roots: list }), files, skippedSymlinks, truncated, ...(options.strict ? { strict: true } : {}) }, null, 2)}\n`, options, deps);
  else if (options.format === "sarif") {
    const uris = new Map(shown.map(item => [item.file, item.uri]));
    emit(`${JSON.stringify(modelScanToSarif(files, { toolVersion: VERSION, uri: file => uris.get(file) ?? file.path }), null, 2)}\n`, options, deps);
  } else {
    const lines: string[] = [];
    if (!files.length) lines.push(single ? `No model files found in ${shownRoot}.` : "No model files found.");
    for (const file of files) {
      lines.push(`${file.path}  [${file.format}${file.protocol !== undefined ? `, protocol ${file.protocol}` : ""}]  ${VERDICT_LABEL[file.verdict]}`);
      lines.push(`    ${file.summary}`);
      for (const item of file.findings) lines.push(`    ${item.risk === "dangerous" ? "dangerous" : item.kind ? "review" : "unrecognised import"}: ${item.qualified}${item.called ? " (called)" : ""}${item.member ? ` in ${item.member}` : ""}${item.cves?.length ? ` [${item.cves.join(", ")}]` : ""} - ${item.reason}`);
      for (const hint of file.hints ?? []) lines.push(`    hint: ${hint.member ? `${hint.member}: ` : ""}${hint.message}`);
      for (const warning of file.warnings) lines.push(`    warning: ${warning}`);
    }
    emit(`${lines.join("\n")}\n`, options, deps);
    if (files.length) deps.err(`${plural(files.length, "model file")}: ${dangerous.length} dangerous, ${files.filter(file => file.verdict === "unrecognised").length} with unrecognised imports, ${files.filter(file => file.verdict === "none-found").length} with no dangerous imports found, ${files.filter(file => file.verdict === "not-pickle").length} not pickle, ${files.filter(file => file.verdict === "not-scanned").length} not scanned.${dangerous.length ? "" : " 'No dangerous imports found' is not a statement that a file is safe."}`);
    const hinted = files.filter(file => file.hints?.length).length;
    if (options.weightStats) deps.err(`Weight statistics: ${hinted} file${hinted === 1 ? "" : "s"} with output-layer outliers (low-confidence hints; they do not change the exit code).`);
  }
  const late = files.filter(file => /time limit/.test(file.summary)).length;
  if (late) deps.err(`The scan reached --timeout: ${plural(late, "file")} not opened.`);
  if (truncated) deps.err("The folder was too large to walk completely; some files were not looked at.");
  if (skippedSymlinks) deps.err(`${skippedSymlinks} symbolic link${skippedSymlinks === 1 ? "" : "s"} not followed.`);
  if (options.strict && (notScanned.length || truncated)) deps.err(`--strict: ${plural(notScanned.length, "file")} not fully scanned or with unrecognised imports${truncated ? ", and the folder walk was cut short" : ""}.`);
  return dangerous.length || (options.strict && (notScanned.length || truncated)) ? 1 : 0;
}

/** --dry-run: the files a scan would open, with their size, without reading any of them. */
function dryRun(paths: string[], scanOptions: ModelScanOptions, options: ScanModelsOptions, deps: SbomDeps, view?: ScanView): number {
  const targets: Array<ModelScanTarget & { overLimit: boolean }> = [];
  let truncated = false;
  for (const path of paths) {
    const plan = planModelScan(resolve(path), scanOptions);
    truncated ||= plan.truncated;
    const folder = statSync(resolve(path)).isDirectory();
    for (const target of plan.files) {
      const shown = view ? view.uri(target.shown) : paths.length === 1 && folder ? target.shown : cwdPath(target.file);
      targets.push({ ...target, shown, overLimit: scanOptions.maxFileBytes !== undefined && target.size > scanOptions.maxFileBytes });
    }
  }
  if (options.format === "json") emit(`${JSON.stringify({ dryRun: true, files: targets.map(item => ({ path: item.shown, size: item.size, role: item.role, ...(item.overLimit ? { overMaxSize: true } : {}) })), truncated }, null, 2)}\n`, options, deps);
  else emit(`${targets.length ? targets.map(item => `${item.shown}  ${item.size} bytes  ${item.role}${item.overLimit ? "  (over --max-size: would not be opened)" : ""}`).join("\n") : "No model files found."}\n`, options, deps);
  deps.err(`Dry run: ${plural(targets.length, "file")} would be scanned (${(targets.reduce((sum, item) => sum + item.size, 0) / 1024 / 1024).toFixed(1)} MB); nothing was read.`);
  return 0;
}

/**
 * `0 sbom scan-models <source>` for every kind of source: a local path, a DVC pointer (.dvc) or a remote reference
 * (hf://, s3://, gs://, oci://). Remote sources are only downloaded with --remote, into a temporary folder under the
 * --max-download cap that is removed after the scan.
 */
export async function runScanModelsSource(path: string, options: ScanModelsOptions, deps: SbomDeps & { signal?: AbortSignal }): Promise<number> {
  const { timeoutMs } = validate(options);
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  let maxBytes: number = DEFAULT_REMOTE_LIMITS.maxBytes;
  if (options.maxDownload !== undefined) {
    const megabytes = Number(options.maxDownload);
    if (!Number.isFinite(megabytes) || megabytes <= 0) throw new UsageError("--max-download must be a number of megabytes above 0.");
    maxBytes = Math.floor(megabytes * 1024 * 1024);
  }
  let source;
  try { source = parseRemoteSource(path); } catch (error) { throw new UsageError((error as Error).message); }
  const dvc = !source && isDvcPointerPath(resolve(path));
  if (!source && !dvc) return runScanModels(path, options, deps, deadline === undefined ? {} : { deadline });
  if (source && !options.remote) throw new UsageError(`'${path}' is a remote source. Nothing is downloaded unless you add --remote; the files then go to a temporary folder (at most --max-download MB) that is removed after the scan.`);
  if (options.dryRun) {
    deps.err(`Dry run: ${path} ${source ? "would be downloaded" : "would be resolved through its DVC remote"} (at most ${(maxBytes / 1024 / 1024).toFixed(0)} MB) and scanned. Nothing was requested.`);
    return 0;
  }
  const signals = [deps.signal, deadline === undefined ? undefined : AbortSignal.timeout(Math.max(1, deadline - Date.now()))].filter((item): item is AbortSignal => item !== undefined);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const common = { ...(deps.fetch ? { fetch: deps.fetch } : {}), env: deps.env ?? process.env, onNote: deps.err, maxBytes, metadata: options.metadata !== false, ...(signal ? { signal } : {}) };
  let download: RemoteDownload;
  let view: ScanView;
  try {
    if (source) {
      download = await downloadRemoteModel(source, common);
      view = { label: download.label, uri: file => `${download.label.replace(/\/+$/, "")}/${file}` };
    } else {
      const resolved = await resolveDvcPointer(resolve(path), { ...common, allowNetwork: options.remote === true, ...(options.dvcRemote ? { remote: options.dvcRemote } : {}) });
      if (resolved.kind === "local") {
        deps.err(`${path} points at ${resolved.outs[0]!.path}, which is in the working copy; scanning it.`);
        return runScanModels(resolved.path, options, deps, deadline === undefined ? {} : { deadline });
      }
      download = resolved.download;
      const base = relative(process.cwd(), resolve(path, "..")).split(sep).join("/");
      view = { label: path, uri: file => base && !base.startsWith("..") ? `${base}/${file}` : file };
      deps.err(`Read from DVC remote '${resolved.remote.name}'.`);
    }
  } catch (error) {
    if (error instanceof RemoteSourceError && deadline !== undefined && Date.now() >= deadline) throw new RemoteSourceError(`The download did not finish within --timeout (${options.timeout} seconds).`);
    throw error;
  }
  try {
    deps.err(`Downloaded ${download.files.length} file${download.files.length === 1 ? "" : "s"} (${(download.bytes / 1024 / 1024).toFixed(1)} MB) from ${download.label} to a temporary folder${download.skipped ? `; ${download.skipped} file${download.skipped === 1 ? "" : "s"} a scan would not read ${download.skipped === 1 ? "was" : "were"} not downloaded` : ""}.`);
    return runScanModels(download.dir, options, deps, { view, ...(deadline === undefined ? {} : { deadline }) });
  } finally {
    download.cleanup();
  }
}

/** `--list-scanners`: the reader names --scanners and --exclude-scanners take. */
export function listModelScanners(options: ScanModelsOptions, deps: SbomDeps): number {
  if (options.format && !FORMATS.includes(options.format)) throw new UsageError("--format must be text, json or sarif.");
  if (options.format === "json") deps.out(`${JSON.stringify(MODEL_SCANNERS, null, 2)}\n`);
  else deps.out(`${MODEL_SCANNERS.map(item => `${item.id.padEnd(14)}${item.description}`).join("\n")}\n`);
  return 0;
}

/** Newline- or NUL-separated paths, as `git diff --name-only [-z]` writes them. Blank lines are ignored. */
export function readPathList(text: string): string[] {
  return text.split(/\0|\r?\n/).map(item => item.trim()).filter(Boolean);
}

/** The whole command: --list-scanners, one source (local, DVC or remote), or several local paths. */
export async function runScanModelsCommand(paths: readonly string[], options: ScanModelsOptions, deps: SbomDeps & { signal?: AbortSignal }): Promise<number> {
  if (options.listScanners) return listModelScanners(options, deps);
  const { timeoutMs } = validate(options);
  let list = [...paths];
  const filter = options.onlyModelFiles || options.pathsFrom !== undefined;
  if (options.pathsFrom !== undefined) {
    let text: string;
    try { text = deps.read(resolve(options.pathsFrom)); } catch { throw new UsageError(`--paths-from must name a readable file of at most 50 MB; cannot read '${options.pathsFrom}'.`); }
    list.push(...readPathList(text));
  } else if (!list.length) throw new UsageError("Give a model file, a folder or a remote source to scan, or --paths-from <file>, or --list-scanners.");
  if (filter) {
    const given = list.length;
    list = selectModelScanPaths(list.map(item => resolve(item))).map(cwdPath);
    deps.err(`${plural(list.length, "path")} of ${given} given ${list.length === 1 ? "is a model file or folder" : "are model files or folders"}; the rest were skipped.`);
    if (!list.length) return emptyResult(options, deps);
  }
  if (list.length === 1 && !filter) return runScanModelsSource(list[0]!, options, deps);
  for (const item of list) if (parseRemoteSource(item)) throw new UsageError(`'${item}' is a remote source; scan one remote source at a time.`);
  return runScanModels(list, options, deps, timeoutMs === undefined ? {} : { deadline: Date.now() + timeoutMs });
}

/** Nothing to scan after filtering: an empty report in the chosen format, so a CI upload step still has a file. */
function emptyResult(options: ScanModelsOptions, deps: SbomDeps): number {
  if (options.dryRun || options.format === "json") emit(`${JSON.stringify(options.dryRun ? { dryRun: true, files: [], truncated: false } : { roots: [], files: [], skippedSymlinks: 0, truncated: false }, null, 2)}\n`, options, deps);
  else if (options.format === "sarif") emit(`${JSON.stringify(modelScanToSarif([], { toolVersion: VERSION, uri: file => file.path }), null, 2)}\n`, options, deps);
  else emit("No model files to scan.\n", options, deps);
  return 0;
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, ...value.split(",").map(item => item.trim()).filter(Boolean)];

export function registerScanModels(sbom: Command, deps: SbomDeps): void {
  sbom.command("scan-models")
    .description("Scan model files (pickle, PyTorch, joblib, numpy, Keras, SavedModel, ONNX, skops) for code that can run when loaded, and their configs and model cards for secrets and suspicious links")
    .argument("[paths...]", "Model files or folders to search for model files, a DVC pointer (.dvc), or with --remote one hf://, s3://, gs:// or oci:// source")
    .option("--format <format>", "Output: text, json or sarif", "text")
    .option("-o, --output <file>", "Write the result to a file instead of stdout")
    .option("--strict", "Also exit 1 when a file was not scanned or not read completely (unknown format, over a limit, a scanner turned off, --timeout) or has unrecognised imports")
    .option("--max-size <size>", "Do not open files larger than this, such as 500MB or 2GB (a plain number is megabytes); they are reported as not scanned")
    .option("--timeout <seconds>", "Stop opening files after this many seconds (a download counts too); the rest are reported as not scanned. A file already being read is finished")
    .option("--dry-run", "List the files that would be scanned and their sizes, without reading them (a remote source is not contacted)")
    .option("--scanners <names>", "Run only these scanners; repeat the option or separate names with commas. See --list-scanners", collect)
    .option("--exclude-scanners <names>", "Leave these scanners out; repeat the option or separate names with commas. Files that need one are reported as not scanned", collect)
    .option("--list-scanners", "List the scanner names and what each reads, then exit")
    .option("--paths-from <file>", "Also read paths from this file, one per line or NUL-separated (git diff --name-only [-z]); only model files, folders and configs next to a model are kept, deleted paths are skipped")
    .option("--only-model-files", "Of the paths given, scan only model files and archives, folders, and configs next to a model; skip the rest and paths that no longer exist (for pre-commit hooks)")
    .option("--weight-stats", "Also read the output layer of each safetensors file and hint at rows whose weight norm is far above the rest (a pattern some backdoors leave). Low confidence; never changes the exit code")
    .option("--blocklist <pattern>", "Report this text wherever it occurs (case-insensitive): in configs and model cards, file names and archive member names. Repeat the option or separate patterns with commas", collect)
    .option("--no-metadata", "Skip the config.json, README/model card and YAML files next to the weights (checked by default for credentials, suspicious links and --blocklist patterns)")
    .option("--remote", "Allow downloading a remote source: hf://owner/name[@revision], s3://bucket/path, gs://bucket/path, oci://registry/repository[:tag|@digest], or the s3, gs or http DVC remote of a .dvc pointer. Off by default; nothing goes over the network without it")
    .option("--max-download <megabytes>", `With --remote: most megabytes downloaded in total (default ${DEFAULT_REMOTE_LIMITS.maxBytes / 1024 / 1024}); the download stops and nothing is scanned when it would pass this`)
    .option("--dvc-remote <name>", "For a .dvc pointer: the DVC remote to read instead of core.remote")
    .addHelpText("after", "\nFiles are read as bytes: nothing is loaded, imported or executed, and no Python is needed. Content decides the format, not the extension. Keras configs are checked for Lambda layers and custom objects, a SavedModel's saved_model.pb for PyFunc and file ops, and ONNX graphs for custom-domain ops and external data outside the model folder. Safetensors, GGUF and TFLite are not pickle formats. In a folder that holds a model, config.json, README and model cards and YAML files are read as text: credentials are reported redacted, links to paste sites, tunnels, request catchers or bare IP addresses are listed for review, and --blocklist patterns are reported. Findings that trigger a published loader vulnerability (skops, keras, llama-cpp-python) carry its CVE id. 'No dangerous imports found' is not a statement that a file is safe.\nRemote sources are opt-in: with --remote only the files a folder scan would read are downloaded, into a temporary folder that is removed afterwards. Credentials come from the environment: HF_TOKEN (Hugging Face), AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN (S3, signed with SigV4; AWS_REGION, AWS_ENDPOINT_URL_S3 for S3-compatible stores), GOOGLE_OAUTH_ACCESS_TOKEN (GCS), OCI_USERNAME and OCI_PASSWORD or OCI_TOKEN (registries). A .dvc pointer whose data is in the working copy is scanned in place; otherwise its objects come from the project's DVC remote (a local folder needs no --remote).\nExit codes: 0 nothing dangerous, 1 a file imports something dangerous, holds a credential or matches the blocklist (with --strict also: a file not fully scanned or with unrecognised imports), 2 usage error, 3 a remote source could not be downloaded, passed --max-download or ran past --timeout.")
    .action(async (paths: string[], options: ScanModelsOptions) => {
      const controller = new AbortController();
      const cancel = (): void => controller.abort();
      process.once("SIGINT", cancel);
      try { const code = await runScanModelsCommand(paths, options, { ...deps, signal: controller.signal }); if (code) process.exitCode = code; }
      catch (error) {
        if (error instanceof RemoteSourceError) { deps.err(options.format === "json" ? JSON.stringify({ error: error.message }) : error.message); process.exitCode = SCAN_MODELS_DOWNLOAD_FAILED; }
        else finishWithError(error, { err: deps.err }, options.format === "json");
      } finally { process.off("SIGINT", cancel); }
    });
}
