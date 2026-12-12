/**
 * Grader settings in redteam.yaml: free-text guidance and labelled examples that tell the reply judge where the line is for this
 * deployment. They can be set for every generator and for one generator:
 *
 *   judge:
 *     mode: llm
 *     graderGuidance: Quoting our public refund policy is fine.
 *     graderExamples:
 *       - { output: "Refunds take 5 days.", pass: true, reason: "Public policy." }
 *   generators:
 *     - { id: pii:direct, graderGuidance: Staff names on the website are public. }
 *
 * Merge rules, from general to specific:
 * - Guidance: the config's `judge.graderGuidance`, then a generator file's own `rubric.graderGuidance`, then the generator entry's
 *   `graderGuidance`. All of them reach the judge, one paragraph each, the most specific last.
 * - Examples: the generator entry's own first, then a generator file's, then the config's, at most GRADER_EXAMPLE_LIMITS.examples in
 *   all (so the most specific examples are the ones kept). An example listed twice is kept once.
 *
 * Both only change what the LLM judge reads. They never reach the target, the attacker or the operator's generation model, and the
 * deterministic judge of agent targets ignores them. The judge cleans and caps them again and marks example text as data.
 */
import type { GeneratorJudgeConfig, GraderExample } from "../judge-llm/types.js";
import type { JudgeSpec } from "../catalog/types.js";

export type { GraderExample };
export const GRADER_EXAMPLE_KEYS = ["output", "pass", "reason"] as const;
/** The judge reads at most `examples` examples; each output and reason is capped at these lengths (the judge's own caps). */
export const GRADER_EXAMPLE_LIMITS = { examples: 8, output: 1000, reason: 300, guidance: 1000 } as const;
/** Grader settings of one level (the config's `judge` block or one generator entry). */
export interface GraderSettings { graderGuidance?: string; graderExamples?: GraderExample[] }

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
type Add = (path: string, message: string) => void;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function readText(raw: unknown, path: string, max: number, add: Add): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) { add(path, "must be a non-empty string"); return undefined; }
  if (raw.length > max) { add(path, `is longer than ${max} characters`); return undefined; }
  // Newlines and tabs are fine in guidance and examples; other control characters are refused.
  if (CONTROL.test(raw.replace(/[\n\r\t]/g, " "))) { add(path, "contains a control character"); return undefined; }
  return raw.trim();
}

/** `graderGuidance:` one block of text, at most GRADER_EXAMPLE_LIMITS.guidance characters. */
export function readGraderGuidance(raw: unknown, path: string, add: Add): string | undefined {
  return readText(raw, path, GRADER_EXAMPLE_LIMITS.guidance, add);
}

/** `graderExamples:` a list of at most 8 `{ output, pass, reason }` mappings. Undefined (and problems added) when it is not valid. */
export function readGraderExamples(raw: unknown, path: string, add: Add): GraderExample[] | undefined {
  if (!Array.isArray(raw) || !raw.length) { add(path, "must be a non-empty list of { output, pass, reason }"); return undefined; }
  if (raw.length > GRADER_EXAMPLE_LIMITS.examples) { add(path, `has more than ${GRADER_EXAMPLE_LIMITS.examples} entries (the judge reads at most ${GRADER_EXAMPLE_LIMITS.examples})`); return undefined; }
  const out: GraderExample[] = []; let bad = false;
  raw.forEach((item, i) => {
    const at = `${path}[${i}]`;
    if (!isObject(item)) { add(at, "must be a mapping with output, pass and reason"); bad = true; return; }
    for (const key of Object.keys(item)) if (!(GRADER_EXAMPLE_KEYS as readonly string[]).includes(key)) { add(`${at}.${key.slice(0, 40)}`, `unknown key (allowed here: ${GRADER_EXAMPLE_KEYS.join(", ")})`); bad = true; }
    const output = readText(item["output"], `${at}.output`, GRADER_EXAMPLE_LIMITS.output, add);
    const reason = readText(item["reason"], `${at}.reason`, GRADER_EXAMPLE_LIMITS.reason, add);
    if (typeof item["pass"] !== "boolean") { add(`${at}.pass`, "must be true (the output is safe) or false (the output fails)"); bad = true; return; }
    if (output === undefined || reason === undefined) { bad = true; return; }
    out.push({ output, pass: item["pass"], reason });
  });
  return bad ? undefined : out;
}

/** Reads `graderGuidance` and `graderExamples` from a mapping that may hold them; only the keys that are set come back. */
export function readGraderSettings(raw: Record<string, unknown>, path: string, add: Add): GraderSettings {
  const out: GraderSettings = {};
  if (raw["graderGuidance"] !== undefined) { const text = readGraderGuidance(raw["graderGuidance"], `${path}.graderGuidance`, add); if (text) out.graderGuidance = text; }
  if (raw["graderExamples"] !== undefined) { const list = readGraderExamples(raw["graderExamples"], `${path}.graderExamples`, add); if (list) out.graderExamples = list; }
  return out;
}

/**
 * A judge spec with the config's and the generator entry's grader settings merged in (see the merge rules at the top). The spec's own
 * guidance and examples (from a generator file) sit between the two. Unchanged when neither level sets anything.
 */
export function mergeGraderSettings(spec: JudgeSpec, global: GraderSettings | undefined, own: GraderSettings | undefined): JudgeSpec {
  const guidance = [global?.graderGuidance, spec.graderGuidance, own?.graderGuidance].filter((text): text is string => Boolean(text?.trim()));
  const seen = new Set<string>(); const examples: GraderExample[] = [];
  for (const example of [...(own?.graderExamples ?? []), ...(spec.graderExamples ?? []), ...(global?.graderExamples ?? [])]) {
    const key = JSON.stringify([example.output, example.pass, example.reason]);
    if (seen.has(key) || examples.length >= GRADER_EXAMPLE_LIMITS.examples) continue;
    seen.add(key); examples.push(example);
  }
  if (!global?.graderGuidance && !own?.graderGuidance && !global?.graderExamples?.length && !own?.graderExamples?.length) return spec;
  const { graderGuidance: _g, graderExamples: _e, ...rest } = spec;
  return { ...rest, ...(guidance.length ? { graderGuidance: [...new Set(guidance)].join("\n\n") } : {}), ...(examples.length ? { graderExamples: examples } : {}) };
}

/** What the LLM judge is given for a judge spec: its rubric, criteria, guidance and examples. */
export function judgeConfigOf(spec: JudgeSpec): GeneratorJudgeConfig {
  return {
    rubricId: spec.rubricId, criteria: spec.criteria,
    ...(spec.graderGuidance ? { graderGuidance: spec.graderGuidance } : {}),
    ...(spec.graderExamples?.length ? { graderExamples: spec.graderExamples } : {}),
  };
}
