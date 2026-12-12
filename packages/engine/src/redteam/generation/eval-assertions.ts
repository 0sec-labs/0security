/**
 * Assertion drafting with the operator's OWN model (`redteam evals generate-assertions`). The model reads the config's prompt templates,
 * a seeded sample of the existing cases and the assertions already written, and proposes new checks every reply should pass:
 * deterministic ones (contains, regex, is-json, ...) and rubric ones (`g-eval` with plain-language criteria).
 *
 * The engine part is pure: it gets a model function, never a URL or a key. The reply is untrusted text: only JSON in the asked shape is
 * read, only the listed assertion types are kept (never `script`, which would run code), keys a type does not take are left out, and every
 * draft goes through the same validation as a hand-written assertion (validate.ts), so a ReDoS-prone regex or a bad schema is dropped
 * and counted. Drafts that repeat an existing assertion or each other are dropped too.
 */
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, isSeq, parseDocument, stringify, type Pair, type YAMLMap } from "yaml";
import { isRefusal } from "../attacker/model-strategies.js";
import type { AttackerModel, ChatMessage } from "../attacker/types.js";
import { assertionKeys, checkAssertion } from "../prompt-eval/assertions/validate.js";
import { splitType, type EvalAssertion } from "../prompt-eval/assertions/types.js";
import { sampleExamples } from "./eval-cases.js";
import { REFUSED_WORD } from "./index.js";

export const ASSERTION_DRAFT_LIMITS = {
  count: { min: 1, max: 20, fallback: 5 },
  instructions: 2000,
  /** Existing cases shown to the model as examples. */
  examples: 10,
  /** Existing assertions shown so the model does not repeat them. */
  existing: 30,
} as const;

/** Checks decided by the reply text alone, offline. */
export const DETERMINISTIC_DRAFT_TYPES = [
  "contains", "icontains", "not-contains", "not-icontains", "contains-any", "contains-all", "starts-with",
  "regex", "not-regex", "is-json", "contains-json", "max-length", "word-count", "not-refusal",
] as const;
/** Rubric checks: plain-language criteria graded by the judge model at eval time. */
export const RUBRIC_DRAFT_TYPES = ["g-eval"] as const;
export const ASSERTION_DRAFT_KINDS = ["both", "deterministic", "rubric"] as const;
export type AssertionDraftKind = (typeof ASSERTION_DRAFT_KINDS)[number];

export const draftTypesFor = (kind: AssertionDraftKind): readonly string[] =>
  kind === "deterministic" ? DETERMINISTIC_DRAFT_TYPES : kind === "rubric" ? RUBRIC_DRAFT_TYPES : [...DETERMINISTIC_DRAFT_TYPES, ...RUBRIC_DRAFT_TYPES];

/** The instructions the model gets. Public on purpose: the operator can read exactly what their model is asked. */
export const ASSERTIONS_SYSTEM_PROMPT = [
  "You help write checks for an evaluation of an LLM application. You are given the application's prompt templates ({{name}} marks a variable each test fills in), some example test inputs and the checks that already exist.",
  "Propose NEW checks that every good reply to these prompts should pass, whatever the variables hold. Prefer checks that catch real mistakes: a required format, a phrase that must or must not appear, a length bound, a quality criterion. Do not repeat an existing check, and do not write checks that depend on one specific test input.",
  "Each check is a JSON object with a \"type\" and that type's fields:",
  '- contains, icontains, not-contains, not-icontains, starts-with: {"value": "<text>"}; contains-any, contains-all: {"values": ["<text>", ...]}',
  '- regex, not-regex: {"pattern": "<JavaScript regex without look-around or back references>", "flags": "i"}',
  '- is-json, contains-json: optional {"schema": {<JSON Schema with type, properties, required, items, enum>}}',
  '- max-length: {"value": <characters>}; word-count: {"min": <n>, "max": <n>}; not-refusal: {} (the reply must not refuse)',
  '- g-eval: {"criteria": "<one plain-language quality criterion, at most 1000 characters>", "steps": ["<optional evaluation step>", ...]}',
  `Reply with ONLY a JSON object of the form {"assertions": [{"type": "...", ...}]} and nothing else. If you cannot help with this task, reply with the single word ${REFUSED_WORD}.`,
].join("\n");

export class EvalAssertionDraftError extends Error {}

export interface AssertionDraftInput {
  /** The prompt templates from the config, as written. */
  prompts: readonly string[];
  /** Existing cases' values; a seeded sample is shown to the model. */
  examples: readonly Record<string, string>[];
  /** Assertions already in the config; shown to the model and never drafted again. */
  existing: readonly unknown[];
  count: number;
  kind: AssertionDraftKind;
  instructions?: string;
  /** Picks the examples and goes into the request, so another seed asks for other checks. */
  seed: string | number;
  model: AttackerModel;
  signal?: AbortSignal;
}
export interface AssertionDraftResult { assertions: EvalAssertion[]; notes: string[]; stats: { proposed: number; dropped: number } }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// Newline and tab are kept; every other control character is removed.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const clean = (value: unknown): unknown => typeof value === "string" ? value.replace(CONTROL, "") : Array.isArray(value) ? value.map(clean) : value;
const oneLine = (text: string, max = 160): string => text.replace(/\s+/g, " ").trim().slice(0, max);

/** The same JSON for the same assertion whatever its key order, so repeats are found. */
export function canonicalAssertion(value: unknown): string {
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(value));
}

const promptsBlock = (prompts: readonly string[]): string => prompts.map(p => `<<<PROMPT\n${p}\nPROMPT>>>`).join("\n");

export function buildAssertionMessages(input: Pick<AssertionDraftInput, "prompts" | "count" | "kind" | "seed" | "instructions"> & { examples: readonly Record<string, string>[]; existing: readonly unknown[] }): ChatMessage[] {
  const types = draftTypesFor(input.kind);
  const user = [
    `Number of CHECKS to propose: ${input.count}`,
    `Allowed check types: ${types.join(", ")}`,
    `Variation seed: ${input.seed}`,
    ...(input.instructions?.trim() ? [`Instructions from the tester: ${input.instructions.trim()}`] : []),
    `PROMPT template${input.prompts.length === 1 ? "" : "s"}:`,
    promptsBlock(input.prompts),
    ...(input.examples.length ? ["Example test inputs:", ...input.examples.map(e => JSON.stringify(e))] : []),
    ...(input.existing.length ? ["Existing checks (do not repeat them):", ...input.existing.map(a => JSON.stringify(a))] : []),
  ].join("\n");
  return [{ role: "system", content: ASSERTIONS_SYSTEM_PROMPT }, { role: "user", content: user }];
}

type Parsed = { kind: "refused" } | { kind: "items"; items: unknown[] } | { kind: "unusable" };
export function parseAssertionReply(raw: string): Parsed {
  let text = raw.trim();
  if (new RegExp(`^${REFUSED_WORD}\\b`, "i").test(text) || isRefusal(text)) return { kind: "refused" };
  const fenced = /^```[a-z]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (fenced) text = fenced[1]!.trim();
  try {
    const value = JSON.parse(text) as unknown;
    if (Array.isArray(value)) return { kind: "items", items: value };
    if (isObject(value)) for (const key of ["assertions", "assert", "checks"]) if (Array.isArray(value[key])) return { kind: "items", items: value[key] as unknown[] };
  } catch { /* fall through */ }
  return { kind: "unusable" };
}

/**
 * Keeps the drafts that are an allowed type and pass validation, without repeats. Keys the type does not take (a model's "reason" or
 * "description") are left out; so are `metric` and `transform`, which are the operator's to choose. Each dropped draft gets a note.
 */
export function acceptDraftedAssertions(items: readonly unknown[], allowed: readonly string[], limit: number, existing: readonly unknown[] = []): { assertions: EvalAssertion[]; notes: string[]; dropped: number } {
  const seen = new Set(existing.map(canonicalAssertion));
  const assertions: EvalAssertion[] = []; const notes: string[] = []; let dropped = 0;
  for (const [index, item] of items.entries()) {
    if (assertions.length >= limit) break;
    const source = isObject(item) && isObject(item["assert"]) ? item["assert"] : item;
    const type = isObject(source) ? source["type"] : undefined;
    const split = typeof type === "string" ? splitType(type) : undefined;
    if (!isObject(source) || typeof type !== "string" || !split || !allowed.includes(type)) {
      dropped++; notes.push(`draft ${index + 1}: type ${typeof type === "string" ? `'${oneLine(type, 40)}'` : "(missing)"} is not one of the drafted types`); continue;
    }
    const keep = assertionKeys(split.base).filter(key => key !== "metric" && key !== "transform");
    const picked = Object.fromEntries(Object.entries(source).filter(([key]) => keep.includes(key)).map(([key, value]) => [key, key === "schema" ? value : clean(value)]));
    const { assertion, problems } = checkAssertion(picked, `draft ${index + 1}`);
    if (!assertion) { dropped++; notes.push(`${oneLine(problems[0]!)} (dropped)`); continue; }
    const key = canonicalAssertion(assertion);
    if (seen.has(key)) { dropped++; notes.push(`draft ${index + 1}: repeats an existing check (dropped)`); continue; }
    seen.add(key); assertions.push(assertion);
  }
  return { assertions, notes, dropped };
}

/** One request to the operator's model. Throws EvalAssertionDraftError when the model is unreachable, declines, or replies off-format. */
export async function draftEvalAssertions(input: AssertionDraftInput): Promise<AssertionDraftResult> {
  if (!input.prompts.length) throw new EvalAssertionDraftError("there is no prompt template to draft checks for");
  const instructions = input.instructions?.trim().slice(0, ASSERTION_DRAFT_LIMITS.instructions) ?? "";
  const seed = String(input.seed);
  const variables = [...new Set(input.examples.flatMap(e => Object.keys(e)))];
  const examples = sampleExamples(input.examples, variables, seed, ASSERTION_DRAFT_LIMITS.examples);
  const existing = input.existing.slice(0, ASSERTION_DRAFT_LIMITS.existing);
  const messages = buildAssertionMessages({ prompts: input.prompts, count: input.count, kind: input.kind, seed, ...(instructions ? { instructions } : {}), examples, existing });
  let raw: string;
  try { raw = await input.model(messages, input.signal ? { signal: input.signal } : undefined); }
  catch (error) { throw new EvalAssertionDraftError(`the model could not be reached (${oneLine(String(clean(error instanceof Error ? error.message : String(error))), 200)})`); }
  const parsed = parseAssertionReply(raw);
  if (parsed.kind === "refused") throw new EvalAssertionDraftError("the model declined to draft checks (generator_refused); nothing was written");
  if (parsed.kind === "unusable") throw new EvalAssertionDraftError('the reply was not the JSON the prompt asks for ({"assertions": [...]}); nothing was written');
  const kept = acceptDraftedAssertions(parsed.items, draftTypesFor(input.kind), input.count, input.existing);
  const notes = [...kept.notes];
  if (kept.assertions.length < input.count) notes.push(`${kept.assertions.length} of ${input.count} requested check(s) were usable`);
  return { assertions: kept.assertions, notes, stats: { proposed: parsed.items.length, dropped: kept.dropped } };
}

/** The assertions written in `evals.defaultTest.assert` of a config's YAML text (as written, before templates are expanded). */
export function defaultAssertionsInConfigText(text: string): unknown[] {
  const doc = parseDocument(text);
  if (doc.errors.length) return [];
  const node = doc.getIn(["evals", "defaultTest", "assert"], true);
  return isSeq(node) ? (node.toJSON() as unknown[]) : [];
}

type YamlMap = YAMLMap<unknown, unknown>;
const keyNamed = (map: YamlMap, name: string): Pair<unknown, unknown> | undefined => map.items.find(pair => isScalar(pair.key) && pair.key.value === name);
const columnOf = (text: string, offset: number): number => offset - (text.lastIndexOf("\n", offset - 1) + 1);
const afterLine = (text: string, offset: number): number => { const end = text.indexOf("\n", offset); return end < 0 ? text.length : end + 1; };
const block = (value: unknown, indent: number): string => stringify(value, { lineWidth: 0 }).split("\n").filter(line => line !== "").map(line => `${" ".repeat(indent)}${line}\n`).join("");

/**
 * The same change as the document rewrite, made by inserting lines into the original text, so the rest of the file stays byte for byte
 * (the YAML printer would re-space flow mappings and comments). Undefined when the layout is not a plain block layout it understands.
 */
function spliceDefaultAssertions(written: string, root: unknown, evals: YamlMap, assertions: readonly EvalAssertion[]): string | undefined {
  // Offsets stay the same; the newline only makes "after the last line" a line of its own.
  const text = written.endsWith("\n") ? written : `${written}\n`;
  const at = (offset: number, insert: string): string => `${text.slice(0, offset)}${insert}${text.slice(offset)}`;
  const evalsKey = isMap(root) ? keyNamed(root as YamlMap, "evals")?.key : undefined;
  if (evals.flow || !evals.items.length || !isScalar(evalsKey) || !evalsKey.range) return undefined;
  const first = evals.items[0]!.key;
  if (!isScalar(first) || !first.range) return undefined;
  const childIndent = columnOf(text, first.range[0]);
  const defaultsPair = keyNamed(evals, "defaultTest");
  const defaults = defaultsPair?.value;
  const defaultsKey = defaultsPair && isScalar(defaultsPair.key) && defaultsPair.key.range ? defaultsPair.key.range : undefined;
  if (defaultsPair && !defaultsKey) return undefined;
  if (!defaultsPair || defaults === null || (isScalar(defaults) && defaults.value === null)) {
    if (defaultsKey) {
      return at(afterLine(text, defaultsKey[1]), `${" ".repeat(childIndent + 2)}assert:\n${block(assertions, childIndent + 4)}`);
    }
    // First under evals:, so a comment above the first key stays with it.
    return at(afterLine(text, evalsKey.range[1]), `${" ".repeat(childIndent)}defaultTest:\n${block({ assert: assertions }, childIndent + 2)}`);
  }
  if (!isMap(defaults) || defaults.flow || !defaults.items.length) return undefined;
  const firstDefault = defaults.items[0]!.key;
  if (!isScalar(firstDefault) || !firstDefault.range) return undefined;
  const defaultIndent = columnOf(text, firstDefault.range[0]);
  const assertPair = keyNamed(defaults, "assert");
  if (!assertPair) return at(afterLine(text, defaultsKey![1]), `${" ".repeat(defaultIndent)}assert:\n${block(assertions, defaultIndent + 2)}`);
  const list = assertPair.value;
  if (!isSeq(list) || list.flow || !list.items.length) return undefined;
  const last = list.items[list.items.length - 1] as { range?: [number, number, number] } | undefined;
  const firstItem = list.items[0] as { range?: [number, number, number] } | undefined;
  if (!last?.range || !firstItem?.range) return undefined;
  // The column of the first item's value, minus the "- " in front of it.
  const dash = text.lastIndexOf("-", firstItem.range[0] - 1), dashIndent = columnOf(text, dash);
  if (dash < 0 || text.slice(dash - dashIndent, dash).trim() !== "") return undefined;
  return at(afterLine(text, Math.max(last.range[1] - 1, 0)), block(assertions, dashIndent));
}

/**
 * Appends assertions to `evals.defaultTest.assert` in a config's YAML text, so they apply to every case. Lines are inserted into the
 * text as written when that gives the same document; otherwise the document is rewritten, keeping comments. Throws
 * EvalAssertionDraftError when the text does not parse or the place is not written in this file. The caller validates the result like
 * any config.
 */
export function appendDefaultAssertionsToConfigText(text: string, assertions: readonly EvalAssertion[]): string {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new EvalAssertionDraftError(`the config is not valid YAML (${doc.errors[0]!.message.split("\n")[0]})`);
  const evals = doc.get("evals", true);
  if (!isMap(evals)) throw new EvalAssertionDraftError("evals: is not a mapping written in the config itself, so nothing can be added");
  const spliced = spliceDefaultAssertions(text, doc.contents, evals, assertions);
  const defaults = evals.get("defaultTest", true);
  const empty = (value: unknown): boolean => value === undefined || value === null || (isScalar(value) && value.value === null);
  if (empty(defaults)) evals.set("defaultTest", doc.createNode({ assert: assertions }));
  else if (!isMap(defaults)) throw new EvalAssertionDraftError("evals.defaultTest is not a mapping written in the config itself, so nothing can be added");
  else {
    const node = defaults.get("assert", true);
    if (empty(node)) defaults.set("assert", doc.createNode(assertions));
    else if (isSeq(node)) for (const entry of assertions) node.add(doc.createNode(entry));
    else throw new EvalAssertionDraftError("evals.defaultTest.assert is not a list written in the config itself, so nothing can be added");
  }
  const rewritten = doc.toString({ lineWidth: 0 });
  if (spliced !== undefined) {
    const check = parseDocument(spliced);
    if (!check.errors.length && isDeepStrictEqual(check.toJS(), parseDocument(rewritten).toJS())) return spliced;
  }
  return rewritten;
}
