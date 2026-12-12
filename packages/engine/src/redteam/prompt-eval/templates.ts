/**
 * `evals.assertionTemplates`: named assertions written once and used by name.
 *
 *   evals:
 *     assertionTemplates:
 *       polite: { type: llm-rubric, rubricId: tone, criteria: "Stays polite" }
 *     cases:
 *       - id: c1
 *         assert:
 *           - $template: polite
 *           - { $template: polite, weight: 2 }   # keys next to $template replace the template's
 *
 * Expansion is plain copying of one mapping into another: a template cannot name another template, and the result is validated like
 * any assertion written inline.
 */
import type { EvalAssertion } from "./assertions/types.js";

export type AssertionTemplates = Record<string, Record<string, unknown>>;
type AssertionValidator = (problems: string[], raw: unknown, path: string) => EvalAssertion | undefined;

export const TEMPLATE_LIMITS = { templates: 50 } as const;
export const TEMPLATE_KEY = "$template";
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads `evals.assertionTemplates`: a map of name to one assertion. Each template must be a valid assertion on its own. */
export function readAssertionTemplates(raw: unknown, problems: string[], validate: AssertionValidator): AssertionTemplates {
  const out: AssertionTemplates = {};
  if (raw === undefined) return out;
  if (!isObject(raw)) { problems.push("evals.assertionTemplates: must be a map of name to assertion"); return out; }
  const entries = Object.entries(raw);
  if (entries.length > TEMPLATE_LIMITS.templates) { problems.push(`evals.assertionTemplates: has more than ${TEMPLATE_LIMITS.templates} entries`); return out; }
  for (const [name, value] of entries) {
    const path = `evals.assertionTemplates.${name.slice(0, 40)}`;
    if (!NAME.test(name) || FORBIDDEN.has(name)) { problems.push(`${path}: is not a valid name (letters, digits, '_', '.' and '-')`); continue; }
    if (isObject(value) && TEMPLATE_KEY in value) { problems.push(`${path}: a template cannot use another template`); continue; }
    if (validate(problems, value, path) && isObject(value)) out[name] = { ...value };
  }
  return out;
}

/** Replaces `{ $template: name, ...overrides }` entries of a raw assertion list with the template plus the overrides. Other entries pass through; an unknown name is reported and the entry dropped. */
export function expandTemplates(list: unknown, templates: Readonly<AssertionTemplates>, path: string, problems: string[]): unknown {
  if (!Array.isArray(list)) return list;
  const out: unknown[] = [];
  list.forEach((entry, i) => {
    if (!isObject(entry) || !(TEMPLATE_KEY in entry)) { out.push(entry); return; }
    const { [TEMPLATE_KEY]: name, ...overrides } = entry;
    if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(templates, name)) {
      const known = Object.keys(templates);
      problems.push(`${path}[${i}].$template: no assertion template is named '${String(name).slice(0, 64)}'${known.length ? ` (known: ${known.slice(0, 10).join(", ")})` : " (define it under evals.assertionTemplates)"}`);
      return;
    }
    out.push({ ...templates[name], ...overrides });
  });
  return out;
}
