/**
 * What GitHub review comments and GitLab merge request threads share: reading the findings (SARIF, or `0 scan --format json`),
 * the lines a change adds, picking the findings on them (most severe first, capped), and rendering each as neutralised markdown.
 * Everything a model wrote (title, message, fix) is untrusted: cut to length and neutralised so it cannot mention people,
 * reference issues, link, embed images or inject HTML; replacement code goes in a fence longer than any backtick run inside it.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { UNTRUSTED_GIT_BASE_CONFIG } from "@0/engine";
import { looksLikeSarif, repoRelativePath } from "@0/engine/shared";
import { neutralise } from "./findings-issues.js";
import { UsageError } from "./output.js";

export const REVIEW_MARKER = "<!-- 0security-review";
const KEY = /^[A-Za-z0-9._\/-]{1,64}$/;
/** The marker of one kind of review (`--key`): two scans in one pipeline keep a review each. */
export const markerOf = (key: string): string => `${REVIEW_MARKER} key=${key} `;
export const supersededOf = (key: string): string => `${markerOf(key)}superseded -->`;
export const DEFAULT_MAX_COMMENTS = 20;
export const MAX_COMMENTS_LIMIT = 50;
const MAX_REPORT_BYTES = 20 * 1024 * 1024;
const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = typeof SEVERITIES[number];
const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
const REF = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}:-]{0,199}$/;

export interface ReviewFinding {
  path: string;
  startLine: number;
  endLine: number;
  severity: Severity;
  title: string;
  ruleId: string;
  cwe?: string;
  description: string;
  fixExplanation?: string;
  fixCode?: string;
}

/** A finding placed on one added line of the change. */
export interface PlacedFinding { finding: ReviewFinding; line: number }
export interface Selection { kept: PlacedFinding[]; outsideDiff: number; overCap: number }

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const str = (value: unknown): string => (typeof value === "string" ? value : "");
const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);
const severityNamed = (value: unknown): Severity | undefined => {
  const named = str(value).toLowerCase();
  return (SEVERITIES as readonly string[]).includes(named) ? named as Severity : undefined;
};
const cweIn = (texts: string[]): string | undefined => {
  const match = texts.map(text => /\bCWE[-_/ ]?0*(\d{1,5})\b/i.exec(text)).find(Boolean);
  return match ? `CWE-${Number(match[1])}` : undefined;
};

function severityOf(result: Json): Severity {
  const properties = isObject(result.properties) ? result.properties : {};
  const named = severityNamed(properties.severity);
  if (named) return named;
  const score = Number(properties["security-severity"]);
  if (Number.isFinite(score) && score > 0) return score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "medium" : "low";
  return result.level === "error" ? "high" : result.level === "note" ? "low" : result.level === "none" ? "info" : "medium";
}

/** A path prefix (the scanned folder, relative to the repository root), or "" for the root. */
export function normalisePrefix(prefix: string | undefined): string {
  const value = (prefix ?? "").replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (value === "" || value === ".") return "";
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.split("/").includes("..")) throw new UsageError("--path-prefix must be a folder inside the repository, relative to its root.");
  return value;
}

/** Findings of a `0 scan --format json` report: located, not dismissed, suppressed, out of scope or already known. */
function readScanJson(log: Json, prefix: string): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const raw of list(log.findings).filter(isObject)) {
    if (raw.dismissed === true || raw.scope === "out-of-scope" || raw.knownStatus === "already-known" || raw.triage !== undefined) continue;
    const location = isObject(raw.location) ? raw.location : {};
    const relative = repoRelativePath(location.path);
    const startLine = positive(location.startLine);
    if (!relative || !startLine) continue;
    const endLine = Math.max(startLine, Math.min(positive(location.endLine) ?? startLine, startLine + 50));
    const fix = isObject(raw.suggestedFix) ? raw.suggestedFix : {};
    const description = str(raw.description);
    const cwe = cweIn([description, str(isObject(raw.evidence) ? raw.evidence.analysis : "")]);
    findings.push({
      path: prefix ? `${prefix}/${relative}` : relative, startLine, endLine, severity: severityNamed(raw.severity) ?? "medium",
      title: str(raw.title) || str(raw.category) || "Finding", ruleId: str(raw.category) || "finding", ...(cwe ? { cwe } : {}), description,
      ...(str(fix.explanation).trim() ? { fixExplanation: str(fix.explanation) } : {}), ...(str(fix.replacement).trim() ? { fixCode: str(fix.replacement) } : {}),
    });
  }
  return findings;
}

/**
 * Findings that could get a comment: located in a file, not suppressed, not labelled out of scope or already known.
 * Reads SARIF 2.1.0 or the JSON report of `0 scan --format json`. Throws a short message for anything else.
 */
export function readReviewFindings(text: string, prefix = ""): ReviewFinding[] {
  const clean = text.replace(/^﻿/, "");
  if (!looksLikeSarif(clean)) {
    let document: unknown;
    try { document = JSON.parse(clean); } catch { document = undefined; }
    if (isObject(document) && Array.isArray(document.findings) && document.schemaVersion !== undefined) return readScanJson(document, prefix);
    throw new UsageError("Expected a SARIF 2.1.0 file or a 0security JSON report, for example from `0security scan --format sarif -o scan.sarif`.");
  }
  const log = JSON.parse(clean) as Json;
  const findings: ReviewFinding[] = [];
  for (const run of list(log.runs).filter(isObject)) {
    const rules = new Map(list(isObject(run.tool) && isObject(run.tool.driver) ? run.tool.driver.rules : []).filter(isObject).map(rule => [str(rule.id), rule] as const));
    for (const result of list(run.results).filter(isObject)) {
      const kind = str(result.kind);
      if (kind && kind !== "fail") continue;
      if (list(result.suppressions).some(entry => isObject(entry) && (entry.status === undefined || entry.status === "accepted"))) continue;
      const properties = isObject(result.properties) ? result.properties : {};
      if (properties.scope === "out-of-scope" || properties.knownStatus === "already-known" || properties.syntheticLocation === true) continue;
      const physical = list(result.locations).filter(isObject).map(location => location.physicalLocation).find(isObject);
      const artifact = physical && isObject(physical.artifactLocation) ? physical.artifactLocation : undefined;
      const region = physical && isObject(physical.region) ? physical.region : undefined;
      const relative = repoRelativePath(artifact?.uri);
      const startLine = positive(region?.startLine);
      if (!relative || !startLine) continue;
      const endLine = Math.max(startLine, Math.min(positive(region?.endLine) ?? startLine, startLine + 50));
      const ruleId = str(result.ruleId) || "finding";
      const rule = rules.get(ruleId);
      const message = str(isObject(result.message) ? result.message.text : "");
      const title = str(properties.title) || message.split("\n").find(line => line.trim()) || str(isObject(rule?.shortDescription) ? rule.shortDescription.text : "") || ruleId;
      const fix = list(result.fixes).find(isObject);
      const replacement = fix ? list(fix.artifactChanges).filter(isObject).flatMap(change => list(change.replacements)).find(isObject) : undefined;
      const fixCode = replacement && isObject(replacement.insertedContent) ? str(replacement.insertedContent.text) : "";
      const fixExplanation = str(properties.fixExplanation) || (fix && isObject(fix.description) ? str(fix.description.text) : "");
      const cwe = cweIn([...list(properties.tags), ...list(isObject(rule?.properties) ? rule.properties.tags : [])].map(str));
      findings.push({
        path: prefix ? `${prefix}/${relative}` : relative, startLine, endLine, severity: severityOf(result), title, ruleId,
        ...(cwe ? { cwe } : {}), description: message,
        ...(fixExplanation.trim() ? { fixExplanation } : {}), ...(fixCode.trim() ? { fixCode } : {}),
      });
    }
  }
  return findings;
}

/** Lines each file adds, from a unified diff (`git diff`, or the diff of one file from the host with `file` set). */
export function addedLines(diff: string, file?: string, into: Map<string, Set<number>> = new Map()): Map<string, Set<number>> {
  let path = file;
  let line = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) { path = undefined; inHunk = false; continue; }
    if (!inHunk && raw.startsWith("+++ ")) {
      const name = raw.slice(4).replace(/\t.*$/, "");
      path = name === "/dev/null" ? undefined : repoRelativePath(name.replace(/^b\//, ""));
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { line = Number(hunk[1]); inHunk = true; continue; }
    if (!inHunk || !path) continue;
    if (raw.startsWith("+")) { let set = into.get(path); if (!set) into.set(path, set = new Set()); set.add(line++); }
    else if (raw.startsWith(" ")) line++;
    else if (!raw.startsWith("-") && !raw.startsWith("\\")) inHunk = false;
  }
  return into;
}

/** Model text over several lines: each line neutralised (no mentions, references, links, images or HTML), the whole capped. */
export function neutraliseBlock(text: string, max: number, maxLines = 12): string {
  const capped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  const lines = capped.replace(/\r\n?/g, "\n").split("\n").map(line => neutralise(line, max)).filter((line, index, all) => line || (index > 0 && all[index - 1]));
  return (lines.length > maxLines ? [...lines.slice(0, maxLines), "…"] : lines).join("\n").trim();
}

/** Code in a fence no backtick run inside it can close; control and direction characters removed, length capped. */
export function fenced(code: string, maxChars = 1500, maxLines = 30): string {
  // eslint-disable-next-line no-control-regex
  let text = code.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, "");
  const lines = text.split("\n");
  if (lines.length > maxLines) text = `${lines.slice(0, maxLines).join("\n")}\n…`;
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…`;
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

const label = (severity: Severity): string => `${severity[0]!.toUpperCase()}${severity.slice(1)}`;
const ruleSpan = (ruleId: string): string => `\`${ruleId.replace(/[`\s]/g, "").replace(/[^\w./:-]/g, "_").slice(0, 80) || "finding"}\``;

export function renderComment(finding: ReviewFinding): string {
  const parts = [`**${label(finding.severity)}**: ${neutralise(finding.title, 200)}`, `${ruleSpan(finding.ruleId)}${finding.cwe ? ` ${finding.cwe}` : ""}`];
  const description = finding.description.trim() !== finding.title.trim() ? neutraliseBlock(finding.description, 600, 6) : "";
  if (description) parts.push(description);
  if (finding.fixExplanation) parts.push(`**Fix:** ${neutraliseBlock(finding.fixExplanation, 800, 8)}`);
  if (finding.fixCode) parts.push(fenced(finding.fixCode));
  parts.push("<sub>0security, model-written: check before applying.</sub>");
  return parts.join("\n\n");
}

/** Findings on added lines (the first added line of each range), most severe first, one per path, line and rule, at most `max`. Pure. */
export function selectOnDiff(findings: ReviewFinding[], changed: Map<string, Set<number>>, max = DEFAULT_MAX_COMMENTS): Selection {
  const onDiff: PlacedFinding[] = [];
  for (const finding of findings) {
    const added = changed.get(finding.path);
    let line: number | undefined;
    for (let at = finding.startLine; added && at <= finding.endLine; at++) if (added.has(at)) { line = at; break; }
    if (line !== undefined) onDiff.push({ finding, line });
  }
  onDiff.sort((a, b) => SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity] || a.finding.path.localeCompare(b.finding.path) || a.line - b.line);
  const seen = new Set<string>();
  const unique = onDiff.filter(({ finding, line }) => { const key = `${finding.path}\0${line}\0${finding.ruleId}`; if (seen.has(key)) return false; seen.add(key); return true; });
  const kept = unique.slice(0, max);
  return { kept, outsideDiff: findings.length - onDiff.length, overCap: unique.length - kept.length };
}

export const digestOf = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/** `--max` and `--key`, checked. */
export function capAndKey(options: { max?: string; key?: string }): { max: number; key: string } {
  const max = options.max === undefined ? DEFAULT_MAX_COMMENTS : Number(options.max);
  if (!Number.isInteger(max) || max < 1 || max > MAX_COMMENTS_LIMIT) throw new UsageError(`--max must be a whole number from 1 to ${MAX_COMMENTS_LIMIT}.`);
  const key = options.key ?? "scan";
  if (!KEY.test(key)) throw new UsageError("--key may hold letters, digits, dots, dashes, underscores and slashes (at most 64).");
  return { max, key };
}

/** The working tree against the base, as `0 scan --diff` compares it. */
export async function changedFromGit(base: string, git: (args: string[]) => Promise<string>): Promise<Map<string, Set<number>>> {
  if (!REF.test(base) || base.includes("..")) throw new UsageError("--diff-base must be a git ref such as origin/main or HEAD~1.");
  return addedLines(await git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", base, "--"]));
}

const exec = promisify(execFile);
export const runGit = async (args: string[]): Promise<string> => (await exec("git", [...UNTRUSTED_GIT_BASE_CONFIG, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
export function readReport(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) throw new UsageError("The findings file must be a regular file of at most 20 MB.");
  return readFileSync(path, "utf8");
}
