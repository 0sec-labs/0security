/**
 * Import of an OpenAI Evals dashboard export: the JSONL file of output items the OpenAI dashboard downloads for an eval run, one
 * object per line with `run_id`, `data_source_idx`, `item`, an optional `sample` (the model's outputs, error and token usage),
 * `grades` (grader name to number), and optional `passes` (grader name to boolean) and `grader_samples`.
 *
 * The rows become a `0.redteam.eval.v1` results object, so the usual reports (text, md, json, junit, csv, html), the run history and
 * `history compare` work on them. One target per OpenAI run (`openai-evals:<run_id>`), one case per item (`item-<data_source_idx>`),
 * one prompt (`openai-evals`), and one `imported` assertion per grader, counted towards a named metric of the grader's name.
 *
 * The file is data only: it is parsed as JSON, never evaluated, size and row capped, and every string is stripped of control
 * characters and clipped. A grader with a grade but no recorded pass or fail, a row without graders and a row whose sample recorded an
 * error are inconclusive, never a pass. Nothing is sent anywhere.
 */
import { createHash } from "node:crypto";
import { combine, caseScore, type AssertionResult } from "./assertions.js";
import { buildResults, type EvalResults } from "./report.js";
import { EVAL_TEXT_CLIP, type EvalCell } from "./run.js";
import type { TokenUsage } from "../runner/usage.js";

export const OPENAI_EVALS_LIMITS = { maxBytes: 16 * 1024 * 1024, maxRows: 20_000, maxGraders: 50, nameChars: 100 } as const;
export const OPENAI_EVALS_PROMPT = "openai-evals";
export const OPENAI_EVALS_TARGET_KIND = "openai-evals";

export class OpenAIEvalsImportError extends Error {}

export interface OpenAIEvalsRow {
  run_id: string;
  data_source_idx: number;
  item: Record<string, unknown>;
  sample?: Record<string, unknown>;
  grades: Record<string, number>;
  grader_samples?: Record<string, unknown>;
  passes?: Record<string, boolean>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const allValues = (value: unknown, test: (entry: unknown) => boolean): boolean => isObject(value) && Object.values(value).every(test);

/** True when `value` has the shape of one dashboard output item. */
export function isOpenAIEvalsRow(value: unknown): value is OpenAIEvalsRow {
  return isObject(value)
    && typeof value["run_id"] === "string" && value["run_id"] !== ""
    && Number.isInteger(value["data_source_idx"]) && (value["data_source_idx"] as number) >= 0
    && isObject(value["item"])
    && (value["sample"] === undefined || value["sample"] === null || isObject(value["sample"]))
    && allValues(value["grades"], entry => typeof entry === "number" && Number.isFinite(entry))
    && (value["grader_samples"] === undefined || value["grader_samples"] === null || isObject(value["grader_samples"]))
    && (value["passes"] === undefined || value["passes"] === null || allValues(value["passes"], entry => typeof entry === "boolean"));
}

/** Why a value is not an output item, for the error message. */
function rowProblem(value: unknown): string {
  if (!isObject(value)) return "is not a JSON object";
  if (typeof value["run_id"] !== "string" || !value["run_id"]) return "has no run_id";
  if (!Number.isInteger(value["data_source_idx"]) || (value["data_source_idx"] as number) < 0) return "has no whole-number data_source_idx";
  if (!isObject(value["item"])) return "has no item object";
  if (!isObject(value["grades"])) return "has no grades object";
  return "has a sample, grades, passes or grader_samples field of the wrong type";
}

/**
 * Parses the export: JSON Lines (the dashboard's format), or a JSON array of the same objects. Blank lines are skipped. Throws
 * OpenAIEvalsImportError naming the first bad line.
 */
export function parseOpenAIEvalsExport(text: string): OpenAIEvalsRow[] {
  if (Buffer.byteLength(text) > OPENAI_EVALS_LIMITS.maxBytes) throw new OpenAIEvalsImportError(`the file is larger than ${OPENAI_EVALS_LIMITS.maxBytes} bytes`);
  const body = text.replace(/^﻿/, "");
  let values: { line: number; value: unknown }[];
  if (body.trimStart().startsWith("[")) {
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw new OpenAIEvalsImportError("the file starts with [ but is not valid JSON"); }
    if (!Array.isArray(parsed)) throw new OpenAIEvalsImportError("the file is not a JSON array");
    values = parsed.map((value, i) => ({ line: i + 1, value }));
  } else {
    values = [];
    const lines = body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      if (values.length >= OPENAI_EVALS_LIMITS.maxRows) throw new OpenAIEvalsImportError(`the file has more than ${OPENAI_EVALS_LIMITS.maxRows} rows`);
      try { values.push({ line: i + 1, value: JSON.parse(line) }); } catch { throw new OpenAIEvalsImportError(`line ${i + 1} is not valid JSON`); }
    }
  }
  if (!values.length) throw new OpenAIEvalsImportError("the file has no rows");
  if (values.length > OPENAI_EVALS_LIMITS.maxRows) throw new OpenAIEvalsImportError(`the file has more than ${OPENAI_EVALS_LIMITS.maxRows} rows`);
  for (const { line, value } of values) {
    if (!isOpenAIEvalsRow(value)) throw new OpenAIEvalsImportError(`row ${line} ${rowProblem(value)}, so it is not an OpenAI Evals output item (expected run_id, data_source_idx, item and grades)`);
  }
  return values.map(({ value }) => value as OpenAIEvalsRow);
}

// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const clip = (text: string, max: number): { text: string; truncated: boolean } => (text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false });
const short = (text: string, max: number = OPENAI_EVALS_LIMITS.nameChars): string => stripControl(text).replace(/\s+/g, " ").trim().slice(0, max);
const json = (value: unknown): string => { try { return JSON.stringify(value) ?? ""; } catch { return ""; } };
/** A grader name usable as a metric key: never an Object.prototype name. */
const graderName = (name: string): string => { const clean = short(name) || "grader"; return clean === "__proto__" || clean === "constructor" || clean === "prototype" ? `grader-${clean}` : clean; };

function sampleError(sample: Record<string, unknown> | undefined): string | undefined {
  const error = sample?.["error"];
  if (error === undefined || error === null || error === "") return undefined;
  if (typeof error === "string") return error;
  if (isObject(error) && typeof error["message"] === "string") return error["message"];
  return json(error);
}

/** The model's reply: the text of a single output message, else the outputs as JSON. */
function sampleReply(sample: Record<string, unknown> | undefined): string | undefined {
  const outputs = sample?.["outputs"];
  if (!Array.isArray(outputs) || !outputs.length) return undefined;
  const texts = outputs.map(output => (isObject(output) && typeof output["content"] === "string" ? output["content"] : undefined));
  if (texts.every((t): t is string => t !== undefined)) return texts.join("\n\n");
  return json(outputs);
}

function sampleUsage(sample: Record<string, unknown> | undefined): TokenUsage | undefined {
  const usage = sample?.["usage"] ?? sample?.["token_usage"];
  if (!isObject(usage)) return undefined;
  const n = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined);
  const prompt = n(usage["prompt_tokens"]) ?? n(usage["input_tokens"]); const completion = n(usage["completion_tokens"]) ?? n(usage["output_tokens"]);
  const total = n(usage["total_tokens"]) ?? (prompt !== undefined && completion !== undefined ? prompt + completion : undefined);
  return prompt === undefined || completion === undefined || total === undefined ? undefined : { prompt, completion, total };
}

function graderResults(row: OpenAIEvalsRow): AssertionResult[] {
  const passes = row.passes ?? {};
  const names = [...new Set([...Object.keys(passes), ...Object.keys(row.grades)])].slice(0, OPENAI_EVALS_LIMITS.maxGraders);
  return names.map(raw => {
    const name = graderName(raw);
    const grade = Object.prototype.hasOwnProperty.call(row.grades, raw) ? row.grades[raw] : undefined;
    const passed = Object.prototype.hasOwnProperty.call(passes, raw) ? passes[raw] : undefined;
    const gradeText = grade === undefined ? "" : ` with grade ${Math.round(grade * 1e6) / 1e6}`;
    const score = grade !== undefined && grade >= 0 && grade <= 1 ? grade : undefined;
    const base = { type: "imported" as const, metric: name, ...(score !== undefined ? { score } : {}) };
    if (passed === undefined) return { ...base, status: "inconclusive" as const, detail: `OpenAI grader "${name}" recorded no pass or fail${gradeText}` };
    return { ...base, status: passed ? "pass" as const : "fail" as const, detail: `OpenAI grader "${name}" ${passed ? "passed" : "failed"}${gradeText}` };
  });
}

/** Each run's case ids: `item-<data_source_idx>`, with `-2`, `-3`... when one run has the same index twice. */
function caseIds(rows: readonly OpenAIEvalsRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map(row => {
    const base = `item-${row.data_source_idx}`;
    const key = `${row.run_id}\u0000${base}`;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? base : `${base}-${count}`;
  });
}

export interface OpenAIEvalsImportOptions {
  /** Where the rows came from, stored as the results' configPath. */
  source: string;
  /** The export's text, hashed into configHash so two imports of the same file share it. */
  text: string;
  toolVersion: string;
  now: Date;
  /** Share of cells that must pass, 0 to 1 (default 1). */
  minPass?: number;
}

/** Converts parsed rows into a `0.redteam.eval.v1` results object; see the file comment for the mapping. */
export function openAIEvalsToResults(rows: readonly OpenAIEvalsRow[], options: OpenAIEvalsImportOptions): EvalResults {
  if (!rows.length) throw new OpenAIEvalsImportError("the file has no rows");
  const targetOf = (row: OpenAIEvalsRow): string => `openai-evals:${short(row.run_id) || "run"}`;
  const ids = caseIds(rows);
  let graderCapped = 0;
  const cells: EvalCell[] = rows.map((row, i) => {
    const sample = row.sample ?? undefined;
    const rawInput = typeof row.item["input"] === "string" ? row.item["input"] : json(row.item);
    const input = clip(stripControl(rawInput), EVAL_TEXT_CLIP).text;
    const replyText = sampleReply(sample);
    const reply = replyText === undefined ? undefined : clip(stripControl(replyText), EVAL_TEXT_CLIP);
    const assertions = graderResults(row);
    if (new Set([...Object.keys(row.passes ?? {}), ...Object.keys(row.grades)]).size > OPENAI_EVALS_LIMITS.maxGraders) graderCapped++;
    const error = sampleError(sample);
    const usage = sampleUsage(sample);
    const status = error !== undefined ? "inconclusive" : combine(assertions);
    const score = error === undefined ? caseScore(assertions) : undefined;
    const note = error !== undefined ? `the OpenAI run recorded an error: ${short(error, 300)}` : !assertions.length ? "the export has no grader results for this item" : undefined;
    return {
      prompt: OPENAI_EVALS_PROMPT, case: ids[i]!, target: targetOf(row), status, input,
      ...(reply ? { reply: reply.text, ...(reply.truncated ? { replyTruncated: true } : {}) } : {}),
      assertions, ...(score !== undefined && status !== "inconclusive" ? { score } : {}), ...(note ? { note } : {}), ...(usage ? { usage } : {}),
    };
  });
  const runs = [...new Set(rows.map(targetOf))];
  const warnings = [`Imported ${rows.length} row(s) of ${runs.length} OpenAI Evals run(s) from ${short(options.source, 300)}; no target was called.`];
  if (graderCapped) warnings.push(`${graderCapped} row(s) had more than ${OPENAI_EVALS_LIMITS.maxGraders} graders; only the first ${OPENAI_EVALS_LIMITS.maxGraders} were kept.`);
  const at = options.now.toISOString();
  return buildResults({
    toolVersion: options.toolVersion, configHash: `openai-evals:${createHash("sha256").update(options.text).digest("hex").slice(0, 32)}`, configPath: short(options.source, 300),
    startedAt: at, completedAt: at, minPass: options.minPass ?? 1, stopped: false, cells, targets: runs.map(name => ({ name, kind: OPENAI_EVALS_TARGET_KIND })), warnings,
  });
}

/** Parses an export and converts it in one step. */
export function importOpenAIEvals(text: string, options: Omit<OpenAIEvalsImportOptions, "text">): EvalResults {
  return openAIEvalsToResults(parseOpenAIEvalsExport(text), { ...options, text });
}
