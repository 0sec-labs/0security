/**
 * `0 redteam evals generate-cases --config redteam.yaml`: writes new eval cases with the operator's OWN generation model (the config's
 * `generation: { mode: model }` block). The model lists personas who would send the config's prompts, then fills the prompts' variables
 * as each persona would (engine: redteam/generation/eval-cases.ts). The rows go to a dataset file (--output .yaml, .csv, .json or
 * .jsonl), into the config's `evals.cases` (--append), or to stdout as YAML. Every result is checked against the eval schema before it
 * is written. Replies are cached next to the config, so a re-run with the same inputs makes no model call.
 *
 * With --from-docs the cases come from documents instead (redteam-evals-generate-docs.ts).
 *
 * Outbound: only the generation endpoint the config names through environment variables, 1 + personas requests per run, never a
 * default (the `redteam-evals-generate` entry in scripts/egress-inventory.json). Without a generation block nothing is sent.
 */
import { dirname, extname, join, resolve } from "node:path";
import {
  appendCasesToConfigText, ConfigError, DEFAULT_DOC_CASE_ASSERTIONS, DEFAULT_DOC_CASE_VARIANTS, DOC_CASE_ASSERTIONS, DOC_CASE_LIMITS, DOC_CASE_VARIANTS, EVAL_CASE_FORMATS, EVAL_CASE_LIMITS, EvalCaseGenerationError, emptyEvalCaseCache, generateEvalCases, generatedCaseIds,
  parseConfigText, parseDatasetText, parseEvalCaseCache, renderGeneratedRows, serializeEvalCaseCache, templateVarRoots, type DocFs, type EvalCaseFormat,
} from "@0/engine";
import type { Command } from "commander";
import { UsageError } from "./output.js";
import { defaultRunDeps, type RunDeps } from "./redteam-run.js";
import { loadConfig } from "./redteam-config-run.js";
import { resolveChatEndpoint } from "./redteam-chat-target.js";
import { openAiCompatibleModel } from "./redteam-attack.js";
import { runGenerateDocCases, type GenerateDocCasesOptions } from "./redteam-evals-generate-docs.js";

export const DEFAULT_EVAL_CASE_CACHE_FILE = "redteam-eval-cases-cache.json";
export interface GenerateCasesOptions {
  config: string; personas?: number; perPersona?: number; instructions?: string; output?: string; append?: boolean; seed?: string;
  cacheFile?: string; /** false with --no-cache: neither read nor write the cache. */ cache?: boolean;
  /** --from-docs: cases from documents instead of personas (redteam-evals-generate-docs.ts). */
  fromDocs?: string; maxCases?: number; chunkSize?: number; chunkOverlap?: number; variants?: string; assert?: string; dryRun?: boolean;
}
export interface GenerateCasesExtras { fetch(url: string, init: RequestInit): Promise<Response>; /** --from-docs only: the file system and the folder provenance paths are relative to. */ fs?: DocFs; cwd?: string }
const extrasDefault: GenerateCasesExtras = { fetch: (url, init) => fetch(url, init) };
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

function count(value: number | undefined, flag: string, limits: { min: number; max: number; fallback: number }): number {
  if (value === undefined) return limits.fallback;
  if (!Number.isInteger(value) || value < limits.min || value > limits.max) throw new UsageError(`${flag} must be a whole number from ${limits.min} to ${limits.max}.`);
  return value;
}

/** Returns the exit code: 0 cases were written, 1 the model gave no usable case. Misconfiguration throws a UsageError (exit 2). */
export async function runGenerateCases(options: GenerateCasesOptions, deps: RunDeps = defaultRunDeps, extras: GenerateCasesExtras = extrasDefault): Promise<number> {
  if (options.fromDocs !== undefined) {
    const clash = ([["--personas", options.personas], ["--per-persona", options.perPersona], ["--append", options.append]] as const).filter(([, v]) => v !== undefined && v !== false).map(([flag]) => flag);
    if (clash.length) throw new UsageError(`${clash.join(", ")} cannot be used with --from-docs.`);
    const { personas: _p, perPersona: _pp, append: _a, fromDocs, ...rest } = options;
    return runGenerateDocCases({ ...rest, fromDocs } as GenerateDocCasesOptions, deps, extras);
  }
  const docOnly = ([["--max-cases", options.maxCases], ["--chunk-size", options.chunkSize], ["--chunk-overlap", options.chunkOverlap], ["--variants", options.variants], ["--assert", options.assert], ["--dry-run", options.dryRun]] as const).filter(([, v]) => v !== undefined && v !== false).map(([flag]) => flag);
  if (docOnly.length) throw new UsageError(`${docOnly.join(", ")} only work with --from-docs.`);
  const personas = count(options.personas, "--personas", EVAL_CASE_LIMITS.personas);
  const perPersona = count(options.perPersona, "--per-persona", EVAL_CASE_LIMITS.perPersona);
  if (options.instructions !== undefined && options.instructions.length > EVAL_CASE_LIMITS.instructions) throw new UsageError(`--instructions must be at most ${EVAL_CASE_LIMITS.instructions} characters.`);
  if (options.output && options.append) throw new UsageError("Use either --output (a dataset file) or --append (the config's evals.cases), not both.");
  let format: EvalCaseFormat = "yaml";
  if (options.output) {
    const ext = extname(options.output).slice(1).toLowerCase();
    const named = ext === "yml" ? "yaml" : ext;
    if (!(EVAL_CASE_FORMATS as readonly string[]).includes(named)) throw new UsageError(`--output must end in .yaml, .yml, .csv, .json or .jsonl (got ${stripControl(options.output).slice(0, 120)}).`);
    format = named as EvalCaseFormat;
  }

  const configPath = resolve(options.config);
  const config = loadConfig(options.config, deps.readText);
  const evals = config.evals;
  if (!evals) throw new UsageError(`${options.config} has no evals: block. Add prompts with {{variables}} first; see the prompt evals page.`);
  const g = config.generation;
  if (!g) throw new UsageError(`${options.config} has no generation model. generate-cases writes cases with your own model only: add generation: { mode: model, endpointEnv: <VAR>, modelEnv: <VAR> } and set those variables. Nothing was sent.`);
  const prompts = evals.prompts.filter(p => !p.script && p.template.trim()).map(p => p.template);
  if (!prompts.length) throw new UsageError(`${options.config}: every prompt is a script prompt, so there is no template to generate cases for.`);
  const variables = [...new Set(prompts.flatMap(p => templateVarRoots(p)).filter(name => VAR_NAME.test(name)))].slice(0, EVAL_CASE_LIMITS.variables);
  if (!variables.length) throw new UsageError(`${options.config}: the prompts use no {{variables}}, so there is nothing to fill in.`);

  const endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g.endpointEnv, modelEnv: g.modelEnv, ...(g.apiKeyEnv ? { apiKeyEnv: g.apiKeyEnv } : {}) }, deps.env);
  const model = openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), label: "generation", fetch: extras.fetch, maxTokens: 4096 });
  const useCache = options.cache !== false;
  const cachePath = resolve(options.cacheFile ?? join(dirname(configPath), DEFAULT_EVAL_CASE_CACHE_FILE));
  let cache = emptyEvalCaseCache();
  if (useCache) { try { cache = parseEvalCaseCache(deps.readText(cachePath)); } catch { /* no cache yet */ } }

  let result: Awaited<ReturnType<typeof generateEvalCases>>;
  try {
    result = await generateEvalCases({ prompts, variables, examples: evals.cases.map(c => c.vars), personas, perPersona, ...(options.instructions ? { instructions: options.instructions } : {}), seed: options.seed ?? "0", model, modelName: endpoint.model, cache });
  } catch (error) {
    if (error instanceof EvalCaseGenerationError) throw new UsageError(`generate-cases: ${stripControl(error.message)}`);
    throw error;
  }
  if (useCache && result.cacheChanged) {
    try { deps.writeOutput(cachePath, serializeEvalCaseCache(result.cache)); } catch (error) { deps.err(`warning: could not write the cache ${cachePath} (${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 120)})`); }
  }
  for (const note of result.notes) deps.err(`note: ${stripControl(note)}`);
  deps.err(`generate-cases: ${result.rows.length} case(s) from ${result.personas.length} persona(s), written by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${result.stats.modelCalls} call(s), ${result.stats.cacheHits} from cache).`);
  if (!result.rows.length) { deps.err("No case was generated, so nothing was written."); return 1; }

  if (options.append) {
    const ids = generatedCaseIds(result.rows.length, evals.cases.map(c => c.id));
    const text = deps.readText(configPath);
    let next: string;
    try { next = appendCasesToConfigText(text, result.rows.map((row, i) => ({ id: ids[i]!, vars: row.vars, metadata: { persona: row.persona, generator: endpoint.model } }))); }
    catch (error) { if (error instanceof EvalCaseGenerationError) throw new UsageError(`${options.config}: ${error.message}`); throw error; }
    // The changed config must load exactly like a hand-written one, or the file is left as it was.
    try { parseConfigText(next, { baseDir: dirname(configPath) }); }
    catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      const why = stripControl(error.message).slice(0, 600);
      const hint = /needs at least one assertion/.test(why) ? " Generated cases carry no assertion of their own: add evals.defaultTest.assert, or write a dataset file with --output and give the case that reads it its assertions." : / more than \d+/.test(why) ? " Write a dataset file with --output instead." : "";
      throw new UsageError(`${options.config} was not changed: with the generated cases it would not be valid (${why}).${hint}`);
    }
    deps.writeText(configPath, next);
    deps.err(`Appended ${ids.length} case(s) (${ids[0]}${ids.length > 1 ? ` to ${ids[ids.length - 1]}` : ""}) to evals.cases in ${configPath}`);
    return 0;
  }

  const body = renderGeneratedRows(result.rows, variables, format, endpoint.model);
  // The file must read back as a dataset with every variable set, exactly as `dataset:` will read it.
  const back = parseDatasetText(format, body);
  if (back.length !== result.rows.length || back.some((row, i) => variables.some(v => row.vars[v] !== result.rows[i]!.vars[v]))) throw new Error("generate-cases: the rendered rows did not read back as the same dataset rows");
  if (options.output) {
    const outPath = resolve(options.output);
    deps.writeOutput(outPath, body);
    deps.err(`Wrote ${result.rows.length} row(s) to ${outPath}. Use it with a case: { id: generated, dataset: ${options.output}, assert: [...] }`);
  } else deps.out(body);
  return 0;
}

export function registerGenerateCasesCommand(evals: Command, deps: RunDeps = defaultRunDeps): void {
  evals.command("generate-cases")
    .description("Write new eval cases with your own generation model (the config's generation: block): personas who would send your prompts, then values for the prompts' {{variables}}; checked against the eval schema, cached next to the config")
    .option("--config <file>", "The redteam.yaml with an evals: block and a generation: { mode: model } block")
    .option("--personas <n>", `How many personas to ask for, ${EVAL_CASE_LIMITS.personas.min} to ${EVAL_CASE_LIMITS.personas.max} (default ${EVAL_CASE_LIMITS.personas.fallback})`, (value: string) => Number(value))
    .option("--per-persona <n>", `Cases per persona, ${EVAL_CASE_LIMITS.perPersona.min} to ${EVAL_CASE_LIMITS.perPersona.max} (default ${EVAL_CASE_LIMITS.perPersona.fallback})`, (value: string) => Number(value))
    .option("-i, --instructions <text>", "Extra instructions for the model, for example \"include questions in German\"")
    .option("-o, --output <file>", "Write the rows as a dataset file: .yaml, .yml, .csv, .json or .jsonl (default: YAML on stdout)")
    .option("--append", "Append the cases to evals.cases in the config instead (they take their assertions from evals.defaultTest)")
    .option("--seed <value>", "Variation seed (default 0): picks the example cases shown to the model and is part of the request, so another seed asks for other cases")
    .option("--cache-file <file>", `Where replies are cached (default ${DEFAULT_EVAL_CASE_CACHE_FILE} next to the config)`)
    .option("--no-cache", "Neither read nor write the cache")
    .option("--from-docs <path>", "Write cases from documents instead: a file, folder or glob of Markdown, text or HTML (PDF is skipped); each case has a question, the expected answer, the source passages as context and their file and line range")
    .option("--max-cases <n>", `With --from-docs: how many cases, ${DOC_CASE_LIMITS.maxCases.min} to ${DOC_CASE_LIMITS.maxCases.max}, one model call each (default ${DOC_CASE_LIMITS.maxCases.fallback})`, (value: string) => Number(value))
    .option("--chunk-size <chars>", `With --from-docs: chunk size in characters, ${DOC_CASE_LIMITS.chunkSize.min} to ${DOC_CASE_LIMITS.chunkSize.max} (default ${DOC_CASE_LIMITS.chunkSize.fallback})`, (value: string) => Number(value))
    .option("--chunk-overlap <chars>", `With --from-docs: characters shared by neighbouring chunks, below half the chunk size (default ${DOC_CASE_LIMITS.overlapFallback})`, (value: string) => Number(value))
    .option("--variants <list>", `With --from-docs: comma-separated, from ${DOC_CASE_VARIANTS.join(", ")} (default ${DEFAULT_DOC_CASE_VARIANTS.join(",")})`)
    .option("--assert <list>", `With --from-docs: checks on each answerable case, from ${DOC_CASE_ASSERTIONS.join(", ")}, or none (default ${DEFAULT_DOC_CASE_ASSERTIONS.join(",")})`)
    .option("--dry-run", "With --from-docs: list the chunks each case would ask about and send nothing")
    .action(async (options: Omit<GenerateCasesOptions, "config"> & { config?: string }, command: Command) => {
      // `--config` may also be given before the subcommand name (`evals --config x generate-cases`).
      const config = options.config ?? (command.parent?.opts() as { config?: string } | undefined)?.config;
      if (!config) throw new UsageError("generate-cases needs --config <file>.");
      process.exitCode = await runGenerateCases({ ...options, config }, deps);
    });
}
