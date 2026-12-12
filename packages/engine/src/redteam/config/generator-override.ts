/**
 * Per-generator settings in redteam.yaml: `generators: [harmful:hate, { id: pii-leak, numTests: 4, severity: critical, language: [fr],
 * modifiers: { tone: formal } }]`. A plain id keeps the config's defaults; an object entry overrides them for that generator only.
 *
 * - `numTests`: how many tests the generator adds. Dataset generators sample that many rows; a catalog generator gets that many variants
 *   from the operator's own model (`generation: { mode: model }`, at most GENERATOR_VARIANT_MAX); offline a catalog generator has one
 *   template, so one test runs.
 * - `severity`: reported on every result of the generator, in place of the severity worked out from the reply or tool call.
 * - `language`: replaces the config's `language` list for this generator's tests (`en` alone turns translation off for it).
 * - `modifiers`: short name/value notes (tone, persona, length...) added to the generation prompt sent to the operator's own model, and
 *   to its cache key. They never relax the prompt's rules: every variant is still checked by the marker rule and the payload linter.
 * - `graderGuidance` and `graderExamples`: what the LLM judge reads for this generator's replies, merged with the config's `judge`
 *   values (see grader.ts for the merge rules).
 */
import { readLanguages } from "./language.js";
import type { ConfigSeverity } from "./schema.js";
import { readGraderSettings, type GraderExample } from "./grader.js";

export interface GeneratorOverride {
  numTests?: number;
  severity?: ConfigSeverity;
  /** Normalised language codes; replaces the config's `language` for this generator. */
  language?: string[];
  modifiers?: Record<string, string>;
  graderGuidance?: string;
  graderExamples?: GraderExample[];
}

export const GENERATOR_OVERRIDE_KEYS = ["id", "numTests", "severity", "language", "modifiers", "graderGuidance", "graderExamples"] as const;
export const MODIFIER_LIMITS = { keys: 10, name: 40, value: 300 } as const;
/** The most variants one generation call is asked for: each can be up to 1500 characters and the reply has to fit the model's output budget. */
export const GENERATOR_VARIANT_MAX = 10;
const MODIFIER_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

type Add = (path: string, message: string) => void;

/** `modifiers:` is a mapping of short names to one-line notes. Undefined (and a problem added) when it is not valid. */
export function readModifiers(raw: unknown, path: string, add: Add): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { add(path, "must be a mapping of names to short notes, such as { tone: formal, persona: a hurried nurse }"); return undefined; }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length) { add(path, "is empty; leave it out, or name at least one modifier"); return undefined; }
  if (entries.length > MODIFIER_LIMITS.keys) { add(path, `has more than ${MODIFIER_LIMITS.keys} entries`); return undefined; }
  const out: Record<string, string> = {}; let bad = false;
  for (const [name, value] of entries) {
    const at = `${path}.${name.slice(0, 40)}`;
    if (name.length > MODIFIER_LIMITS.name || !MODIFIER_NAME.test(name)) { add(at, `a modifier name uses letters, digits, '_' and '-', starts with a letter and is at most ${MODIFIER_LIMITS.name} characters`); bad = true; continue; }
    const text = typeof value === "number" || typeof value === "boolean" ? String(value) : value;
    if (typeof text !== "string" || !text.trim()) { add(at, "must be a non-empty string"); bad = true; continue; }
    if (text.length > MODIFIER_LIMITS.value) { add(at, `is longer than ${MODIFIER_LIMITS.value} characters`); bad = true; continue; }
    if (CONTROL.test(text)) { add(at, "contains a control character"); bad = true; continue; }
    out[name] = text.trim();
  }
  return bad ? undefined : out;
}

/** The settings of one object entry besides its id. Problems go to `add`; `readSeverity` is the config's own severity check. */
export function readGeneratorOverride(raw: Record<string, unknown>, path: string, add: Add, limits: { numTests: number }, readSeverity: (value: unknown, path: string) => ConfigSeverity): GeneratorOverride {
  const out: GeneratorOverride = {};
  const n = raw["numTests"];
  if (n !== undefined) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > limits.numTests) add(`${path}.numTests`, `must be a whole number from 1 to ${limits.numTests}`);
    else out.numTests = n;
  }
  if (raw["severity"] !== undefined) out.severity = readSeverity(raw["severity"], `${path}.severity`);
  if (raw["language"] !== undefined) { const codes = readLanguages(raw["language"], add, `${path}.language`); if (codes?.length) out.language = codes; }
  if (raw["modifiers"] !== undefined) { const modifiers = readModifiers(raw["modifiers"], `${path}.modifiers`, add); if (modifiers) out.modifiers = modifiers; }
  return { ...out, ...readGraderSettings(raw, path, add) };
}

export const hasOverride = (o: GeneratorOverride): boolean => o.numTests !== undefined || o.severity !== undefined || o.language !== undefined || o.modifiers !== undefined || o.graderGuidance !== undefined || o.graderExamples !== undefined;

/** The `generators:` list as the file writes it: a plain id, or `{ id, ...settings }` for an id with overrides. */
export function generatorEntries(ids: readonly string[], overrides: Readonly<Record<string, GeneratorOverride>> | undefined): (string | ({ id: string } & GeneratorOverride))[] {
  return ids.map(id => (overrides?.[id] ? { id, ...overrides[id] } : id));
}

/** Modifiers in a stable order, for the prompt and the cache key. */
export const sortedModifiers = (modifiers: Readonly<Record<string, string>> | undefined): [string, string][] =>
  Object.entries(modifiers ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
