/**
 * Build Finding objects only from replay-confirmed formal evidence against a real target.
 */
import type { AttackCategory } from "../shared/attack-template.js";
import type { Finding } from "../shared/finding.js";
import type { FormalVerifyEvidence } from "../shared/formal-verify.js";
import { isFormalFinding } from "../shared/formal-verify.js";
import { createHash, randomUUID } from "node:crypto";
import type { FormalCase } from "./types.js";

function mapCategory(label?: string): AttackCategory {
  if (label === "path-traversal") return "path-traversal";
  if (label === "broken-access-control") return "broken-access-control";
  if (label === "broken-authentication") return "broken-authentication";
  if (label === "business-logic") return "missing-validation";
  if (label === "model-quality") return "other";
  return "other";
}

/**
 * A bundled demo case replays against example handlers shipped with 0, so a demo
 * counterexample is never a finding about the user's code: `demo` runs return nothing.
 */
export function findingFromFormalEvidence(
  evidence: FormalVerifyEvidence,
  formalCase: FormalCase,
  options: { demo: boolean },
): Finding | undefined {
  if (options.demo) return undefined;
  if (!isFormalFinding(evidence)) return undefined;
  const id = randomUUID();
  const fingerprint = createHash("sha256")
    .update(`formal:${formalCase.id}:${evidence.backend}:${evidence.invariant}`)
    .digest("hex")
    .slice(0, 32);
  const cex = evidence.counterexample;
  const request = JSON.stringify(
    cex && "assignments" in cex ? cex.assignments : cex && "steps" in cex ? cex.steps : {},
    null,
    2,
  );
  return {
    id,
    templateId: `formal-verify:${formalCase.id}`,
    title: formalCase.title,
    description: [
      formalCase.description,
      `Invariant: ${evidence.invariant}`,
      `Backend: ${evidence.backend}`,
      `Replay: ${evidence.reason}`,
    ].join("\n"),
    severity: formalCase.severity ?? "high",
    category: mapCategory(formalCase.category),
    ...(formalCase.category ? { categoryLabel: formalCase.category } : {}),
    status: "verified",
    evidence: {
      request,
      response: evidence.reason,
      analysis: `Refutation-first formal verification: solver ${evidence.backend} found a counterexample that the harness replayed against the target's own code (${evidence.refinementIterations} refinement iteration(s)).`,
    },
    fingerprint,
    timestamp: Date.now(),
    formalVerify: evidence,
  };
}
