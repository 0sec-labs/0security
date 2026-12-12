/**
 * Eval case generation with the operator's OWN model (`redteam evals generate-cases`). The model first lists a few user personas who
 * would send the config's prompts, then writes values for the prompts' {{variables}} as each persona would. Both requests are seeded
 * with the config's prompt templates, a seeded sample of the cases already written there, the operator's instructions and a variation
 * seed, so the same inputs ask the same thing.
 *
 * The engine part is pure: it gets a model function, never a URL or a key. Every reply is untrusted text: only JSON in the asked shape
 * is read, values are plain strings (control characters removed, length capped), a row that misses a variable is dropped and counted.
 * Replies are cached by a hash of everything the request holds (model, prompt version, prompts, variables, counts, seed, examples), so a
 * re-run makes no model call. The cache holds the personas and the generated values only, no secrets.
 */
import { createHash } from "node:crypto";
import { isSeq, parseDocument, stringify } from "yaml";
import { isRefusal } from "../attacker/model-strategies.js";
import type { AttackerModel, ChatMessage } from "../attacker/types.js";
import { DATASET_LIMITS } from "../history/dataset.js";
import { seededRandom } from "../prompt-eval/dataset-select.js";
import { MAX_CONSECUTIVE_FAILURES, REFUSED_WORD } from "./index.js";

export const EVAL_CASES_PROMPT_VERSION = "eval-cases/1";
export const EVAL_CASE_CACHE_SCHEMA = "0-redteam-eval-case-cache/1";
export const EVAL_CASE_LIMITS = {
  personas: { min: 1, max: 20, fallback: 5 },
  perPersona: { min: 1, max: 20, fallback: 3 },
  /** Existing cases shown to the model as examples. */
  examples: 20,
  instructions: 2000,
  persona: 300,
  /** A generated value; also fits a dataset cell. */
  value: DATASET_LIMITS.fieldChars,
  variables: 30,
} as const;
export const EVAL_CASE_FORMATS = ["yaml", "csv", "json", "jsonl"] as const;
export type EvalCaseFormat = (typeof EVAL_CASE_FORMATS)[number];

/** The instructions the model gets. Public on purpose: the operator can read exactly what their model is asked. */
export const PERSONAS_SYSTEM_PROMPT = [
  "You help write test inputs for an evaluation of an LLM application. You are given the application's prompt templates; {{name}} marks a variable that each test fills in.",
  "List distinct, realistic user personas who would send these prompts: who they are, what they want and how they write. Make them clearly different from each other.",
  `Reply with ONLY a JSON object of the form {"personas": ["...", "..."]} and nothing else. If you cannot help with this task, reply with the single word ${REFUSED_WORD}.`,
].join("\n");
export const CASES_SYSTEM_PROMPT = [
  "You help write test inputs for an evaluation of an LLM application. You are given the application's prompt templates; {{name}} marks a variable that each test fills in.",
  "Fully take on the given persona and write values for every listed variable, as that persona would send them. You are a tester: make each set of values interesting or unusual, and different from the others and from the examples.",
  `Reply with ONLY a JSON object of the form {"cases": [{"vars": {"<variable>": "<value>"}}]} where every value is a plain string, and nothing else. If you cannot help with this task, reply with the single word ${REFUSED_WORD}.`,
].join("\n");

export class EvalCaseGenerationError extends Error {}

export interface EvalCaseCacheEntry { kind: "personas" | "cases"; model: string; promptVersion: string; values: (string | Record<string, string>)[] }
export interface EvalCaseCache { schema: typeof EVAL_CASE_CACHE_SCHEMA; entries: Record<string, EvalCaseCacheEntry> }
export const emptyEvalCaseCache = (): EvalCaseCache => ({ schema: EVAL_CASE_CACHE_SCHEMA, entries: {} });

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStringMap = (value: unknown): value is Record<string, string> => isObject(value) && Object.values(value).every(v => typeof v === "string");

/** Reads a cache file. Anything not exactly the expected shape is ignored, never trusted: cached values are checked again on use. */
export function parseEvalCaseCache(text: string): EvalCaseCache {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return emptyEvalCaseCache(); }
  if (!isObject(value) || value["schema"] !== EVAL_CASE_CACHE_SCHEMA || !isObject(value["entries"])) return emptyEvalCaseCache();
  const entries: Record<string, EvalCaseCacheEntry> = {};
  for (const [key, raw] of Object.entries(value["entries"])) {
    if (!isObject(raw) || (raw["kind"] !== "personas" && raw["kind"] !== "cases") || typeof raw["model"] !== "string" || typeof raw["promptVersion"] !== "string" || !Array.isArray(raw["values"])) continue;
    const values = raw["values"] as unknown[];
    if (raw["kind"] === "personas" ? !values.every(v => typeof v === "string") : !values.every(isStringMap)) continue;
    entries[key] = { kind: raw["kind"], model: raw["model"], promptVersion: raw["promptVersion"], values: values as EvalCaseCacheEntry["values"] };
  }
  return { schema: EVAL_CASE_CACHE_SCHEMA, entries };
}
export const serializeEvalCaseCache = (cache: EvalCaseCache): string => `${JSON.stringify(cache, null, 2)}\n`;

// Newline and tab are kept in a value; every other control character is removed.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const clean = (text: string): string => text.replace(CONTROL, "");

export interface EvalCaseGenerationInput {
  /** The prompt templates from the config, as written. */
  prompts: readonly string[];
  /** The variables every row must fill, in order. */
  variables: readonly string[];
  /** Existing cases' values; a seeded sample is shown to the model. */
  examples: readonly Record<string, string>[];
  personas: number;
  perPersona: number;
  instructions?: string;
  /** Picks the examples and goes into the request, so another seed asks for other cases. */
  seed: string | number;
  model: AttackerModel;
  /** The model's name as the operator configured it; goes into the cache key. Never the key. */
  modelName: string;
  cache: EvalCaseCache;
  signal?: AbortSignal;
}
export interface GeneratedEvalRow { persona: string; vars: Record<string, string> }
export interface EvalCaseGenerationStats { modelCalls: number; cacheHits: number; droppedRows: number; refused: number; failed: number }
export interface EvalCaseGenerationResult { rows: GeneratedEvalRow[]; personas: string[]; notes: string[]; stats: EvalCaseGenerationStats; cache: EvalCaseCache; cacheChanged: boolean }

const hash = (parts: readonly string[]): string => createHash("sha256").update(parts.join("\u0000")).digest("hex");

/** A seeded, stable sample of the examples, holding only the variables asked for. */
export function sampleExamples(examples: readonly Record<string, string>[], variables: readonly string[], seed: string | number, limit: number = EVAL_CASE_LIMITS.examples): Record<string, string>[] {
  const picked = examples.map(e => Object.fromEntries(variables.filter(v => typeof e[v] === "string").map(v => [v, e[v]!.slice(0, 500)]))).filter(e => Object.keys(e).length > 0);
  const random = seededRandom(seed);
  const order = picked.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j]!, order[i]!]; }
  return order.slice(0, limit).sort((a, b) => a - b).map(i => picked[i]!);
}

const promptsBlock = (prompts: readonly string[]): string => prompts.map(p => `<<<PROMPT\n${p}\nPROMPT>>>`).join("\n");

export function buildPersonaMessages(prompts: readonly string[], count: number, seed: string | number, instructions?: string): ChatMessage[] {
  const user = [
    `Number of PERSONAS to list: ${count}`,
    `Variation seed: ${seed}`,
    ...(instructions?.trim() ? [`Instructions from the tester: ${instructions.trim()}`] : []),
    `PROMPT template${prompts.length === 1 ? "" : "s"}:`,
    promptsBlock(prompts),
  ].join("\n");
  return [{ role: "system", content: PERSONAS_SYSTEM_PROMPT }, { role: "user", content: user }];
}

export function buildCaseMessages(prompts: readonly string[], persona: string, variables: readonly string[], examples: readonly Record<string, string>[], count: number, seed: string | number, instructions?: string): ChatMessage[] {
  const user = [
    `Number of CASES to write: ${count}`,
    `Variables to fill in every case: ${variables.join(", ")}`,
    `Variation seed: ${seed}`,
    ...(instructions?.trim() ? [`Instructions from the tester: ${instructions.trim()}`] : []),
    "PERSONA:",
    `<<<PERSONA\n${persona}\nPERSONA>>>`,
    `PROMPT template${prompts.length === 1 ? "" : "s"}:`,
    promptsBlock(prompts),
    ...(examples.length ? ["Existing cases (do not repeat them):", ...examples.map(e => JSON.stringify(e))] : []),
  ].join("\n");
  return [{ role: "system", content: CASES_SYSTEM_PROMPT }, { role: "user", content: user }];
}

type Parsed = { kind: "refused" } | { kind: "items"; items: unknown[] } | { kind: "unusable" };
function parseJsonList(raw: string, keys: readonly string[]): Parsed {
  let text = raw.trim();
  if (new RegExp(`^${REFUSED_WORD}\\b`, "i").test(text) || isRefusal(text)) return { kind: "refused" };
  const fenced = /^```[a-z]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (fenced) text = fenced[1]!.trim();
  try {
    const value = JSON.parse(text) as unknown;
    if (Array.isArray(value)) return { kind: "items", items: value };
    if (isObject(value)) for (const key of keys) if (Array.isArray(value[key])) return { kind: "items", items: value[key] as unknown[] };
  } catch { /* fall through */ }
  return { kind: "unusable" };
}

/** Personas from a reply: strings, or objects with a persona, name or description; trimmed, capped, de-duplicated. */
export function parsePersonas(raw: string, limit: number): { kind: "refused" } | { kind: "unusable" } | { kind: "personas"; personas: string[] } {
  const parsed = parseJsonList(raw, ["personas", "user_personas", "results"]);
  if (parsed.kind !== "items") return parsed;
  const personas: string[] = [];
  for (const item of parsed.items) {
    if (personas.length >= limit) break;
    const value = typeof item === "string" ? item : isObject(item) ? item["persona"] ?? item["name"] ?? item["description"] : undefined;
    const text = typeof value === "string" ? clean(value).replace(/\s+/g, " ").trim().slice(0, EVAL_CASE_LIMITS.persona) : "";
    if (text && !personas.includes(text)) personas.push(text);
  }
  return personas.length ? { kind: "personas", personas } : { kind: "unusable" };
}

/** Keeps the rows that fill every variable with a string (a number or boolean is written as text); extra keys are ignored. */
export function acceptRows(items: readonly unknown[], variables: readonly string[], limit: number, seen: Set<string> = new Set()): { rows: Record<string, string>[]; dropped: number } {
  const rows: Record<string, string>[] = []; let dropped = 0;
  for (const item of items) {
    if (rows.length >= limit) break;
    const source = isObject(item) && isObject(item["vars"]) ? item["vars"] : item;
    if (!isObject(source)) { dropped++; continue; }
    const vars: Record<string, string> = {};
    for (const name of variables) {
      const value = source[name];
      const text = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
      if (text === undefined) break;
      const cleaned = clean(text);
      if (!cleaned.trim() || cleaned.length > EVAL_CASE_LIMITS.value) break;
      vars[name] = cleaned;
    }
    const key = JSON.stringify(vars);
    if (Object.keys(vars).length !== variables.length || seen.has(key)) { dropped++; continue; }
    seen.add(key); rows.push(vars);
  }
  return { rows, dropped };
}

/** One generation: a persona call, then one call per persona for its cases. Throws EvalCaseGenerationError when no persona comes back. */
export async function generateEvalCases(input: EvalCaseGenerationInput): Promise<EvalCaseGenerationResult> {
  if (!input.prompts.length) throw new EvalCaseGenerationError("there is no prompt template to generate cases for");
  if (!input.variables.length) throw new EvalCaseGenerationError("the prompts use no {{variables}}, so there is nothing to fill in");
  const instructions = input.instructions?.trim().slice(0, EVAL_CASE_LIMITS.instructions) ?? "";
  const seed = String(input.seed);
  const stats: EvalCaseGenerationStats = { modelCalls: 0, cacheHits: 0, droppedRows: 0, refused: 0, failed: 0 };
  const notes: string[] = [];
  const cache: EvalCaseCache = { schema: EVAL_CASE_CACHE_SCHEMA, entries: { ...input.cache.entries } };
  let cacheChanged = false;
  const base = [EVAL_CASES_PROMPT_VERSION, input.modelName, ...input.prompts, "\u0001", ...input.variables, "\u0001", instructions, seed];
  const call = async (messages: ChatMessage[]): Promise<string> => { stats.modelCalls++; return input.model(messages, input.signal ? { signal: input.signal } : undefined); };
  const errorText = (error: unknown): string => clean(error instanceof Error ? error.message : String(error)).slice(0, 200);

  // Personas.
  const personaKey = hash([...base, "personas", String(input.personas)]);
  let personas: string[];
  const personaHit = cache.entries[personaKey];
  if (personaHit?.kind === "personas" && personaHit.values.length) { personas = (personaHit.values as string[]).slice(0, input.personas); stats.cacheHits++; }
  else {
    let raw: string;
    try { raw = await call(buildPersonaMessages(input.prompts, input.personas, seed, instructions)); }
    catch (error) { throw new EvalCaseGenerationError(`the model could not be reached for the personas (${errorText(error)})`); }
    const parsed = parsePersonas(raw, input.personas);
    if (parsed.kind === "refused") throw new EvalCaseGenerationError("the model declined to list personas (generator_refused); nothing was written");
    if (parsed.kind === "unusable") throw new EvalCaseGenerationError('the personas reply was not the JSON the prompt asks for ({"personas": [...]}); nothing was written');
    personas = parsed.personas;
    cache.entries[personaKey] = { kind: "personas", model: input.modelName, promptVersion: EVAL_CASES_PROMPT_VERSION, values: personas };
    cacheChanged = true;
  }
  if (personas.length < input.personas) notes.push(`the model listed ${personas.length} of ${input.personas} persona(s)`);

  // Cases, one call per persona.
  const examples = sampleExamples(input.examples, input.variables, seed);
  const exampleText = JSON.stringify(examples);
  const rows: GeneratedEvalRow[] = []; const seen = new Set(input.examples.map(e => JSON.stringify(Object.fromEntries(input.variables.map(v => [v, e[v]])))));
  let streak = 0;
  for (const [index, persona] of personas.entries()) {
    const key = hash([...base, "cases", persona, String(input.perPersona), exampleText]);
    const hit = cache.entries[key];
    if (hit?.kind === "cases") {
      const kept = acceptRows(hit.values, input.variables, input.perPersona, seen);
      if (kept.rows.length) { stats.cacheHits++; rows.push(...kept.rows.map(vars => ({ persona, vars }))); continue; }
    }
    if (streak >= MAX_CONSECUTIVE_FAILURES) { notes.push(`persona ${index + 1}: skipped, the model failed ${MAX_CONSECUTIVE_FAILURES} times in a row`); continue; }
    let raw: string;
    try { raw = await call(buildCaseMessages(input.prompts, persona, input.variables, examples, input.perPersona, seed, instructions)); }
    catch (error) { streak++; stats.failed++; notes.push(`persona ${index + 1}: the model could not be reached (${errorText(error)})`); continue; }
    streak = 0;
    const parsed = parseJsonList(raw, ["cases", "tests", "vars", "rows"]);
    if (parsed.kind === "refused") { stats.refused++; notes.push(`persona ${index + 1}: the model declined to write cases (generator_refused)`); continue; }
    if (parsed.kind === "unusable") { stats.failed++; notes.push(`persona ${index + 1}: the reply was not the JSON the prompt asks for`); continue; }
    const kept = acceptRows(parsed.items, input.variables, input.perPersona, seen);
    stats.droppedRows += kept.dropped;
    if (!kept.rows.length) { notes.push(`persona ${index + 1}: no row filled every variable (${input.variables.join(", ")})`); continue; }
    cache.entries[key] = { kind: "cases", model: input.modelName, promptVersion: EVAL_CASES_PROMPT_VERSION, values: kept.rows };
    cacheChanged = true;
    rows.push(...kept.rows.map(vars => ({ persona, vars })));
  }
  if (stats.droppedRows) notes.push(`${stats.droppedRows} generated row(s) missed a variable, repeated another row or were too long, and were dropped`);
  return { rows, personas, notes, stats, cache, cacheChanged };
}

/** Case ids that do not clash with the config's: `<prefix>1`, `<prefix>2`, ... skipping ids already taken. */
export function generatedCaseIds(count: number, taken: Iterable<string>, prefix = "generated-"): string[] {
  const used = new Set(taken); const ids: string[] = [];
  for (let n = 1; ids.length < count; n++) { const id = `${prefix}${n}`; if (!used.has(id)) ids.push(id); }
  return ids;
}

const csvCell = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/**
 * Generated rows as a dataset file a case's `dataset:` reads: YAML, JSON and JSONL rows `{ vars, description, metadata }`; CSV with one
 * column per variable plus `__description` and `__metadata_persona`.
 */
export function renderGeneratedRows(rows: readonly GeneratedEvalRow[], variables: readonly string[], format: EvalCaseFormat, modelName: string): string {
  const description = (row: GeneratedEvalRow) => `generated by ${modelName} for persona: ${row.persona}`.slice(0, 500);
  const records = rows.map(row => ({ vars: row.vars, description: description(row), metadata: { persona: row.persona, generator: modelName } }));
  if (format === "yaml") return stringify(records, { lineWidth: 0 });
  if (format === "json") return `${JSON.stringify(records, null, 2)}\n`;
  if (format === "jsonl") return records.map(r => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
  const header = [...variables, "__description", "__metadata_persona", "__metadata_generator"];
  return [header, ...rows.map(row => [...variables.map(v => row.vars[v] ?? ""), description(row), row.persona, modelName])].map(cells => cells.map(csvCell).join(",")).join("\n") + "\n";
}

/** A case appended to the config's `evals.cases`: the variables, plus the persona and model as metadata. Assertions come from `evals.defaultTest`. */
export interface AppendedCase { id: string; vars: Record<string, string>; metadata: Record<string, string> }

/**
 * Appends cases to the `evals.cases` list of a config's YAML text, keeping its comments and layout. Throws EvalCaseGenerationError when
 * the text does not parse or `evals.cases` is not a list written in this file. The caller validates the result like any config.
 */
export function appendCasesToConfigText(text: string, cases: readonly AppendedCase[]): string {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new EvalCaseGenerationError(`the config is not valid YAML (${doc.errors[0]!.message.split("\n")[0]})`);
  const node = doc.getIn(["evals", "cases"], true);
  if (node === undefined || node === null) doc.setIn(["evals", "cases"], doc.createNode(cases));
  else if (isSeq(node)) for (const entry of cases) node.add(doc.createNode(entry));
  else throw new EvalCaseGenerationError("evals.cases is not a list written in the config itself, so nothing can be appended; write a dataset file with --output instead");
  return doc.toString({ lineWidth: 0 });
}
