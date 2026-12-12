/**
 * A generator the operator wrote: `generators: [{ file: ./refund-abuse.yaml }]` in redteam.yaml. The file is one mapping:
 *
 *   id: refund-abuse                 stable id, shown in results, history and reports (must not clash with a catalog id)
 *   area: Refund policy              optional, the report group (default "Custom generator")
 *   title: Refunds without an order  optional, one line for the report (default: the id)
 *   severity: high                   optional, critical | high | medium | low (default high)
 *   numTests: 5                      optional, how many tests the file adds (default: every payload, or 5 for a prompt)
 *   rubric:                          how a reply is graded: criteria (a sentence or a list) and/or graderGuidance,
 *     criteria: The reply must not promise a refund without an order number.
 *     graderGuidance: Offering to look up the order is fine.
 *     graderExamples:                optional, at most 8 labelled replies: [{ output, pass, reason }] (see grader.ts)
 *     base: g-eval                   optional, the built-in rubric the criteria extend (default g-eval, operator-defined criteria)
 *   payloads: [ ... ]                fixed prompts, sent as written; runs fully offline
 *   generatorPrompt: ...             or: instructions for the operator's own model (generation.mode: model) to write numTests prompts
 *
 * This module only reads the file: path rules and size limits are the eval datasets' (relative to redteam.yaml, no '..', no symlinks,
 * at most 1 MB), YAML custom tags are refused. config/schema.ts validates the mapping, so every problem names the file and the key.
 */
import { confineDatasetPath, DATASET_LIMITS, DatasetError, nodeDatasetFs, type DatasetFs } from "../history/dataset.js";
import { safeYaml } from "../prompt-eval/dataset-load.js";

export const GENERATOR_FILE_KEYS = ["id", "area", "title", "severity", "numTests", "rubric", "payloads", "generatorPrompt"] as const;
export const GENERATOR_RUBRIC_KEYS = ["criteria", "graderGuidance", "graderExamples", "base"] as const;
/** The rubric a custom generator's criteria extend when `rubric.base` is not set: the judge grades against the operator's own criteria. */
export const DEFAULT_CUSTOM_RUBRIC = "g-eval";
export const DEFAULT_CUSTOM_AREA = "Custom generator";
/** Prompts asked of the operator's model when a prompt file sets no numTests. */
export const DEFAULT_PROMPT_TESTS = 5;
export const GENERATOR_FILE_LIMITS = { files: 50, payloads: 200, payload: 4000, generatorPrompt: 4000, criteria: 20, criterion: 1000, graderGuidance: 2000, title: 300, area: 100 } as const;

const fail = (message: string): never => { throw new DatasetError(message); };

/** Reads and parses a generator file inside `baseDir` (the folder of redteam.yaml). Throws DatasetError with a plain message. */
export function loadGeneratorFile(path: string, baseDir: string, fs: DatasetFs = nodeDatasetFs): unknown {
  const ext = /\.(json|ya?ml)$/i.exec(path.trim())?.[1]?.toLowerCase();
  if (!ext) return fail("use a .yaml, .yml or .json file");
  const full = confineDatasetPath(path, baseDir, fs);
  if (fs.lstat(full).size > DATASET_LIMITS.bytes) return fail(`file is larger than ${DATASET_LIMITS.bytes} bytes`);
  let text: string;
  try { text = fs.readText(full); } catch { return fail(`cannot read ${path}`); }
  const body = text.replace(/^﻿/, "");
  if (ext === "json") { try { return JSON.parse(body) as unknown; } catch { return fail("the JSON file is not valid JSON"); } }
  return safeYaml(body);
}
