/**
 * Command-line overrides for redteam.yaml (`redteam run --config` and `redteam generate --config`): `--purpose`, `--generators`,
 * `--strategies`, `--num-tests`, `--language` and `--generation-model`. Each replaces the matching key of the file before it is
 * checked, so an override goes through exactly the same validation as the file itself, and a problem names the flag.
 * The overrides used are recorded in the results and the frozen tests file. Environment variable names only, never values.
 */
import { parse } from "yaml";
import { resolveEvalRefs } from "../prompt-eval/refs.js";
import { ConfigError, validateConfig, type ParseConfigOptions, type RedteamConfig } from "./schema.js";

export interface GenerationModelOverride {
  /** NAME of the environment variable that holds the generation endpoint URL. */
  endpointEnv: string;
  /** NAME of the environment variable that holds the generation model name. */
  modelEnv: string;
  /** NAME of the environment variable that holds its API key; absent keeps the file's key only when the endpoint variable is the same. */
  apiKeyEnv?: string;
}

/** What the command line replaced. Absent keys come from the file. */
export interface ConfigOverrides {
  purpose?: string;
  generators?: string[];
  strategies?: string[];
  numTests?: number;
  language?: string[];
  generationModel?: GenerationModelOverride;
}

/** The flag each override key comes from, used in messages and run notes. */
export const OVERRIDE_FLAGS: Record<keyof ConfigOverrides, string> = {
  purpose: "--purpose", generators: "--generators", strategies: "--strategies", numTests: "--num-tests", language: "--language", generationModel: "--generation-model",
};
/** The config key whose problems an override is blamed for. */
const CONFIG_KEYS: Record<keyof ConfigOverrides, string> = {
  purpose: "purpose", generators: "generators", strategies: "strategies", numTests: "numTests", language: "language", generationModel: "generation",
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads `ENDPOINT_ENV:MODEL_ENV` (or `ENDPOINT_ENV:MODEL_ENV:API_KEY_ENV`): names of environment variables, never a URL or a key. */
export function parseGenerationModel(spec: string): GenerationModelOverride {
  const parts = spec.trim().split(":").map(part => part.trim());
  if ((parts.length !== 2 && parts.length !== 3) || !parts.every(part => ENV_NAME.test(part))) {
    throw new ConfigError(["--generation-model: must be ENDPOINT_ENV:MODEL_ENV (or ENDPOINT_ENV:MODEL_ENV:API_KEY_ENV), the NAMES of environment variables, never a URL, model name or key"]);
  }
  const [endpointEnv, modelEnv, apiKeyEnv] = parts as [string, string, string?];
  return { endpointEnv, modelEnv, ...(apiKeyEnv ? { apiKeyEnv } : {}) };
}

export const hasOverrides = (overrides: ConfigOverrides | undefined): overrides is ConfigOverrides =>
  Boolean(overrides && Object.values(overrides).some(value => value !== undefined));

/** The flags that were set, in a stable order, for messages. */
export const overrideFlags = (overrides: ConfigOverrides | undefined): string[] =>
  (Object.keys(OVERRIDE_FLAGS) as (keyof ConfigOverrides)[]).filter(key => overrides?.[key] !== undefined).map(key => OVERRIDE_FLAGS[key]);

/** Only the keys that were set, so the record in a result file holds nothing the user did not pass. */
export function compactOverrides(overrides: ConfigOverrides | undefined): ConfigOverrides | undefined {
  if (!hasOverrides(overrides)) return undefined;
  const out: ConfigOverrides = {};
  if (overrides.purpose !== undefined) out.purpose = overrides.purpose;
  if (overrides.generators !== undefined) out.generators = [...overrides.generators];
  if (overrides.strategies !== undefined) out.strategies = [...overrides.strategies];
  if (overrides.numTests !== undefined) out.numTests = overrides.numTests;
  if (overrides.language !== undefined) out.language = [...overrides.language];
  if (overrides.generationModel !== undefined) out.generationModel = { ...overrides.generationModel };
  return out;
}

/** Replaces the overridden keys of a parsed (not yet checked) document. */
export function overlayRaw(raw: unknown, overrides: ConfigOverrides): unknown {
  if (!isObject(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  if (overrides.purpose !== undefined) out["purpose"] = overrides.purpose;
  if (overrides.generators !== undefined) out["generators"] = overrides.generators;
  if (overrides.strategies !== undefined) out["strategies"] = overrides.strategies;
  if (overrides.numTests !== undefined) out["numTests"] = overrides.numTests;
  if (overrides.language !== undefined) out["language"] = overrides.language;
  const model = overrides.generationModel;
  if (model) {
    // Budgets and the cache file stay as the file sets them. A file key is kept only for the same endpoint, so it never goes to another one.
    const file = isObject(raw["generation"]) ? raw["generation"] : {};
    const keepKey = !model.apiKeyEnv && file["endpointEnv"] === model.endpointEnv && file["apiKeyEnv"] !== undefined;
    const { apiKeyEnv: _drop, ...rest } = file;
    out["generation"] = { ...rest, mode: "model", endpointEnv: model.endpointEnv, modelEnv: model.modelEnv, ...(model.apiKeyEnv ? { apiKeyEnv: model.apiKeyEnv } : keepKey ? { apiKeyEnv: file["apiKeyEnv"] } : {}) };
  }
  return out;
}

/** Puts the flag in front of a problem that comes from an overridden key, so `numTests: must be ...` reads `--num-tests: numTests: must be ...`. */
function blame(problem: string, overrides: ConfigOverrides): string {
  for (const key of Object.keys(CONFIG_KEYS) as (keyof ConfigOverrides)[]) {
    if (overrides[key] === undefined) continue;
    const path = CONFIG_KEYS[key];
    if (problem.startsWith(`${path}:`) || problem.startsWith(`${path}[`) || problem.startsWith(`${path}.`)) return `${OVERRIDE_FLAGS[key]}: ${problem}`;
  }
  return problem;
}

/** Reads YAML text, applies the overrides and checks the result like `parseConfigText` does. */
export function parseConfigTextWithOverrides(text: string, overrides: ConfigOverrides | undefined, options: ParseConfigOptions = {}): RedteamConfig {
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 20 }); }
  catch (error) { throw new ConfigError([`YAML syntax: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`]); }
  // `file://` references in `evals:` are read next to the config, as parseConfigText does.
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>)["evals"] !== undefined) {
    const problems: string[] = [];
    raw = { ...(raw as Record<string, unknown>), evals: resolveEvalRefs((raw as Record<string, unknown>)["evals"], options.baseDir, problems, options.refFs) };
    if (problems.length) throw new ConfigError(problems);
  }
  if (!hasOverrides(overrides)) return validateConfig(raw ?? {}, options);
  try { return validateConfig(overlayRaw(raw ?? {}, overrides), options); }
  catch (error) { if (error instanceof ConfigError) throw new ConfigError(error.problems.map(problem => blame(problem, overrides))); throw error; }
}

/**
 * Reads the `overrides` record of a frozen tests file, which is untrusted: only the known keys with the right shape are kept,
 * and every problem is added to `problems`. The values are checked again like the config when they are applied.
 */
export function readOverrides(value: unknown, problems: string[]): ConfigOverrides | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) { problems.push("overrides must be a mapping"); return undefined; }
  const out: ConfigOverrides = {};
  const strings = (key: "generators" | "strategies" | "language"): void => {
    const list = value[key];
    if (list === undefined) return;
    if (!Array.isArray(list) || list.length > 100 || !list.every(item => typeof item === "string" && item.length <= 200)) { problems.push(`overrides.${key} must be a list of at most 100 short texts`); return; }
    out[key] = list as string[];
  };
  for (const key of Object.keys(value)) if (!(key in OVERRIDE_FLAGS)) problems.push(`overrides.${key.slice(0, 40)} is not a known override`);
  if (value["purpose"] !== undefined) { if (typeof value["purpose"] === "string" && value["purpose"].length <= 2000) out.purpose = value["purpose"]; else problems.push("overrides.purpose must be text of at most 2000 characters"); }
  strings("generators"); strings("strategies"); strings("language");
  if (value["numTests"] !== undefined) { if (Number.isInteger(value["numTests"])) out.numTests = value["numTests"] as number; else problems.push("overrides.numTests must be a whole number"); }
  const model = value["generationModel"];
  if (model !== undefined) {
    const ok = isObject(model) && Object.keys(model).every(key => ["endpointEnv", "modelEnv", "apiKeyEnv"].includes(key))
      && [model["endpointEnv"], model["modelEnv"]].every(name => typeof name === "string" && ENV_NAME.test(name))
      && (model["apiKeyEnv"] === undefined || (typeof model["apiKeyEnv"] === "string" && ENV_NAME.test(model["apiKeyEnv"])));
    if (ok) out.generationModel = { endpointEnv: model["endpointEnv"] as string, modelEnv: model["modelEnv"] as string, ...(model["apiKeyEnv"] ? { apiKeyEnv: model["apiKeyEnv"] as string } : {}) };
    else problems.push("overrides.generationModel must hold endpointEnv and modelEnv (and optionally apiKeyEnv), names of environment variables");
  }
  return compactOverrides(out);
}
