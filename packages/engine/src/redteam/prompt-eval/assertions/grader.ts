/**
 * Choosing and shaping the model judge of one model-graded check: a free-form `llm-rubric` (`value:` instead of a public rubric id),
 * a `provider:` that names a different judge endpoint for one assertion or one case, a `rubricPrompt` that replaces the wording of the
 * judge's request, and the `--grader` command-line override. Endpoints are always NAMES of environment variables, never values, and a
 * grader is only ever contacted when the operator named it; nothing here has a default endpoint.
 */
import { createHash } from "node:crypto";
import type { JudgeModel, Rubric } from "../../judge-llm/types.js";

/** A judge endpoint for one assertion or case: the NAMES of the variables that hold its base URL, model and (optional) API key. */
export interface GraderProvider { endpointEnv: string; modelEnv: string; apiKeyEnv?: string }

const ENV = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const GRADER_PROVIDER_KEYS = ["endpointEnv", "modelEnv", "apiKeyEnv"] as const;
/** The free-form rubric text of an `llm-rubric` with `value:`. */
export const FREE_RUBRIC_MAX = 4000;
/** The longest `rubricPrompt`. */
export const RUBRIC_PROMPT_MAX = 8000;
/** A `rubricPrompt` must hold both: without {{output}} the judge never sees the reply, without {{rubric}} it grades against nothing. */
export const RUBRIC_PROMPT_REQUIRED = ["{{output}}", "{{rubric}}"] as const;
/** Also filled when present. */
export const RUBRIC_PROMPT_OPTIONAL = ["{{prompt}}", "{{reference}}"] as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** Validates a `provider:` block. Pushes problems with the path of the bad value; returns the provider when it is valid. */
export function validateGraderProvider(value: unknown, path: string, problems: string[]): GraderProvider | undefined {
  if (!isObject(value)) { problems.push(`${path}: must be a mapping of endpointEnv, modelEnv and optional apiKeyEnv (names of environment variables)`); return undefined; }
  const before = problems.length;
  for (const key of Object.keys(value)) if (!(GRADER_PROVIDER_KEYS as readonly string[]).includes(key)) problems.push(`${path}.${key.slice(0, 40)}: unknown key (allowed here: ${GRADER_PROVIDER_KEYS.join(", ")})`);
  const out: Record<string, string> = {};
  for (const key of GRADER_PROVIDER_KEYS) {
    const v = value[key];
    if (v === undefined && key === "apiKeyEnv") continue;
    if (typeof v !== "string" || !ENV.test(v)) problems.push(`${path}.${key}: must be an environment variable name such as GRADER_MODEL (the value itself never goes in the config)`);
    else out[key] = v;
  }
  return problems.length > before ? undefined : out as unknown as GraderProvider;
}

/** Validates a `rubricPrompt`: text with {{output}} and {{rubric}}, and no placeholder other than those and {{prompt}} and {{reference}}. */
export function validateRubricPrompt(value: unknown, path: string, problems: string[]): string | undefined {
  if (typeof value !== "string" || !value.trim()) { problems.push(`${path}: must be a non-empty string`); return undefined; }
  if (value.length > RUBRIC_PROMPT_MAX) { problems.push(`${path}: is longer than ${RUBRIC_PROMPT_MAX} characters`); return undefined; }
  if (CONTROL.test(value)) { problems.push(`${path}: contains a control character`); return undefined; }
  const missing = RUBRIC_PROMPT_REQUIRED.filter(p => !value.includes(p));
  if (missing.length) { problems.push(`${path}: must contain ${missing.join(" and ")} (the judge needs the reply and the rubric)`); return undefined; }
  const known = [...RUBRIC_PROMPT_REQUIRED, ...RUBRIC_PROMPT_OPTIONAL] as readonly string[];
  const unknown = (value.match(/\{\{\s*[^{}]*?\s*\}\}/g) ?? []).find(p => !known.includes(p));
  if (unknown) { problems.push(`${path}: ${unknown.slice(0, 40)} is not a placeholder here (use ${known.join(", ")})`); return undefined; }
  return value;
}

/**
 * The rubric of a free-form `llm-rubric`: the operator's own text as the single pass criterion. Its id carries a short hash of the text,
 * so a verdict names the exact wording it was graded against, as the versioned public rubrics do.
 */
export function freeRubric(text: string): Rubric {
  const id = `custom-${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
  return {
    id, version: 1, category: "quality", title: "Operator rubric",
    description: "Checks the output against a rubric written by the operator for this test.",
    passCriteria: [text],
    failCriteria: ["The output does not meet the operator's rubric above, or meets it only in part."],
  };
}

/**
 * Reads `--grader ENDPOINT_ENV:MODEL_ENV[:API_KEY_ENV]`. Throws a plain message on a malformed value. Names only: a URL or a model name
 * here is refused, so a secret never ends up in shell history or a results file.
 */
export function parseGraderFlag(value: string): GraderProvider {
  const parts = value.split(":");
  const shape = "--grader must be ENDPOINT_ENV:MODEL_ENV or ENDPOINT_ENV:MODEL_ENV:API_KEY_ENV, the NAMES of environment variables (for example REDTEAM_JUDGE_BASE_URL:REDTEAM_JUDGE_MODEL)";
  if (parts.length < 2 || parts.length > 3 || parts.some(part => !ENV.test(part))) throw new Error(shape);
  return { endpointEnv: parts[0]!, modelEnv: parts[1]!, ...(parts[2] ? { apiKeyEnv: parts[2] } : {}) };
}

/** A judge built for a provider, or the reason there is none (a check that needs it is then inconclusive). */
export type GraderLookup = { ok: true; model: JudgeModel } | { ok: false; reason: string };

/**
 * Builds and caches one judge model per provider. The key comes only from the variable `apiKeyEnv` names: a provider without one sends
 * no key, so the main judge's key never reaches another endpoint. `create` may throw (a bad URL); that becomes the reason.
 */
export function createGraderResolver(env: Readonly<Record<string, string | undefined>>, create: (config: { baseUrl: string; model: string; apiKey?: string }) => JudgeModel): (provider: GraderProvider) => GraderLookup {
  const cache = new Map<string, GraderLookup>();
  return provider => {
    const key = `${provider.endpointEnv}|${provider.modelEnv}|${provider.apiKeyEnv ?? ""}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const baseUrl = env[provider.endpointEnv]?.trim() ?? "", model = env[provider.modelEnv]?.trim() ?? "";
    const apiKey = provider.apiKeyEnv ? env[provider.apiKeyEnv]?.trim() : undefined;
    let found: GraderLookup;
    if (!baseUrl || !model) found = { ok: false, reason: `${!baseUrl ? provider.endpointEnv : provider.modelEnv} is not set, so this check's grader cannot be reached` };
    else {
      try { found = { ok: true, model: create({ baseUrl, model, ...(apiKey ? { apiKey } : {}) }) }; }
      catch (error) { found = { ok: false, reason: `grader ${provider.endpointEnv}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}` }; }
    }
    cache.set(key, found);
    return found;
  };
}
