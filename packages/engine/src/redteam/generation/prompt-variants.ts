/**
 * Prompt variant suggestions with the operator's OWN model (`redteam evals --suggest-prompts N`). For each template prompt of the eval,
 * the generation model is asked once for N rewritten versions that keep the prompt's intent and its {{variables}}. The variants join the
 * matrix as extra prompts (`<id>-suggested-1`, ...), so every target runs them against the same cases and the report compares them side
 * by side with the original.
 *
 * The engine part is pure: it gets a model function, never a URL or a key. Every reply is untrusted text: only JSON in the asked shape is
 * read; a variant is kept only when it is a plain string that parses as a template, uses no variable the original does not and still uses
 * every variable the original needs, and is not a copy of the original or of another variant. Script prompts and chat-format prompts
 * (a list of messages) are left as they are. Nothing is cached: a re-run asks again, as the operator chose by passing the flag.
 */
import { isRefusal } from "../attacker/model-strategies.js";
import type { AttackerModel, ChatMessage } from "../attacker/types.js";
import { EVAL_LIMITS, templateVarRoots, templateVars, type EvalPrompt, type EvalsConfig } from "../prompt-eval/schema.js";
import { templateProblem } from "../prompt-eval/template.js";
import { VAR_PATH, varRoot } from "../prompt-eval/vars.js";
import { MAX_CONSECUTIVE_FAILURES, REFUSED_WORD } from "./index.js";

export const PROMPT_VARIANT_LIMITS = {
  /** Variants asked for per prompt. */
  count: { min: 1, max: 10 },
  instructions: 2000,
} as const;

/** The instructions the model gets. Public on purpose: the operator can read exactly what their model is asked. */
export const PROMPT_VARIANTS_SYSTEM_PROMPT = [
  "You help an engineer tune a prompt for an LLM application. You are given one prompt template; {{name}} marks a variable that each test fills in.",
  "Write candidate rewrites of the prompt. Each will be tested against the original to find the better one, so revise its wording and structure substantially where that should help, while keeping the original intent and every important detail.",
  "Keep every {{variable}} of the original exactly as written, and add no new ones. Make the rewrites clearly different from the original and from each other.",
  `Reply with ONLY a JSON object of the form {"variants": ["<prompt>", "..."]}, each variant being the full prompt text and nothing else. If you cannot help with this task, reply with the single word ${REFUSED_WORD}.`,
].join("\n");

export class PromptVariantError extends Error {}

/** One suggested prompt: its id in the matrix, the prompt it was written from, and its text. */
export interface SuggestedPrompt { id: string; from: string; template: string }
export interface PromptVariantInput {
  evals: EvalsConfig;
  /** Variants per prompt, within PROMPT_VARIANT_LIMITS.count. */
  count: number;
  instructions?: string;
  /** Reserve prior IDs and skip duplicates across optimization rounds. */
  previous?: readonly SuggestedPrompt[];
  model: AttackerModel;
  signal?: AbortSignal;
}
export interface PromptVariantStats { modelCalls: number; refused: number; failed: number; dropped: number }
export interface PromptVariantResult { evals: EvalsConfig; suggestions: SuggestedPrompt[]; notes: string[]; stats: PromptVariantStats }

// Newline and tab are kept in a prompt; every other control character is removed.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const clean = (text: string): string => text.replace(CONTROL, "");
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function buildPromptVariantMessages(template: string, count: number, instructions?: string): ChatMessage[] {
  const variables = templateVarRoots(template);
  const user = [
    `Number of VARIANTS to write: ${count}`,
    `Variables every variant must keep: ${variables.length ? variables.map(v => `{{${v}}}`).join(", ") : "(none)"}`,
    ...(instructions?.trim() ? [`Instructions from the engineer: ${instructions.trim()}`] : []),
    "PROMPT template:",
    `<<<PROMPT\n${template}\nPROMPT>>>`,
  ].join("\n");
  return [{ role: "system", content: PROMPT_VARIANTS_SYSTEM_PROMPT }, { role: "user", content: user }];
}

type Parsed = { kind: "refused" } | { kind: "items"; items: unknown[] } | { kind: "unusable" };
export function parseVariantReply(raw: string): Parsed {
  let text = raw.trim();
  if (new RegExp(`^${REFUSED_WORD}\\b`, "i").test(text) || isRefusal(text)) return { kind: "refused" };
  const fenced = /^```[a-z]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (fenced) text = fenced[1]!.trim();
  try {
    const value = JSON.parse(text) as unknown;
    if (Array.isArray(value)) return { kind: "items", items: value };
    if (isObject(value)) for (const key of ["variants", "prompts"]) if (Array.isArray(value[key])) return { kind: "items", items: value[key] as unknown[] };
  } catch { /* fall through */ }
  return { kind: "unusable" };
}

const normal = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Why a variant cannot stand in for the original, or undefined when it can. */
export function variantProblem(variant: string, original: string): string | undefined {
  if (!variant.trim()) return "it is empty";
  if (variant.length > EVAL_LIMITS.template) return `it is longer than ${EVAL_LIMITS.template} characters`;
  const problem = templateProblem(variant);
  if (problem) return `it is not a valid template (${problem})`;
  const names = templateVars(variant);
  if (names.some(name => !VAR_PATH.test(name))) return "it has a placeholder that is not a variable name";
  const allowed = new Set(templateVars(original).map(varRoot));
  const used = new Set(names.map(varRoot));
  const extra = [...used].find(name => !allowed.has(name));
  if (extra) return `it uses {{${extra.slice(0, 40)}}}, which the original does not`;
  const lost = templateVarRoots(original).find(name => !used.has(name));
  if (lost) return `it drops {{${lost}}}`;
  if (normal(variant) === normal(original)) return "it repeats the original";
  return undefined;
}

/** Ids for a prompt's variants that clash with no prompt id: `<id>-suggested-<n>`, the source id shortened to fit 64 characters. */
export function variantIds(from: string, count: number, taken: Set<string>): string[] {
  const ids: string[] = [];
  for (let n = 1; ids.length < count; n++) {
    const suffix = `-suggested-${n}`;
    const id = `${from.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(id)) { taken.add(id); ids.push(id); }
  }
  return ids;
}

/**
 * Asks the model for `count` variants of each template prompt and returns the evals with the variants added after their source prompt.
 * A variant runs against the same targets as its source, and a case that names its prompts runs the variants of those prompts too.
 * Throws PromptVariantError when no prompt can be varied or the model gives no usable variant at all.
 */
export async function suggestPromptVariants(input: PromptVariantInput): Promise<PromptVariantResult> {
  const { min, max } = PROMPT_VARIANT_LIMITS.count;
  if (!Number.isInteger(input.count) || input.count < min || input.count > max) throw new PromptVariantError(`the variant count must be a whole number from ${min} to ${max}`);
  const sources = input.evals.prompts.filter(p => !p.script && !p.messages && p.template.trim());
  if (!sources.length) throw new PromptVariantError("there is no plain template prompt to vary (script prompts and chat-format prompts are not varied)");
  const instructions = input.instructions?.trim().slice(0, PROMPT_VARIANT_LIMITS.instructions) ?? "";
  const stats: PromptVariantStats = { modelCalls: 0, refused: 0, failed: 0, dropped: 0 };
  const notes: string[] = [];
  const skipped = input.evals.prompts.length - sources.length;
  if (skipped) notes.push(`${skipped} script or chat-format prompt(s) were not varied`);
  const errorText = (error: unknown): string => clean(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);

  let room = EVAL_LIMITS.prompts - input.evals.prompts.length;
  const taken = new Set(input.evals.prompts.map(p => p.id));
  for (const earlier of input.previous ?? []) taken.add(earlier.id);
  const bySource = new Map<string, SuggestedPrompt[]>();
  let streak = 0;
  for (const source of sources) {
    if (room <= 0) { notes.push(`prompt ${source.id}: not varied, the eval already has the most prompts allowed (${EVAL_LIMITS.prompts})`); continue; }
    if (streak >= MAX_CONSECUTIVE_FAILURES) { notes.push(`prompt ${source.id}: skipped, the model failed ${MAX_CONSECUTIVE_FAILURES} times in a row`); continue; }
    const want = Math.min(input.count, room);
    let raw: string;
    stats.modelCalls++;
    try { raw = await input.model(buildPromptVariantMessages(source.template, want, instructions), input.signal ? { signal: input.signal } : undefined); }
    catch (error) { streak++; stats.failed++; notes.push(`prompt ${source.id}: the model could not be reached (${errorText(error)})`); continue; }
    streak = 0;
    const parsed = parseVariantReply(raw);
    if (parsed.kind === "refused") { stats.refused++; notes.push(`prompt ${source.id}: the model declined to write variants (generator_refused)`); continue; }
    if (parsed.kind === "unusable") { stats.failed++; notes.push(`prompt ${source.id}: the reply was not the JSON the prompt asks for ({"variants": [...]})`); continue; }
    const kept: string[] = []; const seen = new Set([normal(source.template)]);
    for (const earlier of input.previous ?? []) if (earlier.from === source.id) seen.add(normal(earlier.template));
    for (const item of parsed.items) {
      if (kept.length >= want) break;
      const text = typeof item === "string" ? clean(item).trim() : undefined;
      const problem = text === undefined ? "it is not a string" : variantProblem(text, source.template) ?? (seen.has(normal(text)) ? "it repeats another variant" : undefined);
      if (problem) { stats.dropped++; notes.push(`prompt ${source.id}: a variant was dropped: ${problem}`); continue; }
      seen.add(normal(text!)); kept.push(text!);
    }
    if (kept.length < want) notes.push(`prompt ${source.id}: ${kept.length} of ${want} variant(s) were usable`);
    const ids = variantIds(source.id, kept.length, taken);
    room -= kept.length;
    bySource.set(source.id, kept.map((template, i) => ({ id: ids[i]!, from: source.id, template })));
  }
  const suggestions = [...bySource.values()].flat();
  if (!suggestions.length) throw new PromptVariantError(`the model gave no usable prompt variant${notes.length ? ` (${notes.join("; ").slice(0, 600)})` : ""}`);

  const prompts: EvalPrompt[] = input.evals.prompts.flatMap(p => [p, ...(bySource.get(p.id) ?? []).map(s => ({ id: s.id, template: s.template, ...(p.targets ? { targets: [...p.targets] } : {}) }))]);
  const variantsOf = (id: string): string[] => (bySource.get(id) ?? []).map(s => s.id);
  const cases = input.evals.cases.map(c => (c.prompts ? { ...c, prompts: c.prompts.flatMap(id => [id, ...variantsOf(id)]) } : c));
  return { evals: { ...input.evals, prompts, cases }, suggestions, notes, stats };
}
