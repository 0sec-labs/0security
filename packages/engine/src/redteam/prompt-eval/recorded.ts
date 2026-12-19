/**
 * Recorded replies for `redteam evals --model-outputs`: grades replies captured earlier (by another tool, a log or a saved results
 * file) against the cases' assertions, with no call to any target. The file is untrusted JSON; this module only reads data from it.
 * Three shapes are accepted:
 *   ["reply", ...] or [{ output, id? }, ...]   each output is graded against every case, as its own column (no prompt was sent)
 *   [{ case, output, prompt?, target? }, ...]  each output is graded for that case (and prompt, or every prompt when left out)
 *   a `0.redteam.eval.v1` results file         its cells are re-graded (replies there are already cleaned and clipped)
 * Model-graded assertions still need the judge the config names; everything else is graded on this machine.
 */
import { EVAL_TEXT_CLIP, selectedCell, type EvalCell, type EvalSendResult, type EvalTargetRun } from "./run.js";
import { EVAL_LIMITS, type EvalsConfig } from "./schema.js";
import type { EvalSpan } from "./assertions/spans.js";
import type { ModelToolCall } from "../runner/tool-calls.js";

export const RECORDED_LIMITS = { entries: 2000, output: EVAL_LIMITS.maxLength, name: 64 } as const;
/** The target name replies are recorded under when the file does not name one. */
export const RECORDED_TARGET = "recorded";

export class RecordedRepliesError extends Error {}

/**
 * One recorded reply. `toolCalls` and `spans` come only from callers that build replies in code (production trace scoring, see
 * ../tracing/score.ts); a model outputs file cannot set them. The tool-call and span checks read them like a live target's.
 */
export interface RecordedReply { output: string; costUsd?: number; latencyMs?: number; toolCalls?: ModelToolCall[]; spans?: EvalSpan[] }
export type RecordedReplies =
  /** Unkeyed outputs: each becomes a column graded against every case. */
  | { mode: "outputs"; outputs: (RecordedReply & { id: string })[]; notes: string[] }
  /** Keyed replies: each is graded for one case (and prompt) under its target name. */
  | { mode: "cells"; cells: (RecordedReply & { case: string; prompt?: string; target: string })[]; notes: string[] };

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (message: string): never => { throw new RecordedRepliesError(message); };

function id(value: unknown, where: string): string {
  if (typeof value !== "string" || !ID.test(value)) return fail(`${where} must be an id of letters, digits, '_', '.', ':' and '-' (at most 64)`);
  return value;
}
function name(value: unknown, where: string): string {
  if (value === undefined) return RECORDED_TARGET;
  if (typeof value !== "string" || !value.trim() || value.length > RECORDED_LIMITS.name || CONTROL.test(value)) return fail(`${where} must be a short name without control characters`);
  return value;
}
function output(value: unknown, where: string): string {
  if (typeof value !== "string") return fail(`${where} must be a string`);
  if (value.length > RECORDED_LIMITS.output) return fail(`${where} is longer than ${RECORDED_LIMITS.output} characters`);
  return value;
}
function measures(entry: Record<string, unknown>, where: string): { costUsd?: number; latencyMs?: number } {
  const out: { costUsd?: number; latencyMs?: number } = {};
  for (const key of ["costUsd", "latencyMs"] as const) {
    const value = entry[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(`${where}.${key} must be a number of 0 or more`);
    out[key] = value as number;
  }
  return out;
}
const KEYS = ["output", "id", "case", "prompt", "target", "costUsd", "latencyMs", "tags"];

/** Reads the JSON text of a model outputs file. Throws RecordedRepliesError naming the bad entry. */
export function parseRecordedReplies(text: string): RecordedReplies {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return fail("is not valid JSON (expected a list of outputs, a list of { case, output } records, or a redteam evals results file)"); }
  if (isObject(raw) && Array.isArray(raw["cells"])) return fromResults(raw["cells"]);
  if (!Array.isArray(raw)) return fail("must be a JSON list of outputs, a list of { case, output } records, or a redteam evals results file");
  if (!raw.length) return fail("has no outputs");
  if (raw.length > RECORDED_LIMITS.entries) return fail(`has more than ${RECORDED_LIMITS.entries} entries`);
  const keyed = raw.map(entry => isObject(entry) && entry["case"] !== undefined);
  if (keyed.some(Boolean) && !keyed.every(Boolean)) return fail("mixes entries with and without `case`; either every entry names its case, or none does");
  if (keyed[0]) {
    const cells = raw.map((entry, index) => {
      const where = `entry ${index + 1}`;
      const e = entry as Record<string, unknown>;
      for (const key of Object.keys(e)) if (!KEYS.includes(key) || key === "id") fail(`${where}.${key.slice(0, 40)}: unknown key (allowed: output, case, prompt, target, costUsd, latencyMs, tags)`);
      return { output: output(e["output"], `${where}.output`), case: id(e["case"], `${where}.case`), ...(e["prompt"] !== undefined ? { prompt: id(e["prompt"], `${where}.prompt`) } : {}), target: name(e["target"], `${where}.target`), ...measures(e, where) };
    });
    const seen = new Set<string>();
    for (const cell of cells) {
      const key = `${cell.target}\u0000${cell.prompt ?? "*"}\u0000${cell.case}`;
      if (seen.has(key)) fail(`has two replies for case ${cell.case}${cell.prompt ? `, prompt ${cell.prompt}` : ""} and target ${cell.target}`);
      seen.add(key);
    }
    return { mode: "cells", cells, notes: [] };
  }
  const outputs = raw.map((entry, index) => {
    const where = `entry ${index + 1}`;
    if (typeof entry === "string") return { id: `output-${index + 1}`, output: output(entry, where) };
    if (!isObject(entry)) return fail(`${where} must be a string or an object with an output`);
    for (const key of Object.keys(entry)) if (!["output", "id", "tags", "costUsd", "latencyMs"].includes(key)) fail(`${where}.${key.slice(0, 40)}: unknown key (allowed: output, id, costUsd, latencyMs, tags)`);
    return { id: entry["id"] === undefined ? `output-${index + 1}` : id(entry["id"], `${where}.id`), output: output(entry["output"], `${where}.output`), ...measures(entry, where) };
  });
  const ids = new Set<string>();
  for (const o of outputs) { if (ids.has(o.id)) fail(`has two outputs with id ${o.id}`); ids.add(o.id); }
  return { mode: "outputs", outputs, notes: [] };
}

/** The cells of a saved results file. Errored cells have no reply and are left out; transformed replies are left out (the raw reply was not kept). */
function fromResults(rawCells: unknown[]): RecordedReplies {
  if (rawCells.length > RECORDED_LIMITS.entries) return fail(`has more than ${RECORDED_LIMITS.entries} cells`);
  const cells: Extract<RecordedReplies, { mode: "cells" }>["cells"] = [];
  let noReply = 0, transformed = 0, clipped = 0;
  rawCells.forEach((entry, index) => {
    const where = `cells[${index}]`;
    if (!isObject(entry)) fail(`${where} must be an object`);
    const cell = entry as Partial<EvalCell> & Record<string, unknown>;
    if (typeof cell.reply !== "string") { noReply++; return; }
    if (cell.transformed) { transformed++; return; }
    if (cell.replyTruncated) clipped++;
    cells.push({ output: output(cell.reply, `${where}.reply`), case: id(cell.case, `${where}.case`), prompt: id(cell.prompt, `${where}.prompt`), target: name(cell.target, `${where}.target`), ...(typeof cell.costUsd === "number" && Number.isFinite(cell.costUsd) && cell.costUsd >= 0 ? { costUsd: cell.costUsd } : {}), ...(typeof cell.latencyMs === "number" && Number.isFinite(cell.latencyMs) && cell.latencyMs >= 0 ? { latencyMs: cell.latencyMs } : {}) });
  });
  if (!cells.length) return fail("has no cell with a reply to grade");
  const notes: string[] = ["replies from a results file were cleaned and clipped when they were saved; they are graded as saved"];
  if (noReply) notes.push(`${noReply} cell(s) of the results file had no reply and were left out`);
  if (transformed) notes.push(`${transformed} cell(s) of the results file held a transformed reply (the raw reply was not saved) and were left out`);
  if (clipped) notes.push(`${clipped} reply(s) in the results file were clipped to ${EVAL_TEXT_CLIP} characters when saved`);
  return { mode: "cells", cells, notes };
}

export interface RecordedPlan {
  /** The evals to run: in outputs mode the prompts are replaced by one column per output. */
  evals: EvalsConfig;
  targets: EvalTargetRun[];
  /** Coverage is computed after selecting prompts, cases and any saved-run subset. */
  countMissing?: (selected: EvalsConfig, include?: RecordedPlan["include"]) => number;
  /** Keeps only the cells that have a recorded reply (cells mode). */
  include?: (cell: { prompt: string; case: string; target: string }) => boolean;
  notes: string[];
}

/** Turns recorded replies into targets that replay them. Nothing here calls a target or the network. */
export function planRecorded(evals: EvalsConfig, replies: RecordedReplies, { deferCoverage = false } = {}): RecordedPlan {
  const notes = [...replies.notes];
  const replay = (target: string, lookup: (context: { case: string; prompt: string }) => RecordedReply | undefined): EvalTargetRun => ({
    name: target, kind: "recorded", recorded: true,
    send: async (_prompt, context): Promise<EvalSendResult> => {
      const found = context ? lookup(context) : undefined;
      return found ? { ok: true, reply: found.output, ...(found.costUsd !== undefined ? { costUsd: found.costUsd } : {}), ...(found.latencyMs !== undefined ? { latencyMs: found.latencyMs } : {}), ...(found.toolCalls ? { toolCalls: found.toolCalls } : {}), ...(found.spans ? { spans: found.spans } : {}) } : { ok: false, error: "no recorded reply for this cell" };
    },
  });
  if (replies.mode === "outputs") {
    const byId = new Map(replies.outputs.map(o => [o.id, o]));
    // No prompt was sent for an unkeyed output: the column's "prompt" is a label without placeholders, so nothing is rendered into it.
    const prompts = replies.outputs.map(o => ({ id: o.id, template: `(recorded output ${o.id})` }));
    return { evals: { ...evals, prompts }, targets: [replay(RECORDED_TARGET, context => byId.get(context.prompt))], notes };
  }
  const key = (target: string, prompt: string, caseId: string): string => `${target}\u0000${prompt}\u0000${caseId}`;
  const map = new Map<string, RecordedReply>();
  for (const cell of replies.cells) map.set(key(cell.target, cell.prompt ?? "*", cell.case), cell);
  const find = (target: string, prompt: string, caseId: string): RecordedReply | undefined => map.get(key(target, prompt, caseId)) ?? map.get(key(target, "*", caseId));
  const promptIds = new Set(evals.prompts.map(p => p.id)); const caseIds = new Set(evals.cases.map(c => c.id));
  const unmatched = replies.cells.filter(cell => !caseIds.has(cell.case) || (cell.prompt !== undefined && !promptIds.has(cell.prompt))).length;
  if (unmatched) notes.push(`${unmatched} recorded repl${unmatched === 1 ? "y matches" : "ies match"} no case and prompt of the evals and ${unmatched === 1 ? "was" : "were"} not graded`);
  const names = [...new Set(replies.cells.map(cell => cell.target))];
  const include = (cell: { prompt: string; case: string; target: string }): boolean => find(cell.target, cell.prompt, cell.case) !== undefined;
  const countMissing = (selected: EvalsConfig, filter?: RecordedPlan["include"]): number => {
    let missing = 0;
    for (const target of names) for (const c of selected.cases) for (const p of selected.prompts) {
      if (selectedCell(c, target, p) && !find(target, p.id, c.id) && (!filter || filter({ target, case: c.id, prompt: p.id }))) missing++;
    }
    return missing;
  };
  const missing = deferCoverage ? 0 : countMissing(evals);
  if (missing) notes.push(`${missing} cell(s) have no recorded reply and were skipped`);
  return { evals, targets: names.map(target => replay(target, context => find(target, context.prompt, context.case))), include, countMissing, notes };
}
