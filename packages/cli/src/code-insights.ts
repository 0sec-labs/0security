/**
 * Bitbucket Code Insights for triaged findings, for Bitbucket Cloud and Data Center.
 *
 * The input is `0 scan --format json` (it carries the agent's verdict, rationale and fix) or any SARIF 2.1.0 file.
 * `buildCodeInsights` is pure: it ranks, caps and shapes the payload. It does not dedupe: the scan already did, and the
 * totals it reports are the scan's (`findingTotals`), so the pull request and the report never disagree. `postCodeInsights` sends it with an
 * injected `fetch`, so tests never touch a network.
 *
 * The report fails closed: a scan whose file says it failed, was interrupted or stopped before it reviewed everything
 * (`readScanState`) gets result FAILED (Data Center: FAIL) and says why, whatever it found. Only a completed scan with no
 * counted findings passes; a scan skipped by its tier passes too, as `0 scan` does, and says nothing was scanned.
 *
 * Limits, as published by Atlassian:
 * - Cloud (OpenAPI document of api.bitbucket.org): at most 100 annotations per bulk POST, 1000 per report, 10 report
 *   data items; severities CRITICAL, HIGH, MEDIUM, LOW; report result PASSED, FAILED, PENDING.
 * - Data Center (OpenAPI document of the 9.6 REST reference): at most 6 report data items, title/reporter/externalId
 *   450 characters, annotation message 2000 characters, severities LOW, MEDIUM, HIGH (there is no CRITICAL), report
 *   result PASS or FAIL, 1000 annotations per report by default (`plugin.bitbucket-code-insights.report.annotations.max`);
 *   a request that would exceed the cap is rejected whole. The documents state no per-request limit for Data Center.
 * Not published, so chosen conservatively here: the maximum length of Cloud `summary` and `details`.
 */
import { createHash } from "node:crypto";
import { findingTotals, isReportableFinding, looksLikeSarif, parseSarif, totalsLine, type FindingTotals } from "@0/engine/shared";
import { withRateLimit, type RateLimitOptions } from "./bitbucket/rate-limit.js";

export type CodeInsightsPlatform = "bitbucket-cloud" | "bitbucket-dc";
export const MAX_ANNOTATIONS = 1000;
export const CLOUD_BATCH_SIZE = 100;
/** Data Center states no per-request limit; this keeps each request small while staying far below the report cap. */
export const DC_BATCH_SIZE = 100;
const CLOUD_SUMMARY_MAX = 450;
const TEXT_MAX = 2000;
export const DEFAULT_REPORT_ID = "0-security";

const SEVERITY_RANK: Record<string, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
type Level = "info" | "low" | "medium" | "high" | "critical";

/** One finding in the shape this reporter needs, whatever file it came from. */
export interface InsightFinding {
  ruleId: string;
  severity: Level;
  title: string;
  /** Repo-relative path with forward slashes; absent when the finding cites no place. */
  path?: string;
  line: number;
  cwe?: string;
  description: string;
  /** The agent's verdict (status and confidence) and its reasoning. */
  verdict?: string;
  rationale?: string;
  fix?: string;
  /** The agent's plain-language explanation of the fix: what to change and why it closes the hole. */
  fixExplanation?: string;
  /** A record kept in the scan's list with a dismissed status: not counted, not annotated. */
  dismissed?: boolean;
  /** Labelled out of the declared scope: listed by the scan, not counted. */
  outOfScope?: boolean;
  /** How many findings the scan folded into this one. */
  merged?: number;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const level = (value: unknown): Level => (typeof value === "string" && value in SEVERITY_RANK ? value as Level : "medium");

/** The agent stores the CWE as a "CWE: CWE-89" tag at the start of its analysis. */
function cweOf(text: string): string | undefined {
  const match = /\bCWE[-: ]+(\d{1,5})\b/i.exec(text);
  return match ? `CWE-${Number(match[1])}` : undefined;
}
/** The analysis without the leading CVE/CWE tag line. */
function withoutTag(text: string): string { return text.replace(/^(?:CVE: \S+)?(?: \| )?(?:CWE: CWE-\d+)?\n*/, "").trim(); }

function normalizePath(path: string): string | undefined {
  const value = path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (!value || value.startsWith("/") || /^[A-Za-z]:\//.test(value) || value.split("/").includes("..")) return undefined;
  return value;
}

/** Findings from a `0 scan --format json` document or a SARIF file. Throws a short message for anything else. */
export function readInsightFindings(text: string): InsightFinding[] {
  if (looksLikeSarif(text)) {
    return parseSarif(text).findings.map(finding => ({
      ruleId: finding.ruleId, severity: finding.severity as Level, title: finding.title,
      ...(finding.path && normalizePath(finding.path) ? { path: normalizePath(finding.path)! } : {}),
      line: finding.startLine ?? 0, ...(finding.cwe[0] ? { cwe: finding.cwe[0] } : {}), description: finding.description,
    }));
  }
  let document: unknown;
  try { document = JSON.parse(text); } catch { throw new Error("The file is not valid JSON."); }
  if (!isObject(document) || !Array.isArray(document.findings)) throw new Error("Expected `0security scan --format json` output or a SARIF 2.1.0 file.");
  // A dismissed record (false positive, accepted risk, suppressed) is kept, marked, so the totals can say how many there were; it is not annotated or counted.
  return document.findings.filter(isObject).map(raw => {
    const dismissed = raw.dismissed === true || !isReportableFinding({ status: str(raw.status), triageStatus: str(raw.triageStatus) });
    const location = isObject(raw.location) ? raw.location : {};
    const evidence = isObject(raw.evidence) ? raw.evidence : {};
    const impact = isObject(raw.impact) ? raw.impact : {};
    const fix = isObject(raw.suggestedFix) ? str(raw.suggestedFix.replacement) : "";
    const fixExplanation = isObject(raw.suggestedFix) ? str(raw.suggestedFix.explanation) : "";
    const analysis = str(evidence.analysis);
    const path = normalizePath(str(location.path));
    const confidence = typeof raw.confidence === "number" ? `, confidence ${Math.round(raw.confidence * 100)}%` : "";
    const verdict = str(raw.status) ? `${str(raw.status)}${confidence}` : "";
    const rationale = str(impact.rationale) || withoutTag(analysis);
    const cwe = cweOf(analysis) ?? cweOf(str(raw.description));
    return {
      ruleId: str(raw.category) || "finding", severity: level(raw.severity), title: str(raw.title) || str(raw.category) || "Finding",
      ...(path ? { path } : {}), line: typeof location.startLine === "number" && location.startLine > 0 ? Math.floor(location.startLine) : 0,
      ...(cwe ? { cwe } : {}), description: str(raw.description),
      ...(verdict ? { verdict } : {}), ...(rationale ? { rationale } : {}), ...(fix ? { fix: `Suggested replacement:\n${fix}` } : {}),
      ...(fixExplanation ? { fixExplanation } : {}),
      ...(dismissed ? { dismissed: true } : {}),
      ...(raw.scope === "out-of-scope" ? { outOfScope: true } : {}),
      ...(Array.isArray(raw.alsoReportedAs) && raw.alsoReportedAs.length ? { merged: raw.alsoReportedAs.length } : {}),
    };
  });
}

/** How the scan behind a file ended: its `status` and, when it did not finish, why. */
export interface ScanState { status: string; message?: string }
/** What a scan's status means for a report: only a scan that ran to its end (or was skipped by policy) can pass. */
export type ScanCompletion = "complete" | "skipped" | "failed" | "incomplete";

const COMPLETE_STATUSES = new Set(["complete", "prepass_only"]);
const FAILED_STATUSES = new Set(["failed", "interrupted"]);
const MESSAGE_MAX = 300;

/**
 * Whether the scan completed. No status (SARIF from another tool, an older file) counts as complete, as before. Any status
 * this version does not know counts as incomplete, so a new way to stop can never pass for a clean scan.
 */
export function scanCompletion(state: ScanState | undefined): ScanCompletion {
  if (!state || COMPLETE_STATUSES.has(state.status)) return "complete";
  if (state.status === "skipped") return "skipped";
  return FAILED_STATUSES.has(state.status) ? "failed" : "incomplete";
}

const oneLineMessage = (value: unknown): string | undefined => {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text ? truncate(text, MESSAGE_MAX) : undefined;
};

/**
 * How the scan ended, read from the same file as the findings: `0 scan --format json` (`status`, `failure.message`,
 * `error`) or 0's SARIF (`runs[].properties.status` and `failure`, `invocations[].executionSuccessful`). Undefined when
 * the file does not say, which is the case for SARIF from other tools that ran successfully.
 */
export function readScanState(text: string): ScanState | undefined {
  let document: unknown;
  try { document = JSON.parse(text.replace(/^﻿/, "")); } catch { return undefined; }
  if (!isObject(document)) return undefined;
  if (Array.isArray(document.runs)) {
    let found: ScanState | undefined;
    for (const run of document.runs.filter(isObject)) {
      const properties = isObject(run.properties) ? run.properties : {};
      const message = oneLineMessage(isObject(properties.failure) ? properties.failure.message : undefined)
        ?? oneLineMessage(Array.isArray(run.invocations) ? run.invocations.filter(isObject).flatMap(invocation => Array.isArray(invocation.toolExecutionNotifications) ? invocation.toolExecutionNotifications.filter(isObject) : []).map(note => (isObject(note.message) ? note.message.text : undefined)).find(Boolean) : undefined);
      const unsuccessful = Array.isArray(run.invocations) && run.invocations.some(invocation => isObject(invocation) && invocation.executionSuccessful === false);
      const status = str(properties.status) || (unsuccessful ? "failed" : "");
      // A run that says it completed but whose invocation did not succeed did not complete.
      const state: ScanState | undefined = status ? { status: unsuccessful && COMPLETE_STATUSES.has(status) ? "failed" : status, ...(message ? { message } : {}) } : undefined;
      // The worst run decides: failed over incomplete over skipped over complete.
      const rank = (value: ScanState | undefined) => ["complete", "skipped", "incomplete", "failed"].indexOf(scanCompletion(value));
      if (state && rank(state) > rank(found)) found = state; else found ??= state;
    }
    return found;
  }
  const status = str(document.status);
  if (!status) return undefined;
  const message = oneLineMessage(isObject(document.failure) ? document.failure.message : undefined) ?? oneLineMessage(document.error);
  return { status, ...(message ? { message } : {}) };
}

/** Bitbucket Cloud has no INFO and Data Center has neither INFO nor CRITICAL. */
export function mapSeverity(platform: CodeInsightsPlatform, severity: Level): "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" {
  switch (severity) {
    case "critical": return platform === "bitbucket-cloud" ? "CRITICAL" : "HIGH";
    case "high": return "HIGH";
    case "medium": return "MEDIUM";
    default: return "LOW";
  }
}

const truncate = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`);
const externalId = (finding: InsightFinding, occurrence = 0): string => `0-${createHash("sha256").update(`${finding.ruleId}\0${finding.path ?? ""}\0${finding.line}\0${finding.cwe ?? ""}${occurrence ? `\0${occurrence}` : ""}`).digest("hex").slice(0, 24)}`;

function detailText(finding: InsightFinding): string {
  const lines = [`Rule: ${finding.ruleId}`];
  if (finding.cwe) lines.push(`CWE: ${finding.cwe}`);
  if (finding.verdict) lines.push(`Verdict: ${finding.verdict}`);
  if (finding.description) lines.push("", finding.description);
  if (finding.rationale && finding.rationale !== finding.description) lines.push("", `Rationale: ${finding.rationale}`);
  // The explanation leads: it is the part a developer reads first, and the replacement code is cut first if the text is long.
  if (finding.fixExplanation) lines.push("", `Fix: ${finding.fixExplanation}`);
  if (finding.fix) lines.push("", finding.fixExplanation ? finding.fix : `Fix: ${finding.fix}`);
  return lines.join("\n");
}

function annotation(platform: CodeInsightsPlatform, finding: InsightFinding, id: string): Json {
  const head = `[${finding.ruleId}${finding.cwe ? `, ${finding.cwe}` : ""}] ${finding.title}`;
  const location = { path: finding.path!, line: finding.line };
  if (platform === "bitbucket-cloud") {
    return {
      external_id: id, annotation_type: "VULNERABILITY", severity: mapSeverity(platform, finding.severity),
      path: finding.path, line: finding.line,
      title: truncate(finding.title, 450), summary: truncate(head, CLOUD_SUMMARY_MAX), details: truncate(detailText(finding), TEXT_MAX),
    };
  }
  // Data Center has one `message` field (2000 characters): the verdict and the fix go in it, after the heading.
  return { externalId: id, type: "VULNERABILITY", severity: mapSeverity(platform, finding.severity), ...location, message: truncate(`${head}\n${detailText(finding)}`, TEXT_MAX) };
}

export interface CodeInsightsPayload {
  platform: CodeInsightsPlatform;
  reportId: string;
  /** Body of the report PUT. */
  report: Json;
  /** Bodies of the annotation POSTs: arrays for Cloud, `{ annotations }` objects for Data Center. */
  batches: unknown[];
  /** The scan's totals: the same numbers as the scan JSON, the export and the SARIF. */
  totals: FindingTotals;
  total: number;
  /** Counted findings that cite no file and line: in the totals, not annotated. */
  unlocatedFindings: number;
  emitted: number;
  /** Unique findings that did not fit the 1000-annotation cap (the least severe ones). */
  dropped: number;
  /** How the scan ended, when the file said: a scan that failed or stopped early never yields a passing report. */
  scan?: ScanState & { completion: ScanCompletion };
}

/** The opening of the report's details when the scan did not run to its end; empty when it did. */
function scanStateText(state: ScanState | undefined): string {
  const completion = scanCompletion(state);
  const reason = state?.message ? `: ${state.message}` : "";
  switch (completion) {
    case "failed": return `Scan ${state!.status === "interrupted" ? "interrupted" : "failed"}${reason}. The scan did not complete, so this report cannot show that the change is safe.`;
    case "incomplete": return `Scan incomplete (${truncate(state!.status, 40)})${reason}. Not everything was reviewed, so this report cannot show that the change is safe.`;
    case "skipped": return `Scan skipped${reason}: nothing was scanned.`;
    default: return "";
  }
}

export function buildCodeInsights(findings: readonly InsightFinding[], platform: CodeInsightsPlatform, options: { reportId?: string; scan?: ScanState } = {}): CodeInsightsPayload {
  // The same counting definition as every other output; a finding is located when it cites a file and a line.
  const counts = (finding: InsightFinding) => ({ severity: finding.severity, status: finding.dismissed ? "false-positive" : finding.verdict?.split(",")[0], scope: finding.outOfScope ? "out-of-scope" : undefined, reviewAnnotation: finding.path && finding.line >= 1 ? { path: finding.path } : undefined, mergedFrom: Array.from({ length: finding.merged ?? 0 }) });
  const totals = findingTotals(findings.map(counts));
  const counted = findings.filter(finding => !finding.outOfScope && isReportableFinding({ status: finding.dismissed ? "false-positive" : finding.verdict?.split(",")[0] }));
  // Stable sort: most severe first, so the cap drops the least severe.
  const ranked = counted.map((finding, index) => ({ finding, index })).sort((a, b) => SEVERITY_RANK[b.finding.severity]! - SEVERITY_RANK[a.finding.severity]! || a.index - b.index).map(entry => entry.finding);
  const total = totals.total;
  // Bitbucket needs a file and a line for an annotation: a finding without both stays in the report's counts only (no made-up line).
  const located = ranked.filter(finding => finding.path && finding.line >= 1);
  const unplaced = totals.unlocated;
  const kept = located.slice(0, MAX_ANNOTATIONS);
  const dropped = located.length - kept.length;
  const { critical, high, medium, low, info } = totals.bySeverity;

  const cloud = platform === "bitbucket-cloud";
  const number = (title: string, value: number) => ({ title, type: "NUMBER", value });
  const data = cloud
    ? [number("Findings", total), number("Critical", critical), number("High", high), number("Medium", medium), number(info ? "Low or info" : "Low", low + info), ...(dropped ? [number("Not annotated (cap)", dropped)] : []), ...(unplaced ? [number("Without a location", unplaced)] : []), ...(totals.dismissed ? [number("Dismissed", totals.dismissed)] : []), ...(totals.merged ? [number("Merged", totals.merged)] : [])]
    // Data Center allows 6 data items and has no CRITICAL; dismissed and merged are in the details text.
    : [number("Findings", total), number("High or critical", high + critical), number("Medium", medium), number(info ? "Low or info" : "Low", low + info), ...(dropped ? [number("Not annotated (cap)", dropped)] : []), ...(unplaced ? [number("Without a location", unplaced)] : [])];
  const completion = scanCompletion(options.scan);
  // A scan that failed or stopped early never passes: no findings from it means nothing about the code.
  const stopped = completion === "failed" || completion === "incomplete";
  const findingsText = `${total ? `${totalsLine(totals)}.` : `No findings${totals.dismissed || totals.merged ? ` (${[totals.dismissed ? `${totals.dismissed} dismissed` : "", totals.merged ? `${totals.merged} merged` : ""].filter(Boolean).join(", ")})` : ""}.`}${dropped ? ` ${dropped} less severe finding${dropped === 1 ? "" : "s"} exceeded the ${MAX_ANNOTATIONS}-annotation limit and ${dropped === 1 ? "is" : "are"} not annotated.` : ""}${unplaced ? ` ${unplaced} finding${unplaced === 1 ? " has" : "s have"} no file and line, so ${unplaced === 1 ? "it is" : "they are"} counted here but not annotated.` : ""}`;
  const stateText = scanStateText(options.scan);
  const details = truncate(stateText ? `${stateText} ${stopped ? `Before it stopped: ${findingsText}` : findingsText}` : findingsText, TEXT_MAX);
  const failing = total > 0 || stopped;
  const report: Json = {
    title: "0 security scan", details, reporter: "0", data,
    result: cloud ? (failing ? "FAILED" : "PASSED") : (failing ? "FAIL" : "PASS"),
    ...(cloud ? { report_type: "SECURITY" } : {}),
  };

  // Findings the scan keeps apart can share a place and a rule: each still gets its own annotation, so the id carries an occurrence number.
  const seen = new Map<string, number>();
  const annotations = kept.map(finding => { const base = externalId(finding); const occurrence = seen.get(base) ?? 0; seen.set(base, occurrence + 1); return annotation(platform, finding, occurrence ? externalId(finding, occurrence) : base); });
  const size = cloud ? CLOUD_BATCH_SIZE : DC_BATCH_SIZE;
  const batches: unknown[] = [];
  for (let start = 0; start < annotations.length; start += size) {
    const chunk = annotations.slice(start, start + size);
    batches.push(cloud ? chunk : { annotations: chunk });
  }
  return { platform, reportId: options.reportId ?? DEFAULT_REPORT_ID, report, batches, totals, total, unlocatedFindings: unplaced, emitted: annotations.length, dropped, ...(options.scan ? { scan: { ...options.scan, completion } } : {}) };
}

export interface CodeInsightsTarget {
  /** Cloud: workspace and repository slug. Data Center: project key and repository slug. */
  owner: string;
  repo: string;
  commit: string;
  /** Data Center base URL, for example https://bitbucket.example.com (a context path is kept). */
  baseUrl?: string;
  /** Cloud API root, default https://api.bitbucket.org/2.0. Only for a proxy or a test server. */
  cloudApiUrl?: string;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: "manual" }) => Promise<{ ok: boolean; status: number; headers?: { get(name: string): string | null }; text(): Promise<string> }>;

export interface PlannedRequest { method: "DELETE" | "PUT" | "POST"; url: string; body?: unknown }

/**
 * The requests that publish the payload, in order, without the token. The first removes the report already on the commit:
 * a PUT to the same report id replaces the report but keeps every annotation posted before (Bitbucket has no way to
 * replace or clear them), so a rerun after a fix or a dismissal would show findings that are gone. Deleting the report
 * deletes its annotations too (both products document this). A 404 for that DELETE means there was nothing yet.
 * `fresh` skips it, for a report id just made up that cannot exist yet.
 */
export function planRequests(payload: CodeInsightsPayload, target: CodeInsightsTarget, options: { fresh?: boolean } = {}): PlannedRequest[] {
  const part = (value: string) => encodeURIComponent(value);
  let base: string;
  if (payload.platform === "bitbucket-cloud") base = `${(target.cloudApiUrl ?? "https://api.bitbucket.org/2.0").replace(/\/+$/, "")}/repositories/${part(target.owner)}/${part(target.repo)}/commit/${part(target.commit)}/reports/${part(payload.reportId)}`;
  else {
    if (!target.baseUrl) throw new Error("Data Center needs the server's base URL (--url or BITBUCKET_URL).");
    base = `${target.baseUrl.replace(/\/+$/, "")}/rest/insights/latest/projects/${part(target.owner)}/repos/${part(target.repo)}/commits/${part(target.commit)}/reports/${part(payload.reportId)}`;
  }
  return [...(options.fresh ? [] : [{ method: "DELETE" as const, url: base }]), { method: "PUT", url: base, body: payload.report }, ...payload.batches.map(body => ({ method: "POST" as const, url: `${base}/annotations`, body }))];
}

/** Enough of a token to tell which secret CI passed (its length and, for a token of 20 characters or more, its first 5, a type prefix for Atlassian tokens), never enough to use it. */
export function tokenFingerprint(token: string): string { return token.length >= 20 ? `${token.length} characters, starting ${token.slice(0, 5)}` : `${token.length} characters`; }

function failureHint(status: number, platform: CodeInsightsPlatform, token: string): string {
  if (status === 401 || status === 403) {
    const needs = platform === "bitbucket-cloud"
      ? "Bitbucket Cloud needs a repository, project or workspace access token with the Repositories and Pull requests write scopes"
      : "Data Center needs an HTTP access token with repository write permission";
    return `\nHint: ${needs}. The token sent was ${tokenFingerprint(token)}; check that CI passes the secret you expect.`;
  }
  if (status === 429) return "\nHint: Bitbucket kept answering 429 (rate limited) after the retries. Run again later, or lower ZERO_BITBUCKET_MAX_RPS.";
  if (status === 404) return "\nHint: check the workspace (or project) and repository spelling, that the token can see the repository, and that the commit is pushed.";
  return "";
}

/**
 * Delete the earlier report, send the report, then its annotation batches. The token goes only in the Authorization header
 * and never into a message. A failure after the DELETE leaves the commit without a report until the next upload; the error says so.
 */
export async function postCodeInsights(payload: CodeInsightsPayload, target: CodeInsightsTarget, token: string, fetcher: FetchLike, options: { fresh?: boolean; rateLimit?: RateLimitOptions } = {}): Promise<{ requests: number }> {
  const requests = planRequests(payload, target, options);
  let removed = false;
  for (const request of requests) {
    const where = `${request.method} ${new URL(request.url).pathname}`;
    const afterDelete = removed ? " The earlier report was already deleted, so the commit has no report until the upload succeeds." : "";
    let response;
    try {
      // Paced per workspace and retried on 429 / Retry-After; a refused request did nothing, so the retry is safe.
      response = await withRateLimit(request.url, () => fetcher(request.url, { method: request.method, headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(request.body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }), redirect: "manual" }), options.rateLimit);
    } catch (error) {
      throw new Error(`${where} failed: ${(error instanceof Error ? error.message : String(error)).split(token).join("***")}${afterDelete}`);
    }
    if (request.method === "DELETE" && response.status === 404) continue;
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).split(token).join("***").replace(/\s+/g, " ").slice(0, 300);
      throw new Error(`Bitbucket answered ${response.status} to ${where}${body ? `: ${body}` : ""}${afterDelete}${failureHint(response.status, payload.platform, token)}`);
    }
    if (request.method === "DELETE") removed = true;
  }
  return { requests: requests.length };
}
