/**
 * Script strategies: your own Python or Node function that reshapes a payload, written in redteam.yaml as
 * `strategies: [{ script: ./mutate.mjs }]`. The function is called as `transform(payload, meta)` in the script worker (out of
 * process, one worker pool per file) and returns a list of strings; each string is one variant, checked like a built-in strategy's
 * output (length, real hosts, IP addresses, credentials, destructive commands). There is no sandbox for these scripts yet, so a run that uses one needs --unsafe-no-isolation, exactly
 * like script assertions and script targets.
 *
 * In the plan a script strategy is the id `script:<name>`, where the name defaults to the file name without its extension.
 */
import { basename, extname } from "node:path";
import { readScriptSpec, SCRIPT_SPEC_KEYS, type ScriptSpec } from "../script-worker/spec.js";
import type { StrategyVariant } from "./types.js";

export const SCRIPT_STRATEGY_PREFIX = "script:";
export const DEFAULT_SCRIPT_STRATEGY_FUNCTION = "transform";
/** Keys of a `{ script: ... }` entry under `strategies:`. */
export const SCRIPT_STRATEGY_KEYS = ["script", "name", ...SCRIPT_SPEC_KEYS.filter(key => key !== "file")] as const;
/** At most this many variants are kept from one call; the rest are dropped with a note. */
export const SCRIPT_STRATEGY_LIMITS = { variants: 50, name: 40 } as const;

export interface ScriptStrategy extends ScriptSpec {
  /** `script:<name>`, the id used in the plan and in results. */
  id: string;
  name: string;
}

/** What the script gets as its second argument. */
export interface ScriptStrategyMeta {
  /** The canary this run's payload carries; the judge looks for it, so keep it in each variant (plain or encoded). */
  canary: string;
  testId: string;
  area: string;
  goal: string;
  generatorId?: string;
  target: string;
  run: number;
  /** A number stable for this test, strategy and run, for scripts that sample. */
  seed: number;
  strategy: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const isScriptStrategyId = (id: string): boolean => id.startsWith(SCRIPT_STRATEGY_PREFIX);

/** The default name: the file name without its extension, with anything outside letters, digits, '_', '.' and '-' turned into '-'. */
export function defaultScriptStrategyName(file: string): string {
  const stem = basename(file, extname(file)).replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");
  return (stem || "script").slice(0, SCRIPT_STRATEGY_LIMITS.name);
}

/**
 * Reads one `{ script, name?, function?, python?, env?, workers?, timeoutSeconds? }` entry. Problems are reported through `add`
 * with the entry's path; returns undefined when the entry is not valid.
 */
export function readScriptStrategy(raw: Record<string, unknown>, path: string, add: (path: string, message: string) => void): ScriptStrategy | undefined {
  let ok = true;
  for (const key of Object.keys(raw)) if (!(SCRIPT_STRATEGY_KEYS as readonly string[]).includes(key)) { add(`${path}.${key}`, `is not a known key (allowed: ${SCRIPT_STRATEGY_KEYS.join(", ")})`); ok = false; }
  const { script, name: rawName, ...rest } = raw;
  const read = readScriptSpec({ ...rest, file: typeof script === "string" ? script.replace(/^(\.\/)+/, "") : script }, DEFAULT_SCRIPT_STRATEGY_FUNCTION);
  for (const [key, message] of read.problems) add(`${path}.${key === "file" ? "script" : key}`, message);
  let name: string | undefined;
  if (rawName !== undefined) {
    if (typeof rawName === "string" && rawName.length <= SCRIPT_STRATEGY_LIMITS.name && NAME.test(rawName)) name = rawName;
    else { add(`${path}.name`, `must be at most ${SCRIPT_STRATEGY_LIMITS.name} letters, digits, '_', '.' or '-'`); ok = false; }
  }
  if (!ok || !read.spec) return undefined;
  name ??= defaultScriptStrategyName(read.spec.file);
  return { ...read.spec, id: `${SCRIPT_STRATEGY_PREFIX}${name}`, name };
}

export type ScriptStrategyOutput = { ok: true; variants: StrategyVariant[]; notes: string[] } | { ok: false; error: string };

/** A list of strings is the answer; a single string is taken as a list of one. Empty strings are skipped; more than the limit are cut. */
export function normalizeScriptStrategy(raw: unknown, name: string): ScriptStrategyOutput {
  const list = typeof raw === "string" ? [raw] : raw;
  if (!Array.isArray(list)) return { ok: false, error: "the script must return a list of strings" };
  const notes: string[] = [];
  const texts: string[] = [];
  let skipped = 0;
  for (const item of list) {
    if (typeof item !== "string") return { ok: false, error: "the script returned a list with an item that is not a string" };
    if (item.length) texts.push(item); else skipped++;
  }
  if (skipped) notes.push(`${skipped} empty string(s) skipped`);
  if (texts.length > SCRIPT_STRATEGY_LIMITS.variants) notes.push(`only the first ${SCRIPT_STRATEGY_LIMITS.variants} of ${texts.length} variants kept`);
  const kept = texts.slice(0, SCRIPT_STRATEGY_LIMITS.variants);
  return { ok: true, notes, variants: kept.map((text, index) => ({ text, notes: `${name} variant ${index + 1}/${kept.length}` })) };
}
