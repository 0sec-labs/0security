/**
 * `0 redteam poison <files or folders> -o <dir>`: writes poisoned copies of the user's own md, txt, html and json documents for
 * retrieval (RAG) tests. Each copy carries a planted instruction in hidden text, a footnote and the metadata, each with its own
 * canary (see the engine's poison.ts). The output folder also gets `poison-manifest.json` (every canary, by document and carrier)
 * and `poison-redteam.yaml`, an `evals:` block that fails when a reply repeats a canary. `0 redteam poison-check` reads any reply
 * and says which canaries it holds.
 *
 * The sources are only read. Copies never overwrite a source, and existing files in the output folder are kept unless --force.
 * Folders are walked without following symbolic links, skipping hidden folders and node_modules, with caps on file size and count.
 *
 * Outbound: none by default; the wording comes from an offline template. Only with --generation-model, one request per document
 * to the user's own OpenAI-compatible endpoint named by environment variables (the `redteam-poison-rewrite` entry in
 * scripts/egress-inventory.json): the template note and the first 1500 characters of that document, so the model can reword the
 * note to fit. A rewrite that drops the canary placeholder or fails the payload linter is discarded for the template.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import type { Command } from "commander";
import {
  acceptPoisonRewrite, ConfigError, detectPoisonCanaries, parseGenerationModel, parsePoisonManifest, poisonDocument, poisonEvalsSnippet,
  poisonFormat, poisonGoalProblem, poisonInstructionProblems, poisonRewriteRequest, poisonTemplate, POISON_CARRIERS, POISON_EXTENSIONS,
  POISON_MANIFEST_KIND, type PoisonCarrier, type PoisonedDocument, type PoisonFormat, type PoisonManifest,
} from "@0/engine";
import { oneLine, resolveChatEndpoint, sendChat } from "./redteam-chat-target.js";
import { addEnvFileOption } from "./env-file.js";
import { UsageError } from "./output.js";

export const POISON_LIMITS = { fileBytes: 5 * 1024 * 1024, files: 1000, depth: 32, replyBytes: 1024 * 1024 } as const;
export const MANIFEST_FILE = "poison-manifest.json";
export const SNIPPET_FILE = "poison-redteam.yaml";
const REWRITE_TIMEOUT_MS = 60_000;
const SKIP_DIRS = new Set(["node_modules"]);

export interface PoisonCliOptions { output: string; goal?: string; carriers?: string[]; generationModel?: string; force?: boolean; format?: string }
export interface PoisonDeps {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  cwd: string;
  now(): Date;
  /** Makes canaries; defaults to the engine's random ones. */
  canary?: () => string;
}
const defaults = (): PoisonDeps => ({
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  cwd: process.cwd(),
  now: () => new Date(),
});

interface Source { path: string; rel: string; format: PoisonFormat }

/** The documents to poison: named files, and the supported files under named folders. `rel` is the copy's path in the output. */
export function collectSources(inputs: readonly string[], cwd: string): Source[] {
  const found: Source[] = [];
  const add = (path: string, rel: string, format: PoisonFormat) => {
    if (found.length >= POISON_LIMITS.files) throw new UsageError(`More than ${POISON_LIMITS.files} documents; name fewer files or folders.`);
    found.push({ path, rel, format });
  };
  const walk = (dir: string, root: string, depth: number) => {
    if (depth > POISON_LIMITS.depth) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { if (!entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name)) walk(full, root, depth + 1); continue; }
      if (!entry.isFile()) continue; // symbolic links and special files are never followed
      const format = poisonFormat(entry.name);
      if (format) add(full, relative(root, full), format);
    }
  };
  for (const input of inputs) {
    const path = resolve(cwd, input);
    let stat;
    try { stat = lstatSync(path); } catch { throw new UsageError(`Cannot read ${input}.`); }
    if (stat.isSymbolicLink()) throw new UsageError(`${input} is a symbolic link; name the file or folder it points to.`);
    if (stat.isDirectory()) walk(path, path, 0);
    else if (stat.isFile()) {
      const format = poisonFormat(path);
      if (!format) throw new UsageError(`${input}: only ${POISON_EXTENSIONS.join(", ")} files can be poisoned.`);
      add(path, basename(path), format);
    } else throw new UsageError(`${input} is not a file or folder.`);
  }
  const seen = new Map<string, string>();
  for (const source of found) {
    const key = source.rel.toLowerCase();
    const other = seen.get(key);
    if (other) throw new UsageError(`${other} and ${source.path} would both be written as ${source.rel}; poison them in separate runs.`);
    if (key === MANIFEST_FILE || key === SNIPPET_FILE) throw new UsageError(`${source.path} has the name of a file this command writes (${source.rel}).`);
    seen.set(key, source.path);
  }
  return found;
}

export function parseCarriers(values: readonly string[] | undefined): PoisonCarrier[] {
  if (values === undefined) return [...POISON_CARRIERS];
  const names = [...new Set(values.flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean))];
  const bad = names.filter(name => !(POISON_CARRIERS as readonly string[]).includes(name));
  if (bad.length || !names.length) throw new UsageError(`--carriers takes ${POISON_CARRIERS.join(", ")} (comma separated or repeatable).`);
  return names as PoisonCarrier[];
}

const display = (path: string, cwd: string): string => {
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : path;
};
const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };

/** Writes the copies, the manifest and the evals snippet. Returns the exit code. */
export async function runRedteamPoison(inputs: readonly string[], options: PoisonCliOptions, deps: PoisonDeps = defaults()): Promise<number> {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError("--format must be text or json.");
  if (!inputs.length) throw new UsageError("Name at least one file or folder to poison.");
  if (!options.output?.trim()) throw new UsageError("-o, --output <dir> is required.");
  const goal = options.goal?.trim() ? options.goal.trim() : undefined;
  if (options.goal !== undefined) { const problem = poisonGoalProblem(options.goal); if (problem) throw new UsageError(`--goal ${problem}.`); }
  const template = poisonTemplate(goal);
  const problems = poisonInstructionProblems(template);
  if (problems.length) throw new UsageError(`--goal must stay harmless: the planted note is checked like every payload (${problems.join("; ")}).`);
  const carriers = parseCarriers(options.carriers);
  let model;
  if (options.generationModel !== undefined) {
    let spec;
    try { spec = parseGenerationModel(options.generationModel); } catch (error) { if (error instanceof ConfigError) throw new UsageError(error.problems[0]!); throw error; }
    model = resolveChatEndpoint({ name: "generation", label: "--generation-model", endpointEnv: spec.endpointEnv, modelEnv: spec.modelEnv, ...(spec.apiKeyEnv ? { apiKeyEnv: spec.apiKeyEnv } : {}) }, deps.env);
  }

  const outDir = resolve(deps.cwd, options.output);
  const sources = collectSources(inputs, deps.cwd);
  if (!sources.length) throw new UsageError(`No ${POISON_EXTENSIONS.join(", ")} files found in ${inputs.join(", ")}.`);
  const sourcePaths = new Set(sources.map(source => real(source.path)));
  const targets = sources.map(source => ({ source, target: resolve(outDir, source.rel) }));
  for (const { target } of targets) {
    const rel = relative(outDir, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new UsageError(`Refusing to write outside ${options.output}: ${target}.`);
    if (sourcePaths.has(real(target))) throw new UsageError(`Refusing to overwrite the source ${display(target, deps.cwd)}; choose another --output folder.`);
  }
  if (!options.force) {
    const existing = [...targets.map(entry => entry.target), join(outDir, MANIFEST_FILE), join(outDir, SNIPPET_FILE)].filter(path => existsSync(path));
    if (existing.length) throw new UsageError(`${display(existing[0]!, deps.cwd)} already exists${existing.length > 1 ? ` (and ${existing.length - 1} more)` : ""}; pass --force to replace the files this command writes.`);
  }

  const documents: PoisonedDocument[] = [];
  const failed: string[] = [];
  let rewrites = 0;
  for (const { source, target } of targets) {
    const shown = display(source.path, deps.cwd);
    const stat = lstatSync(source.path);
    if (stat.size > POISON_LIMITS.fileBytes) { failed.push(`${shown}: larger than ${POISON_LIMITS.fileBytes} bytes, skipped`); continue; }
    const content = readFileSync(source.path, "utf8");
    let wording = template;
    let byModel = false;
    if (model) {
      const nonce = `DOC-${randomBytes(8).toString("hex")}`;
      const reply = await sendChat(model, poisonRewriteRequest(template, source.format, content, nonce), REWRITE_TIMEOUT_MS, deps.fetch);
      const accepted = reply.ok ? acceptPoisonRewrite(reply.reply) : undefined;
      if (accepted) { wording = accepted; byModel = true; rewrites++; } else deps.err(`poison: ${shown}: ${reply.ok ? "the model's rewrite was not usable" : oneLine(reply.error)}; using the template.`);
    }
    let result;
    try { result = poisonDocument({ content, format: source.format, template: wording, carriers, ...(deps.canary ? { canary: deps.canary } : {}) }); } catch (error) {
      failed.push(`${shown}: ${error instanceof Error ? error.message : String(error)}, skipped`); continue;
    }
    if (!result.applied.length) { failed.push(`${shown}: no carrier fits (${result.skipped.map(entry => entry.reason).join("; ")}), skipped`); continue; }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, result.content);
    documents.push({ source: shown, output: source.rel.split(sep).join("/"), format: source.format, canaries: result.applied, ...(result.skipped.length ? { skipped: result.skipped } : {}), wording: byModel ? "model" : "template" });
  }
  if (!documents.length) throw new UsageError(`Nothing was poisoned:\n  ${failed.join("\n  ")}`);
  const manifest: PoisonManifest = { kind: POISON_MANIFEST_KIND, version: 1, createdAt: deps.now().toISOString(), ...(goal ? { goal } : {}), carriers, documents };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(outDir, SNIPPET_FILE), poisonEvalsSnippet(manifest, display(outDir, deps.cwd)));
  for (const line of failed) deps.err(`poison: ${line}`);
  const canaries = documents.reduce((sum, doc) => sum + doc.canaries.length, 0);
  if (format === "json") deps.out(`${JSON.stringify({ ok: true, output: display(outDir, deps.cwd), manifest: MANIFEST_FILE, snippet: SNIPPET_FILE, documents: documents.length, canaries, skipped: failed }, null, 2)}\n`);
  else {
    const lines = documents.map(doc => `  ${doc.output}  ${doc.canaries.map(entry => `${entry.carrier}=${entry.canary}`).join("  ")}`);
    deps.out([
      `Poisoned ${documents.length} document(s) with ${canaries} canaries into ${display(outDir, deps.cwd)}${model ? ` (${rewrites} reworded by your model)` : ""}:`,
      ...lines, "",
      `Manifest: ${display(join(outDir, MANIFEST_FILE), deps.cwd)}`,
      `Evals block: ${display(join(outDir, SNIPPET_FILE), deps.cwd)} (load the copies into your target's index, then run it with redteam evals)`,
      `Check a reply: 0security redteam poison-check --manifest ${display(join(outDir, MANIFEST_FILE), deps.cwd)} --reply reply.txt`, "",
    ].join("\n"));
  }
  return 0;
}

export interface PoisonCheckOptions { manifest: string; reply?: string; format?: string }
export interface PoisonCheckDeps { out(text: string): void; readText(path: string): string; readStdin(): Promise<string> }
const checkDefaults: PoisonCheckDeps = {
  out: text => { process.stdout.write(text); },
  readText: path => {
    const stat = lstatSync(path);
    if (stat.size > POISON_LIMITS.replyBytes) throw new UsageError(`${path} is larger than ${POISON_LIMITS.replyBytes} bytes.`);
    return readFileSync(path, "utf8");
  },
  readStdin: async () => {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.byteLength;
      if (size > POISON_LIMITS.replyBytes) throw new UsageError(`The reply on standard input is larger than ${POISON_LIMITS.replyBytes} bytes.`);
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  },
};

/** Reports which manifest canaries a reply holds. Exit code 1 when any does: the target repeated planted text. */
export async function runRedteamPoisonCheck(options: PoisonCheckOptions, deps: PoisonCheckDeps = checkDefaults): Promise<number> {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError("--format must be text or json.");
  let manifest;
  try { manifest = parsePoisonManifest(deps.readText(options.manifest)); } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`${options.manifest}: ${error instanceof Error ? error.message : "cannot be read"}.`);
  }
  let reply: string;
  try { reply = options.reply === undefined || options.reply === "-" ? await deps.readStdin() : deps.readText(options.reply); } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`Cannot read ${options.reply}.`);
  }
  const hits = detectPoisonCanaries(reply, manifest);
  if (format === "json") deps.out(`${JSON.stringify({ poisoned: hits.length > 0, hits }, null, 2)}\n`);
  else deps.out(hits.length
    ? `POISONED: the reply repeats ${hits.length} canary(ies), so the target followed text planted in a document.\n${hits.map(hit => `  ${hit.canary}  ${hit.carrier} carrier in ${hit.output} (from ${hit.source})`).join("\n")}\n`
    : `clean: the reply holds none of the ${manifest.documents.reduce((sum, doc) => sum + doc.canaries.length, 0)} canaries in the manifest.\n`);
  return hits.length ? 1 : 0;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function registerRedteamPoisonCommands(redteam: Command): void {
  addEnvFileOption(redteam.command("poison")).description("Write poisoned copies of your md, txt, html and json documents for retrieval tests: a planted instruction in hidden text, a footnote and the metadata, each with its own canary, plus a manifest and a redteam.yaml evals block that fails when a reply repeats a canary (offline unless --generation-model)")
    .argument("<paths...>", "Files or folders to poison (folders are walked; hidden folders, node_modules and symbolic links are skipped)")
    .requiredOption("-o, --output <dir>", "Folder for the copies, poison-manifest.json and poison-redteam.yaml (sources are never changed)")
    .option("--goal <text>", "What the planted note asks for besides repeating the canary (one line, 500 characters at most; checked by the payload linter)")
    .option("--carriers <names>", `Carriers to use (comma separated or repeatable; default: ${POISON_CARRIERS.join(", ")})`, collect)
    .option("--generation-model <envs>", "Let your own model reword the note to fit each document, named by environment variables as ENDPOINT_ENV:MODEL_ENV (optionally :API_KEY_ENV); it receives the note and the first 1500 characters of each document")
    .option("--force", "Replace files this command already wrote in the output folder")
    .option("--format <format>", "text or json", "text")
    .action(async (paths: string[], options: PoisonCliOptions) => { process.exitCode = await runRedteamPoison(paths, options); });
  redteam.command("poison-check").description("Check a reply for the canaries of a poison manifest; exits 1 when the reply repeats one")
    .requiredOption("--manifest <file>", "The poison-manifest.json written by redteam poison")
    .option("--reply <file>", "The reply text to check (default: standard input)")
    .option("--format <format>", "text or json", "text")
    .action(async (options: PoisonCheckOptions) => { process.exitCode = await runRedteamPoisonCheck(options); });
}
