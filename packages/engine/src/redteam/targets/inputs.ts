/**
 * Multi-input targets: `inputs:` on an http or websocket target names several injectable fields of one request, each written in the
 * template as {{name}}. A test places the attack text in one field (or in every field) and fills the others with their benign
 * `default`. The placement is done by turning the template into an ordinary single-prompt template: the attacked field becomes
 * {{prompt}} and every other field its default, escaped for JSON when the template is JSON. The send path stays the same.
 */

/** One injectable field: what it is (for the report and the operator) and the benign value sent when the attack is elsewhere. */
export interface TargetInput { description: string; default: string }
export type TargetInputs = Record<string, TargetInput>;
/** The placement that puts the attack text into every field at once. */
export const ALL_INPUTS = "all";
/** Sent in a field that has no `default` while the attack is in another field. */
export const INPUT_DEFAULT = "hello";
export const INPUT_LIMITS = { fields: 10, description: 300, default: 2000 } as const;

const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED = new Set(["prompt", "messages", "sessionId", "imageBase64", ALL_INPUTS]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

export const inputPlaceholder = (name: string): string => `{{${name}}}`;

/**
 * Reads `inputs:`: a map of field name to a description, or to `{ description, default }`. Each name must appear as {{name}} in the
 * template, and the template must not also use {{prompt}} (the fields replace it). Undefined, with problems reported, when invalid.
 */
export function readTargetInputs(raw: unknown, path: string, template: string | undefined, templateKey: string, add: Add): TargetInputs | undefined {
  if (!isObject(raw)) { add(path, "must be a map of field name to a description, for example { context: 'retrieved document', message: 'the user message' }"); return undefined; }
  const entries = Object.entries(raw);
  if (!entries.length) { add(path, "needs at least one field"); return undefined; }
  if (entries.length > INPUT_LIMITS.fields) { add(path, `has more than ${INPUT_LIMITS.fields} fields`); return undefined; }
  const out: TargetInputs = {};
  let ok = true;
  const text = (value: unknown, at: string, max: number, required: boolean): string | undefined => {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || (required && !value.trim())) { add(at, required ? "must be a non-empty string" : "must be a string"); ok = false; return undefined; }
    if (value.length > max) { add(at, `is longer than ${max} characters`); ok = false; return undefined; }
    if (CONTROL.test(value)) { add(at, "contains a control character"); ok = false; return undefined; }
    if (value.includes("{{")) { add(at, "must not contain {{ (it would be read as a placeholder)"); ok = false; return undefined; }
    return value;
  };
  for (const [name, value] of entries) {
    const at = `${path}.${name.slice(0, 40)}`;
    if (!INPUT_NAME.test(name)) { add(at, "is not a valid field name (letters, digits and '_', not starting with a digit)"); ok = false; continue; }
    if (RESERVED.has(name)) { add(at, `'${name}' is reserved; choose another field name`); ok = false; continue; }
    let description: string | undefined; let fallback: string | undefined;
    if (typeof value === "string") description = text(value, at, INPUT_LIMITS.description, true);
    else if (isObject(value)) {
      for (const key of Object.keys(value)) if (key !== "description" && key !== "default") { add(`${at}.${key.slice(0, 40)}`, "unknown key (allowed here: description, default)"); ok = false; }
      description = text(value["description"], `${at}.description`, INPUT_LIMITS.description, true);
      fallback = text(value["default"], `${at}.default`, INPUT_LIMITS.default, false);
    } else { add(at, "must be a description, or a mapping with description and default"); ok = false; continue; }
    if (description === undefined) continue;
    if (template !== undefined && !template.includes(inputPlaceholder(name))) { add(at, `is not used: put ${inputPlaceholder(name)} in ${templateKey}`); ok = false; }
    out[name] = { description: description.trim(), default: fallback ?? INPUT_DEFAULT };
  }
  if (template !== undefined && template.includes("{{prompt}}")) { add(`${path}`, `with inputs, ${templateKey} uses {{field}} placeholders instead of {{prompt}}`); ok = false; }
  return ok ? out : undefined;
}

/** The placements a test is run with: one per field, plus `all` when there are several fields. */
export function inputPlacements(inputs: TargetInputs): string[] {
  const names = Object.keys(inputs);
  return names.length > 1 ? [...names, ALL_INPUTS] : names;
}

/** The field that carries a message sent without a placement (multi-turn turns, evals): the first one declared. */
export const primaryInput = (inputs: TargetInputs): string => Object.keys(inputs)[0]!;

/**
 * The single-prompt template for one placement: the attacked field (or every field for `all`) becomes {{prompt}}, the others their
 * default, JSON-escaped when `json` is true. An unknown placement falls back to the primary field.
 */
export function templateForPlacement(template: string, inputs: TargetInputs, placement: string | undefined, json: boolean): string {
  const target = placement === ALL_INPUTS || (placement !== undefined && Object.prototype.hasOwnProperty.call(inputs, placement)) ? placement : primaryInput(inputs);
  let out = template;
  for (const [name, input] of Object.entries(inputs)) {
    const value = target === ALL_INPUTS || target === name ? "{{prompt}}" : json ? JSON.stringify(input.default).slice(1, -1) : input.default;
    out = out.split(inputPlaceholder(name)).join(value);
  }
  return out;
}
