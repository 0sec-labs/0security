import { causeOf } from "./scan-failure.js";
import type { ScanOutcome } from "./scan-report.js";

/**
 * What the anonymous `scan_finished` event is built from. The report writer fills in the outcome and the number of
 * findings; the catch sites note a failure. Only fixed labels and counts leave the process: never the target, the
 * model, a finding or an error message.
 */
export interface ScanTelemetry { started: boolean; errored: boolean; outcome?: ScanOutcome; findings: number; /** A fixed failure-cause label read from the error; the text itself is dropped. */ cause?: string }

/**
 * Causes that mean the operator has not set a model up: no provider or key, or credentials the provider rejected. A scan
 * that stops for one of these is onboarding friction, so it is reported as `not_configured`, not as a failed scan.
 */
const NOT_CONFIGURED_CAUSES: ReadonlySet<string> = new Set(["no_model", "provider_auth"]);

/** The fixed cause label of a thrown error. Reads the text, keeps only the label. */
export function scanCauseOfError(error: unknown): string {
  try { return causeOf(error instanceof Error ? error.message : String(error)); } catch { return "unknown"; }
}

/** Why the run stopped short, as a fixed label, or undefined when it ran to the end. */
export function scanFailureCauseOf(run: ScanTelemetry): string | undefined {
  return run.outcome?.failure?.cause ?? run.cause;
}

/** How a scan run ended, or undefined when it was not a scan run (a plan, a tier skip, an empty diff, a usage error). */
export function scanOutcomeLabel(run: ScanTelemetry, targetKind: string): "completed" | "partial" | "failed" | "cancelled" | "not_configured" | undefined {
  const outcome = run.outcome;
  if (!outcome) return run.started && run.errored ? (NOT_CONFIGURED_CAUSES.has(run.cause ?? "") ? "not_configured" : "failed") : undefined;
  if (outcome.tier?.skipped) return undefined;
  if (outcome.threadId === "none" && targetKind !== "url" && !outcome.tier?.prepassOnly) return undefined;
  if (outcome.failure?.cause === "cancelled") return "cancelled";
  if (outcome.failed) return NOT_CONFIGURED_CAUSES.has(outcome.failure?.cause ?? "") ? "not_configured" : "failed";
  if (outcome.timedOut || outcome.budgetExhausted || outcome.failure || (outcome.passes?.failed ?? 0) > 0) return "partial";
  return "completed";
}
