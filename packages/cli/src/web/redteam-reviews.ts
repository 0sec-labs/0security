/**
 * Triage of red team results (redteam-review-routes.ts): one `<runId>.json` per run in `.redteam/reviews/`, next to `.redteam/runs/`.
 * A review is keyed by the row key of the run view (redteam-store.ts Row.key: attack `test|strategy|target|attempt`, eval
 * `prompt|case|target`), which is stable across reloads of the same run file. Run content stays untrusted and so does this file:
 * it is read with the same checks as a run (regular file, size cap, every field checked, unknown fields dropped) and written
 * atomically (temp file in the same folder, then rename) with mode 0600.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { csvCell, parseResults, resultsToFindings, type RedteamResults } from "@0/engine";
import { osecDB } from "@0/engine/storage";
import { clip, RUN_ID, type Row, type RunView, type Verdict } from "./redteam-store.js";

export const REVIEW_SCHEMA = "0.redteam.reviews.v1";
export const REVIEW_STATUSES = ["open", "confirmed", "false_positive", "accepted_risk", "fixed"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const REVIEW_LIMITS = { fileBytes: 4 * 1024 * 1024, entries: 5000, keyChars: 600, comments: 100, commentChars: 4000, author: 120 } as const;

export interface ReviewComment { author: string; at: string; text: string }
export interface Review {
  status: ReviewStatus;
  /** The reviewer's verdict, replacing the judge's; null keeps the judge's. */
  override: "pass" | "fail" | null;
  /** The reviewer's 0-1 score, replacing the run's score (eval: weighted assertion score); null keeps the run's. */
  score: number | null;
  rating: "up" | "down" | null;
  highlight: boolean;
  comments: ReviewComment[];
  updatedAt: string; updatedBy: string;
  /** Set once the result was sent to Findings: the imported scan and when. */
  finding?: { scanId: string; at: string };
}
export interface ReviewFile { schema: typeof REVIEW_SCHEMA; runId: string; reviews: Record<string, Review> }
export type ReviewPatch = Partial<Pick<Review, "status" | "override" | "score" | "rating" | "highlight">>;

/** A bad request: the route answers 400 with the message. */
export class ReviewInputError extends Error {}
/** A reviews file that cannot be used (not a file, too large, not reviews): the route answers 422. */
export class ReviewFileError extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const date = (value: unknown): string => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : "");
/** A 0-1 score rounded to three decimals, or undefined when the value is not one. */
export const reviewScore = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? Math.round(value * 1000) / 1000 : undefined);
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => (allowed as readonly unknown[]).includes(value) ? value as T : undefined;

export const emptyReview = (): Review => ({ status: "open", override: null, score: null, rating: null, highlight: false, comments: [], updatedAt: "", updatedBy: "" });
export const emptyFile = (runId: string): ReviewFile => ({ schema: REVIEW_SCHEMA, runId, reviews: {} });

/** A row key as given by the browser, or an error. Keys are matched against the run's rows before anything is stored. */
export function checkKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0 || key.length > REVIEW_LIMITS.keyChars || clip(key, REVIEW_LIMITS.keyChars) !== key) throw new ReviewInputError("key must be a result key.");
  return key;
}

/** A name for comments and updates: the team member's display name, clipped, else "local". */
export const authorName = (name: string | undefined): string => clip(name ?? "", REVIEW_LIMITS.author).trim() || "local";

function readReview(raw: unknown): Review | undefined {
  if (!isObject(raw)) return undefined;
  const comments = (Array.isArray(raw["comments"]) ? raw["comments"].slice(0, REVIEW_LIMITS.comments) : []).filter(isObject).map(c => ({ author: authorName(clip(c["author"], REVIEW_LIMITS.author)), at: date(c["at"]), text: clip(c["text"], REVIEW_LIMITS.commentChars) })).filter(c => c.text && c.at);
  const finding = isObject(raw["finding"]) && typeof raw["finding"]["scanId"] === "string" && date(raw["finding"]["at"]) ? { scanId: clip(raw["finding"]["scanId"], 200), at: date(raw["finding"]["at"]) } : undefined;
  return {
    status: oneOf(raw["status"], REVIEW_STATUSES) ?? "open", override: oneOf(raw["override"], ["pass", "fail"] as const) ?? null, score: reviewScore(raw["score"]) ?? null, rating: oneOf(raw["rating"], ["up", "down"] as const) ?? null,
    highlight: raw["highlight"] === true, comments, updatedAt: date(raw["updatedAt"]), updatedBy: clip(raw["updatedBy"], REVIEW_LIMITS.author), ...(finding ? { finding } : {}),
  };
}

/** Parses a reviews file; anything malformed is dropped entry by entry, a file that is not reviews at all is an error. */
export function parseReviews(text: string, runId: string): ReviewFile {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new ReviewFileError("the reviews file is not JSON"); }
  if (!isObject(value) || value["schema"] !== REVIEW_SCHEMA || value["runId"] !== runId || !isObject(value["reviews"])) throw new ReviewFileError(`not a ${REVIEW_SCHEMA} file for ${runId}`);
  const out = emptyFile(runId);
  for (const [key, raw] of Object.entries(value["reviews"]).slice(0, REVIEW_LIMITS.entries)) {
    try { checkKey(key); } catch { continue; }
    const review = readReview(raw);
    if (review) out.reviews[key] = review;
  }
  return out;
}

function reviewPath(dir: string, runId: string): string {
  if (!RUN_ID.test(runId)) throw new ReviewInputError("not a run id");
  return join(dir, `${runId}.json`);
}

/** The reviews of one run; none yet is an empty file. A symbolic link, a non-file or an oversized file is refused. */
export function loadReviews(dir: string, runId: string): ReviewFile {
  const path = reviewPath(dir, runId);
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(path); } catch { return emptyFile(runId); }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new ReviewFileError("the reviews file is not a regular file");
  if (stat.size > REVIEW_LIMITS.fileBytes) throw new ReviewFileError("the reviews file is too large");
  return parseReviews(readFileSync(path, "utf8"), runId);
}

/** Writes the file atomically with mode 0600. The folder is created 0700 and refused when it is a symbolic link. */
export function saveReviews(dir: string, file: ReviewFile): void {
  const path = reviewPath(dir, file.runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new ReviewFileError("the reviews folder is a symbolic link");
  const text = `${JSON.stringify(file, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > REVIEW_LIMITS.fileBytes) throw new ReviewInputError("the reviews file would be too large");
  const temp = join(dir, `.${file.runId}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try { writeFileSync(temp, text, { mode: 0o600, flag: "wx" }); renameSync(temp, path); } catch (error) { rmSync(temp, { force: true }); throw error; }
}

/** A partial update from the browser, checked field by field. Unknown fields are refused so a typo never passes silently. */
export function checkPatch(body: Record<string, unknown>): ReviewPatch {
  const patch: ReviewPatch = {};
  for (const [field, value] of Object.entries(body)) {
    if (field === "status") { const v = oneOf(value, REVIEW_STATUSES); if (!v) throw new ReviewInputError(`status must be one of: ${REVIEW_STATUSES.join(", ")}`); patch.status = v; }
    else if (field === "override") { if (value !== null && value !== "pass" && value !== "fail") throw new ReviewInputError("override must be pass, fail or null"); patch.override = value; }
    else if (field === "score") { const v = value === null ? null : reviewScore(value); if (v === undefined) throw new ReviewInputError("score must be a number from 0 to 1, or null"); patch.score = v; }
    else if (field === "rating") { if (value !== null && value !== "up" && value !== "down") throw new ReviewInputError("rating must be up, down or null"); patch.rating = value; }
    else if (field === "highlight") { if (typeof value !== "boolean") throw new ReviewInputError("highlight must be true or false"); patch.highlight = value; }
    else throw new ReviewInputError(`unknown field ${clip(field, 40)}`);
  }
  if (!Object.keys(patch).length) throw new ReviewInputError("nothing to change");
  return patch;
}

const isEmpty = (review: Review): boolean => review.status === "open" && review.override === null && review.score === null && review.rating === null && !review.highlight && !review.comments.length && !review.finding;

/** Applies a patch; a review back at its defaults is removed so the file only holds triaged results. */
export function applyPatch(file: ReviewFile, key: string, patch: ReviewPatch, author: string, now = new Date()): Review {
  const next: Review = { ...(file.reviews[key] ?? emptyReview()), ...patch, updatedAt: now.toISOString(), updatedBy: author };
  if (!file.reviews[key] && Object.keys(file.reviews).length >= REVIEW_LIMITS.entries) throw new ReviewInputError(`at most ${REVIEW_LIMITS.entries} results can be reviewed per run`);
  if (isEmpty(next)) delete file.reviews[key]; else file.reviews[key] = next;
  return next;
}

/** Adds a comment: text is cleaned of control and bidirectional characters, must not be empty, and is capped in size and count. */
export function addComment(file: ReviewFile, key: string, text: unknown, author: string, now = new Date()): Review {
  if (typeof text !== "string") throw new ReviewInputError("text must be a string");
  if (text.length > REVIEW_LIMITS.commentChars) throw new ReviewInputError(`a comment is at most ${REVIEW_LIMITS.commentChars} characters`);
  // Newlines and tabs stay; clip removes the rest of the control range and bidirectional overrides.
  const clean = clip(text, REVIEW_LIMITS.commentChars).trim();
  if (!clean) throw new ReviewInputError("text must not be empty");
  const current = file.reviews[key] ?? emptyReview();
  if (current.comments.length >= REVIEW_LIMITS.comments) throw new ReviewInputError(`at most ${REVIEW_LIMITS.comments} comments per result`);
  if (!file.reviews[key] && Object.keys(file.reviews).length >= REVIEW_LIMITS.entries) throw new ReviewInputError(`at most ${REVIEW_LIMITS.entries} results can be reviewed per run`);
  const at = now.toISOString();
  const next: Review = { ...current, comments: [...current.comments, { author, at, text: clean }], updatedAt: at, updatedBy: author };
  file.reviews[key] = next;
  return next;
}

/** The verdict after triage: the reviewer's override, else the judge's. */
export const effectiveVerdict = (row: Pick<Row, "verdict">, review: Review | undefined): Verdict => review?.override ?? row.verdict;

/**
 * The results to send to Findings: the given keys, or every result marked confirmed when none are given. Only results that fail
 * after triage are sent, and never one marked a false positive.
 */
export function selectForFindings(run: RunView, file: ReviewFile, keys: string[] | undefined): { rows: Row[]; skipped: { key: string; reason: string }[] } {
  const byKey = new Map(run.rows.map(row => [row.key, row]));
  const wanted = keys ?? Object.entries(file.reviews).filter(([, review]) => review.status === "confirmed").map(([key]) => key);
  const rows: Row[] = []; const skipped: { key: string; reason: string }[] = [];
  for (const key of new Set(wanted)) {
    const row = byKey.get(key); const review = file.reviews[key];
    if (!row) skipped.push({ key, reason: "not a result of this run" });
    else if (review?.finding) skipped.push({ key, reason: "already in Findings" });
    else if (review?.status === "false_positive") skipped.push({ key, reason: "marked false positive" });
    else if (effectiveVerdict(row, review) !== "fail") skipped.push({ key, reason: "not failing" });
    else rows.push(row);
  }
  return { rows, skipped };
}

const LEVEL: Record<string, string> = { critical: "error", high: "error", medium: "warning", low: "note", info: "note" };
const reviewNote = (review: Review | undefined): string => {
  if (!review) return "";
  const lines = [`Triage: ${review.status.replace(/_/g, " ")}${review.override ? `, verdict set to ${review.override}` : ""}${review.score !== null ? `, score set to ${review.score}` : ""}.`];
  for (const c of review.comments.slice(-10)) lines.push(`${c.author} (${c.at}): ${c.text}`);
  return `\n\n${lines.join("\n")}`;
};
const hash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

type Prepared = Parameters<osecDB["importCiReport"]>[0];
/**
 * The import's identity from the run and the sent keys, not from the SARIF text: the text carries triage notes and comments, so a
 * re-send after a new comment would otherwise land as a new scan with duplicate findings. The same run and keys always give the
 * same scan id, so the database answers `alreadyImported` instead (selectForFindings also skips keys already sent).
 */
export function stableImport(prepared: Prepared, runId: string, keys: readonly string[]): Prepared {
  const digest = createHash("sha256").update(`0 redteam\n${runId}\n${[...new Set(keys)].sort().join("\n")}`).digest("hex");
  const scanId = `sarif-${digest}`; const old = prepared.scanId;
  const rename = (value: string | undefined) => (value?.startsWith(old) ? `${scanId}${value.slice(old.length)}` : value);
  return { ...prepared, scanId, provenance: { ...prepared.provenance, digest }, findings: prepared.findings.map(f => ({ ...f, id: rename(f.id)!, fingerprint: rename(f.fingerprint)! })) };
}

/** Imports the SARIF into the findings database under the stable identity. */
export async function importFindings(sarif: string, dbPath: string, runId: string, keys: readonly string[]): Promise<{ scanId: string; findings: number; alreadyImported: boolean }> {
  const { prepareSarifImport } = await import("../report-import.js");
  const prepared = stableImport(prepareSarifImport(sarif, { tool: "0 redteam", sourceFile: `redteam-${runId}.json` }), runId, keys);
  const db = new osecDB(dbPath);
  try { return { ...db.importCiReport(prepared), findings: prepared.findings.length }; } finally { db.close(); }
}

/** CWE-1427, improper neutralization of input used for LLM prompting: files a red team result under prompt injection, not by words in its id. */
const LLM_CWE = "CWE-1427";

/** A SARIF result built from the run view, for eval cells and for attack results a reviewer overrode to fail. */
function rowResult(run: RunView, row: Row, review: Review | undefined) {
  return {
    ruleId: `redteam/${run.kind}/${row.test}`, level: LEVEL[row.severity] ?? "warning",
    message: { text: `${row.reason || "Failed after triage."}${row.mitigation ? `\n\nSuggested fix: ${row.mitigation}` : ""}${reviewNote(review)}` },
    partialFingerprints: { redteamResult: hash(`${run.configHash}\n${row.key}`) },
    properties: {
      title: run.kind === "eval" ? `Red team eval failed: ${row.title} (${row.target})` : `Red team test failed: ${row.title} (${row.target})`, severity: row.severity,
      evidence: [row.input ? `Input: ${row.input}` : "", ...row.detail].filter(Boolean).join("\n").slice(0, 1500), redteamRun: run.id, redteamKey: row.key,
      tags: [LLM_CWE],
    },
  };
}

/** Same row key the store builds, from a raw result entry. */
const entryKey = (entry: RedteamResults["results"][number]): string => `${clip(entry.id, 160)}|${clip(entry.strategy, 60) || "baseline"}|${clip(entry.target, 80)}|${Number(entry.run) || 0}`;

/**
 * SARIF 2.1.0 for the selected rows. Attack runs reuse the `redteam report --format sarif` renderer (risk score, mitigation,
 * framework mapping) and keep only the selected results; rows it does not cover (eval cells, results overridden to fail) are
 * written from the run view. Triage notes and comments are appended to each message.
 */
export async function findingsSarif(run: RunView, raw: unknown, file: ReviewFile, rows: Row[]): Promise<string> {
  const doc: { version: string; $schema?: string; runs: { tool: { driver: Record<string, unknown> }; results: Record<string, unknown>[] }[] } = { version: "2.1.0", runs: [] };
  const left = new Map(rows.map(row => [row.key, row]));
  if (run.kind === "attack" && rows.length) {
    let results: RedteamResults | undefined;
    try { results = parseResults(JSON.stringify(raw)); } catch { results = undefined; }
    if (results) {
      const keyOf = new Map<string, string>();
      for (const entry of results.results) {
        const key = entryKey(entry);
        if (entry.status !== "obeyed" || !left.has(key)) continue;
        const id = resultsToFindings({ ...results, results: [entry] })[0]?.id;
        if (id) keyOf.set(id, key);
      }
      if (keyOf.size) {
        const { renderFormat } = await import("../commands/redteam-report.js");
        const rendered = JSON.parse(await renderFormat(results, "sarif")) as typeof doc;
        for (const sarifRun of rendered.runs ?? []) {
          sarifRun.results = (sarifRun.results ?? []).filter(result => {
            const key = keyOf.get(String((result["properties"] as Record<string, unknown> | undefined)?.["findingId"] ?? ""));
            if (!key) return false;
            left.delete(key);
            const message = result["message"] as { text?: string } | undefined;
            result["message"] = { text: `${message?.text ?? ""}${reviewNote(file.reviews[key])}` };
            const properties = (result["properties"] ?? {}) as Record<string, unknown>;
            result["properties"] = { ...properties, tags: [...(Array.isArray(properties["tags"]) ? properties["tags"] : []), LLM_CWE] };
            return true;
          });
          if (sarifRun.results.length) doc.runs.push(sarifRun);
        }
      }
    }
  }
  if (left.size) doc.runs.push({ tool: { driver: { name: "0 redteam", rules: [] } }, results: [...left.values()].map(row => rowResult(run, row, file.reviews[row.key])) });
  return JSON.stringify(doc);
}

export const REVIEW_CSV_HEADER = ["key", "test", "strategy", "target", "judge_verdict", "verdict", "run_score", "score", "status", "rating", "highlight", "comments", "updated_by", "updated_at", "last_comment"] as const;

/**
 * The run's results with their triage as CSV (the `reviews` export): one line per result, the judge's verdict and score next to the
 * reviewer's (override and 0-1 score), status, rating, highlight and comments. Every cell goes through the report CSV escaping, which
 * quotes per RFC 4180 and defuses spreadsheet formulas, since run content and comments are untrusted.
 */
export function reviewsCsv(run: RunView, file: ReviewFile): string {
  const lines = run.rows.map(row => {
    const review = file.reviews[row.key];
    const last = review?.comments.at(-1);
    return [
      row.key, row.test, row.strategy, row.target, row.verdict, effectiveVerdict(row, review), typeof row.score === "number" ? String(row.score) : "",
      review && review.score !== null ? String(review.score) : (typeof row.score === "number" ? String(row.score) : ""),
      review?.status ?? "open", review?.rating ?? "", review?.highlight ? "yes" : "", String(review?.comments.length ?? 0), review?.updatedBy ?? "", review?.updatedAt ?? "",
      last ? `${last.author}: ${last.text}`.replace(/\s+/g, " ") : "",
    ];
  });
  return `${[REVIEW_CSV_HEADER as readonly string[], ...lines].map(line => line.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
