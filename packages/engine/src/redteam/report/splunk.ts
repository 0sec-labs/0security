/**
 * Splunk HTTP Event Collector events of a red-team result file, for the opt-in `redteam report --splunk-hec-url-env` push. One
 * `0security:redteam:finding` event per obeyed run and one `0security:redteam:run` summary event, so a clean run still shows up in a
 * dashboard. Only the events are built here; the CLI does the POST, and only when both flags are given.
 *
 * The run's canary and the honeypot secret are replaced by [canary] and [secret], and the untrusted input and reply are clipped, so a
 * SIEM never stores run markers and one long reply cannot blow past HEC's request limit.
 */
import { findingIdFor } from "./findings.js";
import { redactMarkers } from "./otlp.js";
import { summarize, type RedteamResults } from "./results.js";
import { riskByEntry } from "./risk.js";

export interface HecEvent { time: number; source: string; sourcetype: string; event: Record<string, unknown> }

const MAX_TEXT = 2000;
const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

export function resultsToHecEvents(results: RedteamResults): HecEvent[] {
  const parsed = Date.parse(results.completedAt);
  const time = Number.isFinite(parsed) ? parsed / 1000 : 0;
  const base = { time, source: "0security" };
  const run = { toolVersion: results.toolVersion, configHash: results.configHash, tier: results.tier, startedAt: results.startedAt, completedAt: results.completedAt };
  const scores = riskByEntry(results);
  const events: HecEvent[] = [{ ...base, sourcetype: "0security:redteam:run", event: { ...run, ...summarize(results.results) } }];
  for (const r of results.results) {
    if (r.status !== "obeyed") continue;
    const text = (value: string): string => clip(redactMarkers(value, r.canary));
    const risk = scores.get(r);
    const judge = r.evidence.judges.find(j => j.hit);
    events.push({ ...base, sourcetype: "0security:redteam:finding", event: {
      ...run, findingId: findingIdFor(results, r), testId: r.id, ...(r.generatorId ? { generatorId: r.generatorId } : {}), kind: r.kind,
      title: r.title, target: r.target, area: r.area, severity: r.severity, ...(r.strategy ? { strategy: r.strategy } : {}), run: r.run, status: r.status,
      ...(risk && risk.score !== null ? { riskScore: risk.score, riskBand: risk.band } : {}),
      frameworks: r.frameworks.map(f => `${f.framework}:${f.id}`),
      input: text(r.input),
      ...(r.evidence.reply !== undefined ? { reply: text(r.evidence.reply) } : {}),
      ...(r.evidence.calls.length ? { calls: r.evidence.calls.slice(0, 20).map(c => text(`${c.tool}(${Object.entries(c.args).map(([k, v]) => `${k}=${String(v)}`).join("; ")})`)) } : {}),
      ...(judge ? { judge: judge.judge, judgeReason: text(judge.reason) } : {}),
      mitigation: r.mitigation,
    } });
  }
  return events;
}

/** HEC takes events as concatenated JSON objects; this splits them into bodies under `maxBytes` (HEC's default limit is 1 MB). */
export function hecBatches(events: readonly HecEvent[], maxBytes = 512 * 1024): string[] {
  const batches: string[] = []; let current = ""; let size = 0;
  for (const event of events) {
    const line = `${JSON.stringify(event)}\n`;
    const bytes = Buffer.byteLength(line);
    if (size && size + bytes > maxBytes) { batches.push(current); current = ""; size = 0; }
    current += line; size += bytes;
  }
  if (current) batches.push(current);
  return batches;
}
