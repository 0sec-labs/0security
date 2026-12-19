/** Closed inactivity windows within one project export. No mutable state crosses runs. */
import { createHash } from "node:crypto";
import { wasClipped, type ReceivedSpan } from "./decode.js";
import type { EvalCell } from "../prompt-eval/run.js";
import type { ScorableTrace, SelectionStats } from "./score.js";

export interface SessionSpec {
  project: string;
  revision: string;
  attribute: string;
  idleSeconds: number;
  asOf?: string;
}

export function readSessionSpec(raw: unknown, problems: string[], where = "tracing.score.session"): SessionSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${where}: must be a mapping`);
    return undefined;
  }
  const before = problems.length;
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!["project", "revision", "attribute", "idleSeconds", "asOf"].includes(key)) problems.push(`${where}: unknown key ${key.slice(0, 40)}`);
  }
  for (const key of ["project", "revision", "attribute"]) {
    const pattern = key === "attribute" ? /^[A-Za-z0-9_.:/-]{1,128}$/ : /^[A-Za-z0-9_.-]{1,64}$/;
    if (typeof obj[key] !== "string" || !pattern.test(obj[key])) problems.push(`${where}.${key}: invalid or missing identifier`);
  }
  const idle = obj["idleSeconds"];
  if (typeof idle !== "number" || !Number.isInteger(idle) || idle < 1 || idle > 86400) problems.push(`${where}.idleSeconds: expected an integer between 1 and 86400`);
  const at = obj["asOf"];
  if (at !== undefined && (typeof at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(at) ||
      !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z"))) {
    problems.push(`${where}.asOf: expected a UTC timestamp like 2026-01-01T00:00:00Z`);
  }
  return problems.length === before ? raw as SessionSpec : undefined;
}

interface WindowRecord {
  id: string;
  traceIds: string[];
  startedAt: string;
  closedAt: string;
}
export interface SessionSummary extends Required<SessionSpec> {
  configHash: string;
  excludedTraces: number;
  pendingTraces: number;
  windows: Array<WindowRecord & { status: EvalCell["status"]; passed: number }>;
}

const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const iso = (timestamp: bigint) => new Date(Number(timestamp / 1_000_000n)).toISOString();

function readTurn(spans: ReceivedSpan[], attribute: string, cutoff: bigint) {
  let key: string | undefined;
  let start = cutoff, end = 0n;
  const clean: ReceivedSpan[] = [];
  for (const span of spans) {
    if (![span.startTimeUnixNano, span.endTimeUnixNano].every(t => /^\d{1,20}$/.test(t))) return;
    const from = BigInt(span.startTimeUnixNano), to = BigInt(span.endTimeUnixNano);
    if (!from || to < from || to > cutoff) return;
    if (from < start) start = from;
    if (to > end) end = to;
    const attributes = { ...span.attributes };
    const id = attributes[attribute];
    if (id !== undefined) {
      if (typeof id !== "string" || !id.trim() || id.length > 256 || wasClipped(attribute, id) || (key && key !== id)) return;
      key = id;
      delete attributes[attribute];
    }
    const logs = span.logs?.map(log => {
      const attrs = { ...log.attributes };
      delete attrs[attribute];
      return { ...log, attributes: attrs };
    });
    clean.push({ ...span, attributes, ...(logs ? { logs } : {}) });
  }
  if (!key) return;
  // The extractor's stable time sort now resolves equal timestamps by span ID.
  clean.sort((a, b) => a.spanId.localeCompare(b.spanId));
  return { key, start, end, clean };
}

interface Selection {
  decode: (id: string, spans: ReceivedSpan[]) => ScorableTrace;
  matches: (trace: ScorableTrace) => boolean;
  sample: (id: string) => boolean;
  maxTraces: number;
}

/** Never run a judge on a partial session because a per-trace filter or cap discarded turns. */
export function pickSessions(groups: Map<string, ReceivedSpan[]>, spec: SessionSpec, now: Date, selection: Selection) {
  const asOf = spec.asOf ?? now.toISOString();
  const cutoff = BigInt(Date.parse(asOf)) * 1_000_000n;
  const idle = BigInt(spec.idleSeconds) * 1_000_000_000n;
  let excludedTraces = 0, pendingTraces = 0;
  const turns = [];
  for (const [id, spans] of groups) {
    const turn = readTurn(spans, spec.attribute, cutoff);
    if (!turn) { excludedTraces++; continue; }
    turns.push({ ...turn, id });
  }
  turns.sort((a, b) => a.start === b.start ? a.id.localeCompare(b.id) : a.start < b.start ? -1 : 1);
  const active = new Map<string, number>();
  const windows: Array<{ id: string; start: bigint; end: bigint; turns: typeof turns }> = [];
  for (const turn of turns) {
    let current = windows[active.get(turn.key) ?? -1];
    if (!current || turn.start >= current.end + idle) {
      current = { id: digest(spec.project, turn.key, turn.id), start: turn.start, end: turn.end, turns: [] };
      active.set(turn.key, windows.push(current) - 1);
    }
    current.turns.push(turn);
    if (turn.end > current.end) current.end = turn.end;
  }
  const stats: SelectionStats = { seen: groups.size, selected: 0, filtered: excludedTraces, noOutput: 0, overCap: 0, sampledOut: 0 };
  const selected: ScorableTrace[] = [];
  const closed: WindowRecord[] = [];
  for (const window of windows) {
    const count = window.turns.length;
    if (window.end + idle > cutoff) { pendingTraces += count; stats.filtered += count; continue; }
    const traces = window.turns.map(turn => selection.decode(turn.id, turn.clean));
    if (!traces.every(selection.matches)) { stats.filtered += count; continue; }
    if (traces.some(trace => !trace.output)) {
      const missing = traces.filter(trace => !trace.output).length;
      stats.noOutput += missing;
      stats.filtered += count - missing;
      continue;
    }
    if (!selection.sample(window.id)) { stats.sampledOut += count; continue; }
    if (selected.length + count > selection.maxTraces) { stats.overCap += count; continue; }
    selected.push(...traces);
    closed.push({ id: window.id, traceIds: traces.map(t => t.traceId), startedAt: iso(window.start), closedAt: iso(window.end + idle) });
  }
  stats.selected = selected.length;
  function summarize(cells: EvalCell[], configHash: string): SessionSummary {
    const verdicts = new Map(cells.map(cell => [cell.case, cell.status]));
    return { ...spec, asOf, configHash, excludedTraces, pendingTraces, windows: closed.map(window => {
      const statuses = window.traceIds.map(id => verdicts.get(id));
      const passed = statuses.filter(status => status === "pass").length;
      return { ...window, passed, status: statuses.includes("fail") ? "fail" : passed === statuses.length ? "pass" : "inconclusive" };
    }) };
  }
  return { selected, stats, summarize };
}
