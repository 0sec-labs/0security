/** One immutable event per assignment revision. Concurrent claims compete for the same revision,
 * including across console processes. Only matched results of a visible run can address a task. */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createFileOnce } from "@0/engine/shared";
import { redact } from "../commands/redteam-run.js";
import { WebRequestError } from "./dashboard-http.js";
import { runTrace } from "./redteam-routes.js";
import { ReviewFileError, ReviewInputError } from "./redteam-reviews.js";
import { clip, rawResults, RUN_ID, type Row, type RunView } from "./redteam-store.js";
import { teamVisible } from "./redteam-teams.js";

export interface ReviewIdentity {
  workspaceId: string; userId: string; permissions: readonly string[]; teams?: readonly string[] | null;
}
const LOCAL: ReviewIdentity = { workspaceId: "", userId: "local", permissions: ["workspace.read", "findings.triage"] };
const MAX_EVENTS = 100;
const ACTIONS = ["claim", "assign", "complete", "reopen", "release"] as const;
type Action = typeof ACTIONS[number];
interface Event { actor: string; at: string; action: Action; assignee: string | null; runId: string }
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && clip(value, 256) === value;
const conflict = () => new WebRequestError("Assignment changed. Refresh before trying again.", 409);

function events(dir: string, name: string): Event[] {
  const history: Event[] = [];
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (!folder) return history;
  if (!folder.isDirectory()) throw new ReviewFileError("Invalid review folder.");
  for (let i = 0; i < MAX_EVENTS; i++) {
    const path = join(dir, name + "." + i + ".json");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) break;
    const invalid = new ReviewFileError("Invalid assignment history.");
    if (!stat.isFile() || stat.size > 4096) throw invalid;
    let event: Event;
    try { event = JSON.parse(readFileSync(path, "utf8")) as Event; } catch { throw invalid; }
    if (!event || !ACTIONS.includes(event.action) || !validId(event.actor) || (event.assignee !== null && !validId(event.assignee)) ||
      typeof event.runId !== "string" || !RUN_ID.test(event.runId) || typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))) throw invalid;
    history.push({ actor: event.actor, at: event.at, action: event.action, assignee: event.assignee, runId: event.runId });
  }
  return history;
}

function sources(runsDir: string, run: RunView, row: Row) {
  const options = [{ value: "case", label: "Case" }];
  const raw = rawResults(runsDir, run.id) as { cells?: unknown[]; matrix?: unknown[] };
  if (!raw) throw new ReviewFileError("Run is unavailable.");
  const cell = run.kind === "eval" ? (Array.isArray(raw.cells) ? raw.cells : raw.matrix)?.[run.rows.indexOf(row)] as { turns?: unknown[]; reply?: unknown; input?: unknown } | undefined : undefined;
  const turns = cell?.turns ?? row.turns;
  if (Array.isArray(turns) && turns.length) options.push({ value: "conversation", label: "Conversation" });
  const traceId = run.production?.traces.find(t => t.traceId === row.test)?.traceId ?? row.traceId;
  if (traceId) {
    options.push({ value: "trace", label: "Trace" });
    const trace = runTrace(runsDir, run, traceId);
    for (const scope of trace?.resourceSpans.flatMap(r => r.scopeSpans) ?? []) {
      for (const span of scope.spans) {
        if (options.length >= 503) break;
        if (span.traceId === traceId && /^[a-f0-9]{16}$/.test(span.spanId)) options.push({ value: "span-" + span.spanId, label: "Span · " + redact(clip(span.name, 80), "") + " · " + span.spanId });
      }
    }
  }
  // A different answer to the same case needs a fresh review. Never store the prompt or reply in the audit log.
  return { options, traceId, evidence: [cell?.input ?? row.input, cell?.reply ?? row.detail, turns] };
}

export function assignment(dir: string, runsDir: string, run: RunView, row: Row, query: URLSearchParams,
  lookup: ((id?: string) => ReviewIdentity | null) | undefined, body?: Record<string, unknown>) {
  const actor = lookup ? lookup() : LOCAL;
  const allowed = (member: ReviewIdentity) => member.permissions.includes("workspace.read") && teamVisible(run.team, member.teams ?? null);
  if (!actor || !allowed(actor) || !validId(actor.userId)) throw new WebRequestError("Review access required.", 403);
  const writable = actor.permissions.includes("findings.triage");
  if (body && !writable) throw new WebRequestError("Triage permission required.", 403);
  const source = query.get("source") ?? "case";
  const policy = query.get("policy") ?? "quality";
  const { options, traceId, evidence } = sources(runsDir, run, row);
  if (!["quality", "safety"].includes(policy) || !options.some(option => option.value === source)) throw new ReviewInputError("Unknown review policy or source.");
  const identity = [actor.workspaceId, run.team, run.kind, run.configHash, row.key, policy, source, source === "case" || source === "conversation" ? null : traceId, evidence];
  const name = "assignment-" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const history = events(dir, name);
  if (body) {
    if (body["revision"] !== history.length) throw conflict();
    if (history.length >= MAX_EVENTS) throw new ReviewInputError("Assignment history is full.");
    const action = body["action"] as Action;
    if (!ACTIONS.includes(action)) throw new ReviewInputError("Unknown assignment action.");
    const previous = history.at(-1);
    let assignee = previous?.assignee ?? null;
    if ((previous?.action === "complete") !== (action === "reopen")) throw conflict();
    if (action === "claim") {
      if (assignee) throw conflict();
      assignee = actor.userId;
    } else if (action === "assign") {
      const id = body["assignee"];
      const member = validId(id) && id === actor.userId ? actor : validId(id) ? lookup?.(id) : null;
      if (!member || member.userId !== id || actor.workspaceId !== member.workspaceId || !allowed(member) || !member.permissions.includes("findings.triage")) throw new ReviewInputError("Choose a reviewer with access to this result.");
      if (assignee === member.userId) throw conflict();
      assignee = member.userId;
    } else if (action === "release") {
      if (!assignee) throw conflict();
      assignee = null;
    } else if (action === "complete" && actor.userId !== assignee) throw new WebRequestError("Only the assigned reviewer can complete this review.", 403);
    const event = { action, actor: actor.userId, assignee, at: new Date().toISOString(), runId: run.id };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new ReviewFileError("Invalid review folder.");
    if (!createFileOnce(join(dir, name + "." + history.length + ".json"), JSON.stringify(event))) throw conflict();
    history.push(event);
  }
  return { history, options, writable, me: actor.userId, team: Boolean(lookup) };
}
