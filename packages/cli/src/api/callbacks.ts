import { EVAL_LIMITS, METRIC_NAME, normalizeScriptAssertion, type AssertionResult, type RunEvalOptions } from "@0/engine";
import type { RunEvalsOptions } from "./types.js";

/** Capture callbacks once per call. No callback names are resolved from config or from other runs. */
export function replyCallbacks({ transformReply, verifiers }: RunEvalsOptions): RunEvalOptions["callbacks"] {
  if (transformReply !== undefined && typeof transformReply !== "function") throw new TypeError("transformReply must be a function.");
  if (verifiers !== undefined && (!verifiers || typeof verifiers !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(verifiers)))) {
    throw new TypeError("verifiers must be a plain object of functions.");
  }
  const entries = Object.entries(verifiers ?? {});
  if (entries.length > EVAL_LIMITS.assertions) throw new TypeError(`verifiers accepts at most ${EVAL_LIMITS.assertions} functions.`);
  for (const [name, check] of entries) {
    if (!METRIC_NAME.test(name) || typeof check !== "function") throw new TypeError("verifiers requires metric identifiers mapped to functions.");
  }
  if (!entries.length && !transformReply) return undefined;
  const callbacks: NonNullable<RunEvalOptions["callbacks"]> = {};
  if (transformReply) callbacks.transform = async (reply, context) => transformReply(reply, context);
  if (entries.length) callbacks.verify = async (reply, context) => {
    const results: AssertionResult[] = [];
    for (const [metric, check] of entries) {
      try {
        const raw = await check(reply, { ...context, vars: { ...context.vars } });
        const score = typeof raw === "number" ? raw : typeof raw === "object" && raw !== null ? raw.score : undefined;
        if (score !== undefined && (!Number.isFinite(score) || score < 0 || score > 1)) throw new TypeError();
        if (typeof raw === "object" && raw !== null && raw.reason !== undefined && typeof raw.reason !== "string") throw new TypeError();
        const result = normalizeScriptAssertion(raw, 0.5);
        results.push({ ...result, type: "function", metric, detail: result.detail.replace(/^the script /, "the verifier ") });
      } catch {
        results.push({ type: "function", metric, status: "inconclusive", detail: "The verifier threw or returned an invalid result." });
      }
    }
    return results;
  };
  return callbacks;
}
