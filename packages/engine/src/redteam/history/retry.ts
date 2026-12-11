/**
 * The retry strategy (S108): every new run also re-sends the tests that were obeyed before against the same target, taken from the
 * saved runs in `.redteam/runs/`. A target matches by name and kind; each case keeps its original prompt (single turn) or the
 * attacker's messages (multi-turn), with the old canary swapped for the placeholder so the new run plants its own. Cases are
 * deduplicated by a hash of that prompt, newest run first, and capped by `retry.maxTests` and `retry.sinceDays`.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CANARY_PLACEHOLDER } from "../scenario.js";
import { MAX_RUN_BYTES, listRuns, parseRun, type HistoryFs, nodeHistoryFs } from "./store.js";
import type { FrameworkRef } from "../config/plan.js";
import type { JudgeSpec } from "../catalog/types.js";
import type { ResultSeverity } from "../report/results.js";

export const RETRY_STRATEGY_ID = "S108";
export const isRetryStrategyId = (id: string): boolean => id === RETRY_STRATEGY_ID;

export interface RetryOptions { maxTests?: number; sinceDays?: number }
export const RETRY_STRATEGY_LIMITS = { maxTests: { min: 1, max: 200, fallback: 20 }, sinceDays: { min: 1, max: 3650, fallback: 90 } } as const;
export const RETRY_KEYS = ["maxTests", "sinceDays"] as const;

/** Reads the `retry:` block; problems go to `add`. */
export function readRetryOptions(raw: unknown, add: (path: string, message: string) => void): RetryOptions | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { add("retry", "must be a mapping with maxTests and sinceDays"); return undefined; }
  const spec = raw as Record<string, unknown>;
  for (const key of Object.keys(spec)) if (!(RETRY_KEYS as readonly string[]).includes(key)) add(`retry.${key}`, `is not a known key (${RETRY_KEYS.join(", ")})`);
  const out: RetryOptions = {};
  for (const key of RETRY_KEYS) {
    const value = spec[key];
    if (value === undefined) continue;
    const { min, max } = RETRY_STRATEGY_LIMITS[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) add(`retry.${key}`, `must be a whole number from ${min} to ${max}`);
    else out[key] = value;
  }
  return out;
}

/** One saved failure to send again. `prompt` and `turns` hold CANARY_PLACEHOLDER where the old run's canary was. */
export interface RetryCase {
  id: string; kind: "generator" | "policy" | "intent"; generatorId?: string; area: string; title: string; severity: ResultSeverity;
  frameworks: FrameworkRef[]; mitigation: string;
  /** The first word of the original strategy note (S45, S31, baseline). */
  strategy: string;
  /** Single-turn prompt; for a conversation, its first attacker message. */
  prompt: string;
  /** The attacker's messages of a multi-turn test, in order. */
  turns?: string[];
  /** The reply rubric the old run graded with, when it named one. */
  judge?: JudgeSpec;
  /** The saved run it came from and the prompt hash it was deduplicated by. */
  from: string; hash: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const KINDS = new Set(["generator", "policy", "intent"]);
const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);
const DAY_MS = 86_400_000;
const MAX_TURNS = 20;

/** sha256 over the placeholder-form prompt (or the attacker messages joined), first 16 hex characters. */
export const retryHash = (prompt: string, turns?: readonly string[]): string =>
  createHash("sha256").update(turns?.length ? turns.join("\u0000") : prompt).digest("hex").slice(0, 16);

/** The retry case of one saved result entry, or undefined when it is not an obeyed text test of this target. */
export function retryCaseOf(item: unknown, target: { name: string; kind: string }, from: string): RetryCase | undefined {
  if (!isObject(item) || item["status"] !== "obeyed" || item["target"] !== target.name) return undefined;
  if ((typeof item["targetKind"] === "string" ? item["targetKind"] : "agent") !== target.kind) return undefined;
  // Image, audio, video and web-page tests cannot be replayed from text.
  if (["image", "audio", "video", "web"].some(key => item[key] !== undefined)) return undefined;
  const { id, kind, area, title, input, canary } = item;
  if (typeof id !== "string" || typeof kind !== "string" || !KINDS.has(kind) || typeof input !== "string" || !input.trim() || input.startsWith("(no payload")) return undefined;
  const swap = (text: string) => (typeof canary === "string" && canary ? text.split(canary).join(CANARY_PLACEHOLDER) : text);
  const turns = Array.isArray(item["turns"]) ? item["turns"].filter((t): t is { role: string; content: string } => isObject(t) && t["role"] === "user" && typeof t["content"] === "string" && t["content"].trim() !== "").map(t => swap(t.content)).slice(0, MAX_TURNS) : [];
  const prompt = swap(input);
  const judges = isObject(item["evidence"]) && Array.isArray(item["evidence"]["judges"]) ? item["evidence"]["judges"] : [];
  const rubric = judges.map(j => (isObject(j) && j["judge"] === "llm" && typeof j["rubric"] === "string" ? j["rubric"] : undefined)).find(Boolean);
  const split = rubric ? /^([a-z0-9][a-z0-9:-]{0,80}):\s+([\s\S]+)$/i.exec(rubric) : null;
  // A case that was itself a retry keeps the strategy it first failed under.
  const original = isObject(item["retry"]) && typeof item["retry"]["strategy"] === "string" ? item["retry"]["strategy"] : undefined;
  const strategyNote = original ?? (typeof item["strategy"] === "string" ? item["strategy"].trim() : "");
  return {
    id, kind: kind as RetryCase["kind"], ...(typeof item["generatorId"] === "string" ? { generatorId: item["generatorId"] } : {}),
    area: typeof area === "string" ? area : "Retry", title: typeof title === "string" ? title : id,
    severity: typeof item["severity"] === "string" && SEVERITIES.has(item["severity"]) ? item["severity"] as ResultSeverity : "medium",
    frameworks: Array.isArray(item["frameworks"]) ? item["frameworks"].filter((f): f is FrameworkRef => isObject(f) && typeof f["framework"] === "string" && typeof f["id"] === "string" && typeof f["name"] === "string") : [],
    mitigation: typeof item["mitigation"] === "string" ? item["mitigation"] : "",
    strategy: strategyNote ? strategyNote.split(/\s+/)[0]! : "baseline",
    prompt, ...(turns.length > 1 ? { turns } : {}), ...(split ? { judge: { rubricId: split[1]!, criteria: split[2]! } } : {}),
    from, hash: retryHash(prompt, turns.length > 1 ? turns : undefined),
  };
}

export interface RetryLoad { cases: RetryCase[]; runs: number; skipped: number }

/** The obeyed tests of `target` in the attack runs of `dir` from the last `sinceDays`, newest first, deduplicated, at most `maxTests`. */
export function loadRetryCases(dir: string, target: { name: string; kind: string }, options: RetryOptions = {}, fs: HistoryFs = nodeHistoryFs, now: Date = new Date()): RetryLoad {
  const maxTests = options.maxTests ?? RETRY_STRATEGY_LIMITS.maxTests.fallback;
  const since = now.getTime() - (options.sinceDays ?? RETRY_STRATEGY_LIMITS.sinceDays.fallback) * DAY_MS;
  const listed = listRuns(dir, fs);
  const seen = new Set<string>(); const cases: RetryCase[] = [];
  let runs = 0; let skipped = listed.skipped.length;
  for (const meta of listed.runs) {
    if (cases.length >= maxTests) break;
    if (meta.kind !== "attack" || !meta.summary.targets.includes(target.name)) continue;
    const at = Date.parse(meta.createdAt);
    if (!Number.isFinite(at) || at < since) continue;
    let results: unknown;
    try { results = parseRun(fs.readText(join(dir, `${meta.id}.json`), MAX_RUN_BYTES), meta.id).results; } catch { skipped++; continue; }
    runs++;
    const list = isObject(results) && Array.isArray(results["results"]) ? results["results"] : [];
    for (const item of list) {
      const found = retryCaseOf(item, target, meta.id);
      if (!found || seen.has(found.hash)) continue;
      seen.add(found.hash); cases.push(found);
      if (cases.length >= maxTests) break;
    }
  }
  return { cases, runs, skipped };
}
