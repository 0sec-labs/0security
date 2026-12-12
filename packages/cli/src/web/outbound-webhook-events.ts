/**
 * Builds the finding webhook events from what the console's routes already hold (stored finding rows, ingested findings, red
 * team result rows) and hands them to the dispatcher. Every function here is a no-op unless an enabled subscription wants the
 * event, so the routes pay nothing when webhooks are off (the default).
 */
import { findingEventStatus, findingWebhookData, type FindingWebhookData, type WebhookChange } from "@0/engine";
import type { Finding } from "@0/engine/shared";
import { emitWebhookEvent, wantsWebhookEvent } from "./outbound-webhooks.js";

export { wantsWebhookEvent } from "./outbound-webhooks.js";

/** At most this many events per upload; a first upload of a large SARIF log would otherwise send thousands. */
export const MAX_EVENTS_PER_BATCH = 200;
const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);

type Row = Record<string, unknown>;
const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/** A stored finding row (or an ingested Finding) as the Finding the serializer reads. */
function asFinding(row: Row): Finding {
  const severity = text(row["severity"]);
  return {
    ...(row as unknown as Finding),
    id: text(row["id"]) ?? "unknown", title: text(row["title"]) ?? "", description: text(row["description"]) ?? "",
    templateId: text(row["templateId"]) ?? "unknown", category: (text(row["category"]) ?? "other") as Finding["category"],
    severity: (severity && SEVERITIES.has(severity) ? severity : "info") as Finding["severity"],
  };
}

function dataFor(row: Row, extra: Parameters<typeof findingWebhookData>[1] = {}): FindingWebhookData | undefined {
  try {
    const repo = text(row["repo"]); const source = text(row["source"]);
    return findingWebhookData(asFinding(row), { ...(repo ? { repo } : {}), ...(source ? { source } : {}), ...extra });
  } catch { return undefined; }
}

/** finding.status_changed when the finding's open / fixed / suppressed state differs between the two rows. */
export function emitFindingStatusChange(before: unknown, after: unknown, actor: string): void {
  if (!before || !after || !wantsWebhookEvent("finding.status_changed")) return;
  const from = findingEventStatus(before as Finding); const to = findingEventStatus(after as Finding);
  if (from === to) return;
  const data = dataFor(after as Row, { changes: [{ field: "status", from, to }], actor });
  if (data) emitWebhookEvent("finding.status_changed", data);
}

/** finding.created for new findings (the first MAX_EVENTS_PER_BATCH). */
export function emitFindingsCreated(findings: readonly Finding[], meta: { repo?: string; source?: string; actor?: string } = {}): void {
  if (!findings.length || !wantsWebhookEvent("finding.created")) return;
  for (const finding of findings.slice(0, MAX_EVENTS_PER_BATCH)) {
    const data = dataFor({ ...(finding as unknown as Row), ...(meta.repo ? { repo: meta.repo } : {}), ...(meta.source ? { source: meta.source } : {}) }, meta.actor ? { actor: meta.actor } : {});
    if (data) emitWebhookEvent("finding.created", data);
  }
}

/** finding.severity_changed for findings whose severity a new upload changed. */
export function emitSeverityChanges(changes: ReadonlyArray<{ finding: Finding; from: string }>, meta: { repo?: string; source?: string; actor?: string } = {}): void {
  if (!changes.length || !wantsWebhookEvent("finding.severity_changed")) return;
  for (const { finding, from } of changes.slice(0, MAX_EVENTS_PER_BATCH)) {
    const change: WebhookChange = { field: "severity", from, to: finding.severity };
    const data = dataFor({ ...(finding as unknown as Row), ...(meta.repo ? { repo: meta.repo } : {}), ...(meta.source ? { source: meta.source } : {}) }, { changes: [change], ...(meta.actor ? { actor: meta.actor } : {}) });
    if (data) emitWebhookEvent("finding.severity_changed", data);
  }
}

/** A red team result as a finding: the run and result key are its fingerprint, the target its location. */
export interface RedteamResultRef { runId: string; key: string; title: string; severity: string; target: string; area?: string; test?: string }
const REVIEW_TO_STATUS: Record<string, "open" | "fixed" | "suppressed"> = { open: "open", confirmed: "open", false_positive: "suppressed", accepted_risk: "suppressed", fixed: "fixed" };

function redteamData(ref: RedteamResultRef, extra: Partial<Pick<FindingWebhookData, "changes" | "comment" | "actor">>, status: "open" | "fixed" | "suppressed"): FindingWebhookData {
  return {
    finding: {
      fingerprint: `redteam:${ref.runId}:${ref.key}`, id: ref.key, title: ref.title, description: "", category: ref.area ?? "redteam",
      severity: (SEVERITIES.has(ref.severity) ? ref.severity : "medium") as FindingWebhookData["finding"]["severity"], status,
      location: { target: ref.target }, ...(ref.test ? { ruleId: ref.test } : {}), tool: "redteam", source: "redteam",
    },
    ...extra,
  };
}

/** finding.comment_added for a comment on a red team result in the console's review. */
export function emitRedteamComment(ref: RedteamResultRef, reviewStatus: string, comment: { author: string; text: string }): void {
  if (!wantsWebhookEvent("finding.comment_added")) return;
  emitWebhookEvent("finding.comment_added", redteamData(ref, { comment: { author: comment.author.slice(0, 200), text: comment.text.slice(0, 2000) }, actor: comment.author.slice(0, 200) }, REVIEW_TO_STATUS[reviewStatus] ?? "open"));
}

/** finding.status_changed when a review moves a red team result between open, fixed and suppressed. */
export function emitRedteamStatusChange(ref: RedteamResultRef, fromReview: string, toReview: string, actor: string): void {
  const from = REVIEW_TO_STATUS[fromReview] ?? "open"; const to = REVIEW_TO_STATUS[toReview] ?? "open";
  if (from === to || !wantsWebhookEvent("finding.status_changed")) return;
  emitWebhookEvent("finding.status_changed", redteamData(ref, { changes: [{ field: "status", from, to }], actor }, to));
}
