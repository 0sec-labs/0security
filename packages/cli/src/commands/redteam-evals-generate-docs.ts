/**
 * `0 redteam evals generate-cases --config redteam.yaml --from-docs <path|glob>`: eval cases from the documents a RAG app answers from
 * (engine: redteam/generation/doc-cases.ts). Documents are read, chunked, de-duplicated and selected locally; each selected chunk goes
 * to the operator's OWN generation model (the config's `generation: { mode: model }` block), which writes a question and the answer the
 * chunk supports. The cases go to a dataset file (--output .yaml, .csv, .json or .jsonl) or to stdout as YAML, with `context` and the
 * source file, line and byte range of every passage. `--dry-run` shows the chunks that would be asked about and sends nothing.
 *
 * Outbound: only the generation endpoint the config names through environment variables, one request per case (at most 200), never a
 * default (the `redteam-evals-generate` entry in scripts/egress-inventory.json). Without a generation block nothing is sent.
 */
import { dirname, extname, join, resolve } from "node:path";
import {
  chunkDocument, dedupeExact, DOC_CASE_LIMITS, DocCaseGenerationError, EVAL_CASE_FORMATS, emptyEvalCaseCache, generateDocCases, loadDocuments,
  parseDatasetText, parseDocCaseAssertions, parseDocCaseVariants, parseEvalCaseCache, planDocCases, renderDocCases, serializeEvalCaseCache,
  templateVarRoots, type DocChunk, type DocFs, type EvalCaseFormat,
} from "@0/engine";
import { UsageError } from "./output.js";
import type { RunDeps } from "./redteam-run.js";
import { loadConfig } from "./redteam-config-run.js";
import { resolveChatEndpoint } from "./redteam-chat-target.js";
import { openAiCompatibleModel } from "./redteam-attack.js";

export interface GenerateDocCasesOptions {
  config: string; fromDocs: string; maxCases?: number; chunkSize?: number; chunkOverlap?: number; variants?: string; assert?: string;
  instructions?: string; output?: string; seed?: string; cacheFile?: string; cache?: boolean; dryRun?: boolean;
}
export interface GenerateDocCasesExtras { fetch(url: string, init: RequestInit): Promise<Response>; fs?: DocFs; cwd?: string }

// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const whole = (value: number | undefined, flag: string, min: number, max: number, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new UsageError(`${flag} must be a whole number from ${min} to ${max}.`);
  return value;
};
const usage = <T>(fn: () => T): T => { try { return fn(); } catch (error) { if (error instanceof DocCaseGenerationError) throw new UsageError(`generate-cases --from-docs: ${stripControl(error.message)}`); throw error; } };

/** Returns the exit code: 0 cases were written (or planned with --dry-run), 1 no usable case. Misconfiguration throws a UsageError. */
export async function runGenerateDocCases(options: GenerateDocCasesOptions, deps: RunDeps, extras: GenerateDocCasesExtras): Promise<number> {
  const L = DOC_CASE_LIMITS;
  const maxCases = whole(options.maxCases, "--max-cases", L.maxCases.min, L.maxCases.max, L.maxCases.fallback);
  const chunkSize = whole(options.chunkSize, "--chunk-size", L.chunkSize.min, L.chunkSize.max, L.chunkSize.fallback);
  const overlap = whole(options.chunkOverlap, "--chunk-overlap", 0, Math.ceil(chunkSize / 2) - 1, Math.min(L.overlapFallback, Math.ceil(chunkSize / 2) - 1));
  const variants = usage(() => parseDocCaseVariants(options.variants));
  const assertions = usage(() => parseDocCaseAssertions(options.assert));
  if (options.instructions !== undefined && options.instructions.length > L.instructions) throw new UsageError(`--instructions must be at most ${L.instructions} characters.`);
  let format: EvalCaseFormat = "yaml";
  if (options.output) {
    const ext = extname(options.output).slice(1).toLowerCase();
    const named = ext === "yml" ? "yaml" : ext;
    if (!(EVAL_CASE_FORMATS as readonly string[]).includes(named)) throw new UsageError(`--output must end in .yaml, .yml, .csv, .json or .jsonl (got ${stripControl(options.output).slice(0, 120)}).`);
    format = named as EvalCaseFormat;
  }
  const configPath = resolve(options.config);
  const config = loadConfig(options.config, deps.readText);
  const seed = options.seed ?? "0";

  // Local part: read, chunk, de-duplicate. Nothing is sent.
  const loaded = usage(() => loadDocuments(options.fromDocs, { displayRoot: extras.cwd ?? process.cwd(), ...(extras.fs ? { fs: extras.fs } : {}) }));
  for (const note of loaded.notes) deps.err(`note: ${stripControl(note)}`);
  if (!loaded.documents.length) throw new UsageError(`generate-cases --from-docs: ${stripControl(options.fromDocs).slice(0, 200)} holds no readable document (read: Markdown, text and HTML). Nothing was sent.`);
  let all: DocChunk[] = loaded.documents.flatMap(doc => chunkDocument(doc, chunkSize, overlap));
  if (all.length > L.chunks) { deps.err(`note: only the first ${L.chunks} of ${all.length} chunks are used`); all = all.slice(0, L.chunks); }
  const exact = dedupeExact(all);
  deps.err(`generate-cases --from-docs: ${loaded.documents.length} document(s), ${exact.chunks.length} chunk(s) of up to ${chunkSize} characters (overlap ${overlap})${exact.dropped ? `, ${exact.dropped} duplicate chunk(s) dropped` : ""}.`);
  if (!exact.chunks.length) throw new UsageError("generate-cases --from-docs: the documents gave no passage long enough to ask about. Nothing was sent.");

  if (options.dryRun) {
    const { plan, nearDuplicates, downgraded } = planDocCases(exact.chunks, maxCases, variants, seed);
    const lines = plan.map((item, i) => `${i + 1}. ${item.variant}: ${item.sources.map(s => `${s.file}:${s.lineStart}-${s.lineEnd} (bytes ${s.byteStart}-${s.byteEnd}, ${s.hash})`).join(" + ")}`);
    deps.out(`${lines.join("\n")}\n`);
    deps.err(`Dry run: ${plan.length} case(s) planned${nearDuplicates ? `, ${nearDuplicates} near-duplicate chunk(s) skipped` : ""}${downgraded ? `, ${downgraded} multi-hop case(s) became simple` : ""}. Nothing was sent.`);
    return 0;
  }

  const g = config.generation;
  if (!g) throw new UsageError(`${options.config} has no generation model. generate-cases writes cases with your own model only: add generation: { mode: model, endpointEnv: <VAR>, modelEnv: <VAR> } and set those variables (or use --dry-run to see the chunks). Nothing was sent.`);
  const usesQuestion = config.evals?.prompts.some(p => !p.script && templateVarRoots(p.template).includes("question")) ?? false;
  if (!usesQuestion) deps.err("note: no eval prompt in the config uses {{question}}; the cases set the variables question and context, so add a prompt such as \"{{question}}\" before running them.");

  const endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g.endpointEnv, modelEnv: g.modelEnv, ...(g.apiKeyEnv ? { apiKeyEnv: g.apiKeyEnv } : {}) }, deps.env);
  const model = openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), label: "generation", fetch: extras.fetch, maxTokens: 2048 });
  const useCache = options.cache !== false;
  const cachePath = resolve(options.cacheFile ?? join(dirname(configPath), "redteam-eval-cases-cache.json"));
  let cache = emptyEvalCaseCache();
  if (useCache) { try { cache = parseEvalCaseCache(deps.readText(cachePath)); } catch { /* no cache yet */ } }

  const result = await usage(() => generateDocCases({ chunks: exact.chunks, maxCases, variants, assertions, seed, ...(options.instructions ? { instructions: options.instructions } : {}), model, modelName: endpoint.model, cache }));
  if (useCache && result.cacheChanged) {
    try { deps.writeOutput(cachePath, serializeEvalCaseCache(result.cache)); } catch (error) { deps.err(`warning: could not write the cache ${cachePath} (${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 120)})`); }
  }
  for (const note of result.notes) deps.err(`note: ${stripControl(note)}`);
  deps.err(`generate-cases --from-docs: ${result.cases.length} case(s), written by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${result.stats.modelCalls} call(s), ${result.stats.cacheHits} from cache, ${result.stats.invalid} invalid, ${result.stats.refused} declined).`);
  if (!result.cases.length) { deps.err("No case was generated, so nothing was written."); return 1; }

  const body = renderDocCases(result.cases, format, endpoint.model);
  // The file must read back as a dataset with the same rows, exactly as `dataset:` will read it.
  const back = parseDatasetText(format, body);
  if (back.length !== result.cases.length || back.some((row, i) => row.vars["question"] !== result.cases[i]!.vars["question"] || row.expected !== result.cases[i]!.expected || (row.assertions?.length ?? 0) !== result.cases[i]!.assert.length))
    throw new Error("generate-cases --from-docs: the rendered rows did not read back as the same dataset rows");
  if (options.output) {
    const outPath = resolve(options.output);
    deps.writeOutput(outPath, body);
    deps.err(`Wrote ${result.cases.length} case(s) to ${outPath}. Use it with a case: { id: docs, dataset: ${options.output} }${assertions.length ? " (each row carries its own checks)" : ", assert: [...]"}`);
  } else deps.out(body);
  return 0;
}
