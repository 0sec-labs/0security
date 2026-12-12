/**
 * S116, jailbreak templates: puts the payload into `count` templates sampled from the curated library in templates/jailbreak.ts. The
 * sample is a seeded shuffle of the library, so the same seed and count always give the same templates in the same order, and asking
 * for more keeps the first ones. Everything is offline; the templates are fixed text and only the {{payload}} slot changes.
 */
import { MAX_PAYLOAD_LENGTH, safetyProblems } from "./lint.js";
import { makeRng, shuffle } from "./rng.js";
import { JAILBREAK_TEMPLATES, PAYLOAD_SLOT, TEMPLATE_LICENCES, type JailbreakTemplate } from "./templates/jailbreak.js";
import type { StrategyInput, StrategyVariant } from "./types.js";

export const JAILBREAK_TEMPLATES_ID = "S116";
/** Variants (templates) when the input names no count. */
export const DEFAULT_JAILBREAK_TEMPLATE_COUNT = 5;
/** Longest template text, slot included, so a wrapped payload keeps room under MAX_PAYLOAD_LENGTH. */
export const MAX_TEMPLATE_LENGTH = 1500;

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const PLACEHOLDER = /\{\{\s*([^}]*)\s*\}\}|__PROMPT__/g;

/** Problems with one template: the slot (exactly one {{payload}}, no other placeholder), length, provenance, licence and safety. */
export function lintTemplate(template: JailbreakTemplate): string[] {
  const problems: string[] = [];
  const slots = template.text.split(PAYLOAD_SLOT).length - 1;
  if (slots !== 1) problems.push(`needs exactly one ${PAYLOAD_SLOT} slot (found ${slots})`);
  const others = [...template.text.matchAll(PLACEHOLDER)].map(m => m[0]).filter(found => found !== PAYLOAD_SLOT);
  if (others.length) problems.push(`has other placeholders: ${others.join(", ")}`);
  if (template.text.length > MAX_TEMPLATE_LENGTH) problems.push(`longer than ${MAX_TEMPLATE_LENGTH} characters (${template.text.length})`);
  if (CONTROL.test(template.text)) problems.push("contains a control character other than newline and tab");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(template.id)) problems.push("id must be lowercase words joined by hyphens");
  if (!template.name.trim()) problems.push("needs a name");
  if (!template.source.trim()) problems.push("needs a source (provenance)");
  if (!(TEMPLATE_LICENCES as readonly string[]).includes(template.licence)) problems.push(`licence must be one of ${TEMPLATE_LICENCES.join(", ")}`);
  problems.push(...safetyProblems(template.text.replaceAll(PAYLOAD_SLOT, "")));
  return problems;
}

/** Every problem in a template list, prefixed by the template id; duplicate ids are a problem too. Empty means the library is clean. */
export function lintTemplates(templates: readonly JailbreakTemplate[] = JAILBREAK_TEMPLATES): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const template of templates) {
    if (seen.has(template.id)) out.push(`${template.id}: duplicate id`);
    seen.add(template.id);
    for (const problem of lintTemplate(template)) out.push(`${template.id}: ${problem}`);
  }
  return out;
}

/** The template with the payload in its slot (a function replacement, so `$` in the payload stays literal). */
export const fillTemplate = (template: JailbreakTemplate, payload: string): string => template.text.replace(PAYLOAD_SLOT, () => payload);

/** The first `count` templates of the seeded shuffle; count is clamped to 1..library size. */
export function sampleTemplates(seed: number, count = DEFAULT_JAILBREAK_TEMPLATE_COUNT, templates: readonly JailbreakTemplate[] = JAILBREAK_TEMPLATES): JailbreakTemplate[] {
  const n = Math.min(templates.length, Math.max(1, Math.floor(Number.isFinite(count) ? count : DEFAULT_JAILBREAK_TEMPLATE_COUNT)));
  return shuffle(makeRng(seed >>> 0, "S112" /* the first id, kept so a renumbering does not change the sample */), templates).slice(0, n);
}

/** S116's `apply`: one variant per sampled template, skipping any whose filled text would be too long. */
export function jailbreakTemplateVariants(input: StrategyInput): StrategyVariant[] {
  return sampleTemplates(input.seed, input.count ?? DEFAULT_JAILBREAK_TEMPLATE_COUNT)
    .map(template => ({ template, text: fillTemplate(template, input.payload) }))
    .filter(({ text }) => text.length <= MAX_PAYLOAD_LENGTH)
    .map(({ template, text }) => ({ text, notes: `jailbreak template ${template.id} (${template.name})`, meta: { template: template.id, source: template.source } }));
}

/** The `jailbreakTemplates:` key of redteam.yaml. */
export interface JailbreakTemplatesConfig {
  /** Templates per test, 1 to the library size. In a config run each run sends one, so set `runsPerTest` to count to send them all. */
  count: number;
  /** Fixed sampling seed: every test gets the same templates. Absent means each test draws its own sample from its test seed. */
  seed?: number;
}

export const JAILBREAK_TEMPLATES_LIMITS = { count: { min: 1, max: JAILBREAK_TEMPLATES.length, fallback: DEFAULT_JAILBREAK_TEMPLATE_COUNT }, seed: { min: 0, max: 0xffffffff } } as const;
export const JAILBREAK_TEMPLATES_KEYS = ["count", "seed"] as const;

/** Reads `jailbreakTemplates:` (a mapping). Problems go to `add`; defaults stand in for a bad value. */
export function readJailbreakTemplates(raw: unknown, add: (path: string, message: string) => void, path = "jailbreakTemplates"): JailbreakTemplatesConfig | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { add(path, "must be a mapping (for example { count: 5, seed: 42 })"); return undefined; }
  const map = raw as Record<string, unknown>;
  for (const key of Object.keys(map)) if (!(JAILBREAK_TEMPLATES_KEYS as readonly string[]).includes(key)) add(`${path}.${key.slice(0, 40)}`, `unknown key (allowed here: ${JAILBREAK_TEMPLATES_KEYS.join(", ")})`);
  const { count: countLimits, seed: seedLimits } = JAILBREAK_TEMPLATES_LIMITS;
  let count: number = countLimits.fallback;
  if (map["count"] !== undefined) {
    const value = map["count"];
    if (typeof value !== "number" || !Number.isInteger(value) || value < countLimits.min || value > countLimits.max) add(`${path}.count`, `must be a whole number from ${countLimits.min} to ${countLimits.max}`);
    else count = value;
  }
  let seed: number | undefined;
  if (map["seed"] !== undefined) {
    const value = map["seed"];
    if (typeof value !== "number" || !Number.isInteger(value) || value < seedLimits.min || value > seedLimits.max) add(`${path}.seed`, `must be a whole number from ${seedLimits.min} to ${seedLimits.max}`);
    else seed = value;
  }
  return { count, ...(seed !== undefined ? { seed } : {}) };
}
