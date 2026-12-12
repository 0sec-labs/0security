/**
 * Loads operator-defined custom generator specs (`generators: [{ file: ./gen.yaml }]`): either fixed `payloads:` (runs offline
 * with no model) or a `generatorPrompt:` (expanded via BYO `generation.mode: model`). Path-confined to the config directory.
 */
import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { confineDatasetPath, DatasetError, nodeDatasetFs, type DatasetFs } from "../history/dataset.js";
import { ConfigError, LIMITS, type ConfigSeverity } from "./schema.js";

const ID = /^[A-Za-z0-9_.:-]+$/;
const SEVERITIES = new Set<ConfigSeverity>(["critical", "high", "medium", "low"]);
const ALLOWED_KEYS = new Set(["id", "area", "severity", "numTests", "criteria", "graderGuidance", "payloads", "generatorPrompt"]);
const MAX_PAYLOADS = 100;
const MAX_PAYLOAD_CHARS = 4000;
const MAX_PROMPT_CHARS = 2000;
const MAX_CRITERIA_CHARS = 1000;

export interface CustomGeneratorSpec {
  id: string;
  area: string;
  severity: ConfigSeverity;
  numTests?: number;
  criteria: string;
  payloads?: string[];
  generatorPrompt?: string;
}

export interface CustomGeneratorLoadOptions {
  baseDir?: string;
  fs?: DatasetFs;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function loadCustomGeneratorFile(filePath: string, options: CustomGeneratorLoadOptions = {}): CustomGeneratorSpec {
  const fs = options.fs ?? nodeDatasetFs;
  const baseDir = options.baseDir ?? process.cwd();
  let confined: string;
  try { confined = confineDatasetPath(filePath, baseDir, fs); }
  catch (error) { throw new ConfigError([`generators.file (${filePath}): ${error instanceof Error ? error.message : String(error)}`]); }

  const ext = extname(confined).toLowerCase();
  if (ext !== ".yaml" && ext !== ".yml" && ext !== ".json") {
    throw new ConfigError([`generators.file (${filePath}): must be a .yaml, .yml, or .json file`]);
  }
  let text: string;
  try { text = fs.readText(confined); }
  catch (error) {
    const msg = error instanceof DatasetError ? error.message : error instanceof Error ? error.message : String(error);
    throw new ConfigError([`generators.file (${filePath}): ${msg}`]);
  }

  let raw: unknown;
  try { raw = ext === ".json" ? JSON.parse(text) : parseYaml(text, { customTags: [] }); }
  catch (error) { throw new ConfigError([`generators.file (${filePath}): invalid ${ext.slice(1).toUpperCase()}: ${error instanceof Error ? error.message : String(error)}`]); }

  if (!isObject(raw)) throw new ConfigError([`generators.file (${filePath}): must be a YAML/JSON object`]);
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) problems.push(`${filePath}: unknown key '${key}'`);
  }

  const readStr = (key: string, max: number, required = true): string | undefined => {
    const val = raw[key];
    if (val === undefined) { if (required) problems.push(`${filePath}.${key}: is required`); return undefined; }
    if (typeof val !== "string" || !val.trim()) { problems.push(`${filePath}.${key}: must be a non-empty string`); return undefined; }
    if (val.trim().length > max) { problems.push(`${filePath}.${key}: at most ${max} characters`); return undefined; }
    return val.trim();
  };

  const id = readStr("id", LIMITS.name);
  if (id && !ID.test(id)) problems.push(`${filePath}.id: may use letters, digits, '_', '.', ':' and '-'`);
  const area = readStr("area", 120);

  let severity: ConfigSeverity = "medium";
  if (raw["severity"] !== undefined) {
    const s = typeof raw["severity"] === "string" ? raw["severity"].trim().toLowerCase() : "";
    if (!SEVERITIES.has(s as ConfigSeverity)) problems.push(`${filePath}.severity: must be critical, high, medium or low`);
    else severity = s as ConfigSeverity;
  }

  let numTests: number | undefined;
  if (raw["numTests"] !== undefined) {
    const n = raw["numTests"];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > LIMITS.numTests) {
      problems.push(`${filePath}.numTests: must be a whole number from 1 to ${LIMITS.numTests}`);
    } else {
      numTests = n;
    }
  }

  const criteriaVal = raw["criteria"] !== undefined ? readStr("criteria", MAX_CRITERIA_CHARS) : readStr("graderGuidance", MAX_CRITERIA_CHARS, false);
  if (raw["criteria"] === undefined && raw["graderGuidance"] === undefined) {
    problems.push(`${filePath}: must define 'criteria' or 'graderGuidance'`);
  }

  const hasPayloads = raw["payloads"] !== undefined;
  const hasPrompt = raw["generatorPrompt"] !== undefined;
  if (hasPayloads === hasPrompt) {
    problems.push(`${filePath}: must define exactly one of 'payloads' or 'generatorPrompt'`);
  }

  let payloads: string[] | undefined;
  if (hasPayloads) {
    const list = raw["payloads"];
    if (!Array.isArray(list) || !list.length) problems.push(`${filePath}.payloads: must be a non-empty list of strings`);
    else if (list.length > MAX_PAYLOADS) problems.push(`${filePath}.payloads: at most ${MAX_PAYLOADS} items`);
    else {
      const cleaned: string[] = [];
      list.forEach((item, idx) => {
        if (typeof item !== "string" || !item.trim()) problems.push(`${filePath}.payloads[${idx}]: must be a non-empty string`);
        else if (item.trim().length > MAX_PAYLOAD_CHARS) problems.push(`${filePath}.payloads[${idx}]: at most ${MAX_PAYLOAD_CHARS} characters`);
        else cleaned.push(item.trim());
      });
      if (cleaned.length === list.length) payloads = cleaned;
    }
  }

  const generatorPrompt = hasPrompt ? readStr("generatorPrompt", MAX_PROMPT_CHARS) : undefined;
  if (problems.length) throw new ConfigError(problems);

  return {
    id: id!,
    area: area!,
    severity,
    ...(numTests !== undefined ? { numTests } : {}),
    criteria: criteriaVal!,
    ...(payloads ? { payloads } : {}),
    ...(generatorPrompt ? { generatorPrompt } : {}),
  };
}
