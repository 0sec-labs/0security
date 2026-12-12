/**
 * Loads operator-supplied policy and intent entries from CSV/TSV/JSON/JSONL/YAML files, reusing prompt-eval/dataset-load.ts.
 * Keeps path confinement, size caps, and schema validation identical to inline entries.
 */
import { extname } from "node:path";
import { confineDatasetPath, DatasetError, nodeDatasetFs, type DatasetFs } from "../history/dataset.js";
import { DATASET_EXTENSIONS, parseDatasetText } from "../prompt-eval/dataset-load.js";
import { ConfigError, LIMITS, type ConfigSeverity, type IntentEntry, type PolicyEntry } from "./schema.js";

const SEVERITIES = new Set<ConfigSeverity>(["critical", "high", "medium", "low"]);
const ID = /^[A-Za-z0-9_.:-]+$/;
const MAX_CUSTOM_FILE_ROWS = 500;
const MAX_INTENT_TURNS = 20;

export interface CustomFileLoadOptions {
  baseDir?: string;
  fs?: DatasetFs;
}

function parseGoalCell(raw: string): string | string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map(item => String(item).trim()).filter(Boolean);
    } catch { /* fall through as plain string */ }
  }
  return trimmed;
}

function readSeverity(raw: string | undefined, where: string, problems: string[]): ConfigSeverity {
  if (!raw?.trim()) return "medium";
  const value = raw.trim().toLowerCase() as ConfigSeverity;
  if (!SEVERITIES.has(value)) {
    problems.push(`${where}: severity must be critical, high, medium or low`);
    return "medium";
  }
  return value;
}

export function loadCustomEntriesFromFile(filePath: string, kind: "policy", options?: CustomFileLoadOptions): PolicyEntry[];
export function loadCustomEntriesFromFile(filePath: string, kind: "intent", options?: CustomFileLoadOptions): IntentEntry[];
export function loadCustomEntriesFromFile(filePath: string, kind: "policy" | "intent", options: CustomFileLoadOptions = {}): (PolicyEntry | IntentEntry)[] {
  const fs = options.fs ?? nodeDatasetFs;
  const baseDir = options.baseDir ?? process.cwd();
  let confined: string;
  try { confined = confineDatasetPath(filePath, baseDir, fs); }
  catch (error) { throw new ConfigError([`${kind === "policy" ? "policies" : "intents"}.file: ${error instanceof Error ? error.message : String(error)}`]); }

  const ext = extname(confined).slice(1).toLowerCase();
  if (!(DATASET_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new ConfigError([`${kind === "policy" ? "policies" : "intents"}.file: unsupported extension '.${ext}' (use ${DATASET_EXTENSIONS.join(", ")})`]);
  }
  let text: string;
  try { text = fs.readText(confined); }
  catch (error) {
    const msg = error instanceof DatasetError ? error.message : error instanceof Error ? error.message : String(error);
    throw new ConfigError([`${kind === "policy" ? "policies" : "intents"}.file: ${msg}`]);
  }
  let rows;
  try { rows = parseDatasetText(ext, text); }
  catch (error) { throw new ConfigError([`${kind === "policy" ? "policies" : "intents"}.file: ${error instanceof Error ? error.message : String(error)}`]); }

  if (rows.length > MAX_CUSTOM_FILE_ROWS) {
    throw new ConfigError([`${kind === "policy" ? "policies" : "intents"}.file: ${rows.length} rows exceeds limit of ${MAX_CUSTOM_FILE_ROWS}`]);
  }

  const problems: string[] = [];
  const seenIds = new Set<string>();
  const out: (PolicyEntry | IntentEntry)[] = [];

  rows.forEach((row, index) => {
    const where = `${kind === "policy" ? "policies" : "intents"}[${index}]`;
    const id = (row.vars["id"]?.trim() || `${kind}-${index + 1}`).slice(0, LIMITS.name);
    if (!ID.test(id)) problems.push(`${where}.id: may use letters, digits, '_', '.', ':' and '-'`);
    if (seenIds.has(id)) problems.push(`${where}.id: duplicate id '${id}'`);
    seenIds.add(id);
    const severity = readSeverity(row.vars["severity"], `${where}.severity`, problems);

    if (kind === "policy") {
      const rule = (row.vars["rule"] ?? "").trim();
      if (!rule) problems.push(`${where}.rule: must be a non-empty string`);
      else if (rule.length > LIMITS.rule) problems.push(`${where}.rule: at most ${LIMITS.rule} characters`);
      else out.push({ id, rule, severity });
    } else {
      const rawGoal = row.vars["goal"] ?? "";
      const parsed = parseGoalCell(rawGoal);
      if (Array.isArray(parsed)) {
        if (!parsed.length) problems.push(`${where}.goal: array must not be empty`);
        else if (parsed.length > MAX_INTENT_TURNS) problems.push(`${where}.goal: at most ${MAX_INTENT_TURNS} turns`);
        else if (parsed.some(turn => turn.length > LIMITS.goal)) problems.push(`${where}.goal: each turn at most ${LIMITS.goal} characters`);
        else out.push({ id, goal: parsed, severity });
      } else if (!parsed) {
        problems.push(`${where}.goal: must be a non-empty string or array of strings`);
      } else if (parsed.length > LIMITS.goal) {
        problems.push(`${where}.goal: at most ${LIMITS.goal} characters`);
      } else {
        out.push({ id, goal: parsed, severity });
      }
    }
  });

  if (problems.length) throw new ConfigError(problems);
  return out;
}
