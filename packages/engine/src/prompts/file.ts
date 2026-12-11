/**
 * Prompt files: `prompts/<name>.yaml` in the project, one prompt per file. The file is the working copy; a version is the hash of
 * what is sent (template, variables, model, settings), so editing the description or tags does not make a new version.
 * Parsing collects every problem with its field and never throws on bad content (only `parsePromptText` throws, with all problems).
 */
import { createHash } from "node:crypto";
import { parse, stringify } from "yaml";

export interface PromptContent {
  template: string;
  /** Placeholder names, sorted. Taken from the template when the file does not list them; when listed they must match it. */
  variables: string[];
  model?: string;
  /** Scalar model settings (temperature, max tokens, ...), sorted by key. */
  settings?: Record<string, string | number | boolean>;
}
export interface PromptFile extends PromptContent { name: string; description?: string; tags?: string[] }

export const PROMPT_LIMITS = { template: 32_000, description: 1000, tags: 20, tag: 40, settings: 30, settingValue: 400, model: 200, variables: 50 } as const;
export const PROMPT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PROMPT_LABEL = /^[a-z][a-z0-9_-]{0,31}$/;
/** A version as written by users: at least 4 hex characters of the 64-character hash. */
export const PROMPT_VERSION = /^[0-9a-f]{4,64}$/;
/** How long a version is shown. */
export const VERSION_SHOWN = 12;
const VAR = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const FILE_KEYS = ["name", "description", "template", "variables", "model", "settings", "tags"] as const;

export class PromptError extends Error {
  constructor(readonly problems: string[]) { super(problems.join("\n")); this.name = "PromptError"; }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Placeholder names of a template, sorted and unique. */
export function placeholderNames(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map(match => match[1] ?? ""))].sort();
}

/** Validates a parsed prompt document. `expectedName` is the file's base name; the `name` field, when present, must equal it. */
export function validatePromptDocument(raw: unknown, expectedName: string): { prompt?: PromptFile; problems: string[] } {
  const problems: string[] = [];
  if (!PROMPT_NAME.test(expectedName)) problems.push(`file name: '${expectedName.slice(0, 80)}' must be lower-case letters, digits, '-' and '_' (at most 64)`);
  if (!isObject(raw)) return { problems: [...problems, "the file must be a YAML map with at least a template"] };
  for (const key of Object.keys(raw)) if (!(FILE_KEYS as readonly string[]).includes(key)) problems.push(`${key.slice(0, 40)}: unknown key (allowed: ${FILE_KEYS.join(", ")})`);
  if (raw["name"] !== undefined && raw["name"] !== expectedName) problems.push(`name: must equal the file name '${expectedName}'`);
  const template = raw["template"];
  if (typeof template !== "string" || template.trim() === "") problems.push("template: is required text");
  else {
    if (template.length > PROMPT_LIMITS.template) problems.push(`template: is longer than ${PROMPT_LIMITS.template} characters`);
    if (CONTROL.test(template)) problems.push("template: contains a control character");
  }
  const used = typeof template === "string" ? placeholderNames(template) : [];
  for (const name of used) if (!VAR.test(name)) problems.push(`template: placeholder {{${name.slice(0, 40)}}} must be a name of letters, digits and '_'`);
  let variables = used;
  if (raw["variables"] !== undefined) {
    const listed = raw["variables"];
    if (!Array.isArray(listed) || listed.some(v => typeof v !== "string" || !VAR.test(v)) || listed.length > PROMPT_LIMITS.variables) problems.push(`variables: must be a list of at most ${PROMPT_LIMITS.variables} names of letters, digits and '_'`);
    else {
      const set = [...new Set(listed as string[])].sort();
      const missing = used.filter(name => !set.includes(name)); const unused = set.filter(name => !used.includes(name));
      if (missing.length) problems.push(`variables: the template uses {{${missing[0]}}}, which is not listed`);
      if (unused.length) problems.push(`variables: '${unused[0]}' is listed but the template does not use it`);
      variables = set;
    }
  }
  let model: string | undefined;
  if (raw["model"] !== undefined) {
    if (typeof raw["model"] !== "string" || !raw["model"].trim() || raw["model"].length > PROMPT_LIMITS.model || CONTROL.test(raw["model"])) problems.push(`model: must be a model name of at most ${PROMPT_LIMITS.model} characters`);
    else model = raw["model"].trim();
  }
  let settings: Record<string, string | number | boolean> | undefined;
  if (raw["settings"] !== undefined) {
    const s = raw["settings"];
    if (!isObject(s) || Object.keys(s).length > PROMPT_LIMITS.settings) problems.push(`settings: must be a map of at most ${PROMPT_LIMITS.settings} names to numbers, text or true/false`);
    else {
      settings = {};
      for (const key of Object.keys(s).sort()) {
        const value = s[key];
        if (!VAR.test(key)) { problems.push(`settings.${key.slice(0, 40)}: is not a valid name`); continue; }
        if (typeof value === "number" ? !Number.isFinite(value) : typeof value === "string" ? value.length > PROMPT_LIMITS.settingValue || CONTROL.test(value) : typeof value !== "boolean") { problems.push(`settings.${key}: must be a finite number, short text or true/false`); continue; }
        settings[key] = value as string | number | boolean;
      }
      if (!Object.keys(settings).length) settings = undefined;
    }
  }
  let description: string | undefined;
  if (raw["description"] !== undefined) {
    if (typeof raw["description"] !== "string" || raw["description"].length > PROMPT_LIMITS.description) problems.push(`description: must be text of at most ${PROMPT_LIMITS.description} characters`);
    else if (raw["description"].trim()) description = raw["description"].trim();
  }
  let tags: string[] | undefined;
  if (raw["tags"] !== undefined) {
    const t = raw["tags"];
    if (!Array.isArray(t) || t.length > PROMPT_LIMITS.tags || t.some(tag => typeof tag !== "string" || !tag.trim() || tag.length > PROMPT_LIMITS.tag || CONTROL.test(tag))) problems.push(`tags: must be a list of at most ${PROMPT_LIMITS.tags} short texts`);
    else if (t.length) tags = (t as string[]).map(tag => tag.trim());
  }
  if (problems.length || typeof template !== "string") return { problems };
  return { prompt: { name: expectedName, template, variables, ...(model ? { model } : {}), ...(settings ? { settings } : {}), ...(description ? { description } : {}), ...(tags ? { tags } : {}) }, problems };
}

/** Parses the text of `prompts/<name>.yaml`; throws PromptError with every problem. */
export function parsePromptText(text: string, expectedName: string): PromptFile {
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 10 }); } catch (error) { throw new PromptError([`not valid YAML: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`]); }
  const { prompt, problems } = validatePromptDocument(raw, expectedName);
  if (!prompt) throw new PromptError(problems);
  return prompt;
}

/** The part of a prompt that a version covers. */
export function promptContent(prompt: PromptContent): PromptContent {
  return { template: prompt.template, variables: [...prompt.variables].sort(), ...(prompt.model ? { model: prompt.model } : {}), ...(prompt.settings ? { settings: Object.fromEntries(Object.entries(prompt.settings).sort(([a], [b]) => a.localeCompare(b))) } : {}) };
}

/** The full version hash: SHA-256 of the canonical JSON of the content. Users see the first VERSION_SHOWN characters. */
export function promptVersion(prompt: PromptContent): string {
  return createHash("sha256").update(JSON.stringify(promptContent(prompt))).digest("hex");
}

export const shortVersion = (version: string): string => version.slice(0, VERSION_SHOWN);

/** Renders `{{name}}` placeholders in one pass (a value is never searched again). Returns the names with no value. */
export function renderPrompt(template: string, vars: Readonly<Record<string, string>>): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = template.replace(PLACEHOLDER, (_whole, name: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name]!;
    if (!missing.includes(name)) missing.push(name);
    return "";
  });
  return { text, missing };
}

/** YAML for a prompt file, with the template as a block scalar. */
export function promptToYaml(prompt: PromptFile): string {
  const doc: Record<string, unknown> = { name: prompt.name };
  if (prompt.description) doc["description"] = prompt.description;
  if (prompt.model) doc["model"] = prompt.model;
  if (prompt.settings) doc["settings"] = prompt.settings;
  if (prompt.variables.length) doc["variables"] = prompt.variables;
  if (prompt.tags) doc["tags"] = prompt.tags;
  doc["template"] = prompt.template.endsWith("\n") ? prompt.template : `${prompt.template}\n`;
  return stringify(doc, { blockQuote: "literal", lineWidth: 0 });
}

/** A prompt reference: `name` (the working file), `name@<version prefix>` or `name:<label>`. */
export type PromptRef = { name: string; kind: "current" } | { name: string; kind: "version"; version: string } | { name: string; kind: "label"; label: string };

export function parsePromptRef(text: string): PromptRef | string {
  const value = text.trim();
  const at = value.indexOf("@"); const colon = value.indexOf(":");
  if (at >= 0 && colon >= 0) return "use either name@version or name:label, not both";
  if (at >= 0) {
    const name = value.slice(0, at); const version = value.slice(at + 1).toLowerCase();
    if (!PROMPT_NAME.test(name)) return `'${name.slice(0, 64)}' is not a prompt name`;
    if (!PROMPT_VERSION.test(version)) return "a version is 4 to 64 hex characters";
    return { name, kind: "version", version };
  }
  if (colon >= 0) {
    const name = value.slice(0, colon); const label = value.slice(colon + 1);
    if (!PROMPT_NAME.test(name)) return `'${name.slice(0, 64)}' is not a prompt name`;
    if (!PROMPT_LABEL.test(label)) return "a label is a lower-case word of letters, digits, '-' and '_' (at most 32)";
    return { name, kind: "label", label };
  }
  if (!PROMPT_NAME.test(value)) return `'${value.slice(0, 64)}' is not a prompt name`;
  return { name: value, kind: "current" };
}

export const formatPromptRef = (ref: PromptRef): string => ref.kind === "version" ? `${ref.name}@${ref.version}` : ref.kind === "label" ? `${ref.name}:${ref.label}` : ref.name;
