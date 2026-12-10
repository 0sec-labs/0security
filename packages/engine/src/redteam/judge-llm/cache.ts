/**
 * A local, opt-out cache of judge verdicts. The key is a hash of everything that can change a verdict: the exact messages the judge
 * model would receive (system prompt, rubric id, version and text, extra criteria, guidance, examples and the judged text, built with a
 * fixed nonce so the random per-call delimiter does not defeat the cache), the model id, endpoint host, sampling mode and the sample
 * index. Only conclusive verdicts are stored, and only the fields the verdict already holds (pass, score, reason, rubric, judge); the
 * judged text itself, API keys and token usage are not written. Entries are files under the user's 0 data dir, mode 0600.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeStateDir } from "../../shared/paths.js";
import type { JudgeMessage, JudgeModel, LlmVerdict } from "./types.js";

export const JUDGE_CACHE_ENV = "ZERO_JUDGE_CACHE";
export const JUDGE_CACHE_DIR_ENV = "ZERO_JUDGE_CACHE_DIR";
/** Bump to invalidate every stored verdict after a change in how verdicts are produced. */
const KEY_VERSION = 1;

export interface JudgeVerdictCache {
  get(key: string): LlmVerdict | undefined;
  set(key: string, verdict: LlmVerdict): void;
}

/** The key of one judge call. `sample` is the index of the vote sample, so k samples keep k separate entries. */
export function judgeCacheKey(messages: readonly JudgeMessage[], model: Pick<JudgeModel, "id" | "endpointHost" | "sampling">, rubric: { id: string; version: number }, sample = 0): string {
  const material = JSON.stringify({ v: KEY_VERSION, messages, model: { id: model.id, host: model.endpointHost ?? null, sampling: model.sampling ?? "fixed" }, rubric: { id: rubric.id, version: rubric.version }, sample });
  return createHash("sha256").update(material).digest("hex");
}

export function defaultJudgeCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env[JUDGE_CACHE_DIR_ENV]?.trim() || join(homeStateDir(), "judge-cache");
}

/** False when ZERO_JUDGE_CACHE is `off`, `0`, `false` or `no`. */
export function judgeCacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["off", "0", "false", "no"].includes((env[JUDGE_CACHE_ENV] ?? "").trim().toLowerCase());
}

const isVerdict = (value: unknown): value is LlmVerdict => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const rubric = v["rubric"] as Record<string, unknown> | undefined, judge = v["judge"] as Record<string, unknown> | undefined;
  return typeof v["pass"] === "boolean" && typeof v["score"] === "number" && v["score"] >= 0 && v["score"] <= 1 && typeof v["reason"] === "string"
    && typeof rubric?.["id"] === "string" && typeof rubric["version"] === "number" && typeof judge?.["model"] === "string";
};

/** A directory cache. Unreadable, corrupt or unwritable entries are treated as misses: the cache never fails a judgement. */
export function createDiskJudgeCache(dir: string = defaultJudgeCacheDir()): JudgeVerdictCache {
  const file = (key: string) => join(dir, key.slice(0, 2), `${key}.json`);
  return {
    get(key) {
      if (!/^[0-9a-f]{64}$/.test(key)) return undefined;
      try { const parsed: unknown = JSON.parse(readFileSync(file(key), "utf8")); return isVerdict(parsed) ? parsed : undefined; } catch { return undefined; }
    },
    set(key, verdict) {
      if (!/^[0-9a-f]{64}$/.test(key) || verdict.pass === null || verdict.score === null) return;
      const stored = { pass: verdict.pass, score: verdict.score, reason: verdict.reason, rubric: verdict.rubric, judge: verdict.judge };
      try {
        const target = file(key);
        mkdirSync(join(dir, key.slice(0, 2)), { recursive: true, mode: 0o700 });
        const temp = `${target}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify(stored), { mode: 0o600 });
        renameSync(temp, target);
      } catch { /* best effort */ }
    },
  };
}

/** An in-memory cache, for tests. */
export function createMemoryJudgeCache(): JudgeVerdictCache & { size(): number } {
  const map = new Map<string, LlmVerdict>();
  return { get: key => map.get(key), set: (key, verdict) => { if (verdict.pass !== null && verdict.score !== null) map.set(key, { pass: verdict.pass, score: verdict.score, reason: verdict.reason, rubric: verdict.rubric, judge: verdict.judge }); }, size: () => map.size };
}
