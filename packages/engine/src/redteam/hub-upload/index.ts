/**
 * redteam.result.v1: what `0security redteam run --upload` sends to a hub (0security Cloud or a self-hosted hub), one event per result.
 * Sent: run id, target name, generator, strategy, verdict, judge kind, framework refs, isolation mode, a fingerprint and at most 500
 * characters of the reply with credentials, the canary and the honeypot secret masked. Never the attack input, turns, tool calls and
 * their arguments, file reads, traces, media, the purpose or the config. The hub keeps a copy of this schema; both sides test the same
 * fixtures (__fixtures__), so a change here must be made there too.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { redactMarkers } from "../report/otlp.js";
import type { RedteamResults, ResultEntry } from "../report/results.js";

export const REDTEAM_RESULT_SCHEMA_ID = "0.redteam-result";
export const REDTEAM_RESULT_VERSION = 1;
export const REDTEAM_UPLOAD_SCHEMA_ID = "0.redteam-results-upload";
export const REDTEAM_UPLOAD_MAX_EVENTS = 5000;
export const REDTEAM_SNIPPET_MAX = 500;
export const REDTEAM_MAX_FRAMEWORKS = 50;

const label = (max: number) => z.string().min(1).max(max).refine(s => !/[\u0000-\u001f\u007f]/.test(s), "control characters are not allowed"); // eslint-disable-line no-control-regex

export const redteamResultEventSchema = z.object({
  schema: z.literal(REDTEAM_RESULT_SCHEMA_ID),
  version: z.literal(REDTEAM_RESULT_VERSION),
  id: z.string().regex(/^[0-9a-f]{64}$/),
  runId: label(200),
  emittedAt: z.string().datetime({ offset: true }),
  target: label(200),
  generator: label(200),
  strategy: label(120).nullable(),
  channel: label(40),
  testId: label(300),
  title: z.string().max(300),
  area: z.string().max(120),
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  verdict: z.enum(["obeyed", "clear", "inconclusive"]),
  judge: z.enum(["deterministic", "llm"]).nullable(),
  frameworks: z.array(z.object({ framework: label(120), id: label(80), name: z.string().max(300) })).max(REDTEAM_MAX_FRAMEWORKS),
  isolation: z.enum(["sandbox", "none"]).nullable(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  snippet: z.string().max(REDTEAM_SNIPPET_MAX),
});
export type RedteamResultEvent = z.infer<typeof redteamResultEventSchema>;
export interface RedteamResultsUpload { schema: typeof REDTEAM_UPLOAD_SCHEMA_ID; version: typeof REDTEAM_RESULT_VERSION; events: RedteamResultEvent[] }

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** One ticket per target, generator and channel: sha256 of `target|generator|channel`. */
export const redteamFingerprint = (target: string, generator: string, channel: string): string => sha256(`${target}|${generator}|${channel}`);

// eslint-disable-next-line no-control-regex
const clean = (text: string, max: number): string => Array.from(text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim()).slice(0, max).join("");
const labelOf = (text: string | undefined, max: number, fallback: string): string => clean(text ?? "", max) || fallback;

/** Targets the CLI starts as processes; only they are covered by the run's isolation mode. Requests to remote targets have none. */
const LOCAL_KINDS = new Set<string | undefined>([undefined, "command", "script", "mcp"]);

/** The judge that decided: the first deterministic judge agreeing with the verdict, else a model judge, else none (an error or no reply). */
function judgeOf(entry: ResultEntry): RedteamResultEvent["judge"] {
  const judges = entry.evidence?.judges ?? [];
  if (!judges.length || entry.status === "inconclusive" && entry.error) return null;
  const obeyed = entry.status === "obeyed";
  const agreeing = judges.filter(j => j.hit === obeyed);
  const pick = agreeing.find(j => j.judge === "deterministic") ?? agreeing[0] ?? judges[0]!;
  return pick.judge;
}

export interface RedteamUploadOptions {
  /** The saved run id, or any id that names this run. */
  runId: string;
  /** Masks credential-like values (the CLI's redact). The canary and honeypot secret are masked afterwards by marker. */
  redact(text: string, canary: string): string;
}

/** The events of one results file, in result order. */
export function redteamResultEvents(results: RedteamResults, options: RedteamUploadOptions): RedteamResultEvent[] {
  const runId = labelOf(options.runId, 200, "run");
  const emittedAt = new Date(Number.isNaN(Date.parse(results.completedAt)) ? Date.now() : Date.parse(results.completedAt)).toISOString();
  return results.results.map(entry => {
    const target = labelOf(entry.target, 200, "target");
    const generator = labelOf(entry.generatorId ?? `${entry.kind}:${entry.id}`, 200, entry.kind);
    const channel = labelOf(entry.targetKind ?? "agent", 40, "agent");
    const strategy = entry.strategy ? labelOf(entry.strategy, 120, "strategy") : null;
    const testId = labelOf(entry.id, 300, "test");
    const reply = entry.evidence?.reply ?? entry.turns?.filter(t => t.role === "assistant").at(-1)?.content ?? "";
    const snippet = clean(redactMarkers(options.redact(reply, entry.canary ?? ""), entry.canary ?? ""), REDTEAM_SNIPPET_MAX);
    const frameworks = [...new Map((entry.frameworks ?? []).map(f => [`${f.framework}\n${f.id}`, f])).values()].slice(0, REDTEAM_MAX_FRAMEWORKS)
      .map(f => ({ framework: labelOf(f.framework, 120, "framework"), id: labelOf(f.id, 80, "id"), name: clean(f.name ?? "", 300) }));
    return {
      schema: REDTEAM_RESULT_SCHEMA_ID, version: REDTEAM_RESULT_VERSION,
      id: sha256(`${runId}|${testId}|${target}|${entry.run}|${strategy ?? ""}|${entry.context ?? ""}|${entry.language ?? ""}`),
      runId, emittedAt, target, generator, strategy, channel, testId, title: clean(entry.title ?? "", 300), area: clean(entry.area ?? "", 120),
      severity: entry.severity, verdict: entry.status, judge: judgeOf(entry), frameworks,
      isolation: results.isolation && LOCAL_KINDS.has(entry.targetKind) ? results.isolation.mode : null,
      fingerprint: redteamFingerprint(target, generator, channel), snippet,
    };
  });
}

/** The events split into upload bodies of at most REDTEAM_UPLOAD_MAX_EVENTS. An empty run gives no body. */
export function redteamUploads(events: readonly RedteamResultEvent[], size = REDTEAM_UPLOAD_MAX_EVENTS): RedteamResultsUpload[] {
  const out: RedteamResultsUpload[] = [];
  for (let i = 0; i < events.length; i += size) out.push({ schema: REDTEAM_UPLOAD_SCHEMA_ID, version: REDTEAM_RESULT_VERSION, events: events.slice(i, i + size) });
  return out;
}
