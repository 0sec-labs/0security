/**
 * `assert-set`: a group of assertions judged as one, with its own threshold and, like any assertion, its own weight in the case.
 * Without `threshold` every member with a weight above 0 must pass. With one, the weighted share of passing members (a scored member
 * counts its score) must reach it. The rule is the case rule (`combine` in assertions.ts), so a set behaves exactly like a small case:
 * it fails as soon as even counting every inconclusive member as a pass cannot reach the threshold, and is inconclusive otherwise.
 */
import type { AssertionResult } from "../assertions.js";
import type { LocalOutcome } from "./local.js";

// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 80): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);

/**
 * The outcome of a set from the results of its members. `combine` and `caseScore` are passed in, not imported, because assertions.ts
 * evaluates the members and imports this module. The score is set only when every counted member was conclusive.
 */
export function setOutcome(members: readonly AssertionResult[], threshold: number | undefined, combine: (results: readonly AssertionResult[], threshold?: number) => LocalOutcome["status"], caseScore: (results: readonly AssertionResult[]) => number | undefined): LocalOutcome {
  const status = combine(members, threshold);
  const score = caseScore(members);
  const counted = members.filter(m => (m.weight ?? 1) > 0);
  const passed = counted.filter(m => m.status === "pass").length;
  const head = `${passed} of ${counted.length} checks passed${score !== undefined ? `, score ${score.toFixed(2)}` : ""}${threshold !== undefined ? `, threshold ${threshold.toFixed(2)}` : ""}`;
  // Name the members that kept the set from passing: the fails first, then the inconclusive ones.
  const blocking = status === "pass" ? [] : [...counted.filter(m => m.status === "fail"), ...counted.filter(m => m.status === "inconclusive")].slice(0, 3);
  const why = blocking.map(m => `${m.type} ${m.status}: ${oneLine(m.detail)}`).join("; ");
  return { status, detail: why ? `${head} (${why})` : head, ...(score !== undefined ? { score } : {}) };
}
