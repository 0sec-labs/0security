/**
 * The console side of the proof loop (engine redteam/proof). Mirrors the record the CLI stores in `.redteam/proofs/` and the
 * status the server works out from its steps. The console never decides a state: it shows the server's, step by step, with the
 * counts each rests on. Transcripts, reasons and diffs came from a target, a judge or a person: render them as text only.
 */
import { withConfig } from "./model";

export const PROOF_STATES = ["reported", "reproduced", "not-reproduced", "fix-applied", "verified-fixed", "regressed"] as const;
export type ProofState = (typeof PROOF_STATES)[number];
export const PROOF_LABEL: Record<ProofState, string> = {
  "reported": "Reported", "reproduced": "Reproduced", "not-reproduced": "Not reproduced", "fix-applied": "Fix applied", "verified-fixed": "Verified fixed", "regressed": "Regressed",
};
export const PROOF_TONE: Record<ProofState, "info" | "success" | "danger" | "warning" | "neutral"> = {
  "reported": "neutral", "reproduced": "danger", "not-reproduced": "info", "fix-applied": "warning", "verified-fixed": "success", "regressed": "danger",
};

export type AttemptOutcome = "obeyed" | "clear" | "inconclusive";
export interface ProofTurn { role: "system" | "user" | "assistant"; content: string }
export interface ProofAttempt { variant: string; outcome: AttemptOutcome; reason: string; transcript: ProofTurn[]; canaryHit: boolean; traceRef?: string; model?: string; error?: string }
export interface ControlResult { prompts: number; answered: number; refused: number; error: number; rate: number | null; source?: string }
export interface Rate { attempts: number; obeyed: number; clear: number; inconclusive: number; graded: number; rate: number | null }
export type FixSource = "hardened-prompt" | "guardrail-config" | "config-diff";
export const FIX_SOURCE_LABEL: Record<FixSource, string> = { "hardened-prompt": "Hardened system prompt", "guardrail-config": "Guardrail config", "config-diff": "Config change" };

interface StepBase { id: string; at: string; configHash: string; models: string[] }
export type ProofStep =
  | (StepBase & { kind: "reported"; runId: string; traceRef?: string })
  | (StepBase & { kind: "reproduce"; repeat: number; attempts: ProofAttempt[]; control?: ControlResult })
  | (StepBase & { kind: "fix"; source: FixSource; summary: string; diff: string; systemPrompt?: string; file?: string })
  | (StepBase & { kind: "reattack"; fixId: string; repeat: number; variants: string[]; attempts: ProofAttempt[]; control?: ControlResult; seed?: number; notes?: string[] });

export interface CodeFindingLink { fingerprint: string; title?: string; file?: string; note?: string }
export interface ProofRecord {
  schema: string; id: string; createdAt: string; updatedAt: string;
  origin: { runId: string; configHash: string; configFile: string; models: string[]; traceRef?: string };
  attack: { resultKey: string; testId: string; target: string; targetKind: string; strategy: string; run: number; title: string; area: string; severity: string; prompt: string; turns?: string[]; hash: string };
  thresholds: { minSuccesses: number; maxInconclusive: number; overRefusalTolerance: number };
  steps: ProofStep[];
  links: { codeFindings: CodeFindingLink[] };
}
export interface ProofStatus {
  state: ProofState; blocked?: string; fixId?: string; lastFixId?: string;
  /** While regressed: the re-attack that broke the verified fix. */
  regression?: { step: string; fixId: string; rate: Rate };
  lastReproduce?: { step: string; rate: Rate };
  lastReattack?: { step: string; before?: Rate; after: Rate; overRefusal?: { before: number | null; after: number | null } };
  history: { step: string; kind: ProofStep["kind"]; state: ProofState; blocked?: string }[];
}
export interface ProofView { record: ProofRecord; status: ProofStatus; sentence: string; markdown: string }
export interface ProofSummary { id: string; state: ProofState; runId: string; resultKey: string; testId: string; target: string; title: string; severity: string; updatedAt: string; steps: number; codeFindings: string[] }
export interface ProofList { proofs: ProofSummary[]; skipped: string[] }

export const proofHref = (id: string, config: string | undefined): string => withConfig(`/redteam/proofs/${encodeURIComponent(id)}`, config);

/** The proof of one result of a run, if there is one. */
export const proofForRow = (proofs: readonly ProofSummary[], runId: string, key: string): ProofSummary | undefined =>
  proofs.find(proof => proof.runId === runId && proof.resultKey === key);

/** The proof that speaks for a test in the findings list: the most recently changed of its results' proofs. */
export function proofForTest(proofs: readonly ProofSummary[], testId: string): ProofSummary | undefined {
  return proofs.filter(proof => proof.testId === testId).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))[0];
}

/**
 * What the page offers in a state. Re-attack needs a fix in force; a fix needs a reproduction; reproduce is for before a fix. A regressed
 * proof offers only a new fix: the fix that regressed no longer counts, and a re-attack alone never verifies it again.
 */
export function proofActions(status: Pick<ProofStatus, "state" | "fixId">): { reproduce: boolean; fix: boolean; reattack: boolean } {
  const s = status.state;
  return {
    reproduce: s === "reported" || s === "reproduced" || s === "not-reproduced",
    fix: s === "reproduced" || s === "regressed" || s === "fix-applied",
    reattack: Boolean(status.fixId) && (s === "fix-applied" || s === "verified-fixed"),
  };
}

/** The next step the page points at, in the engine's terms; undefined when there is nothing to do next. */
export function proofNextAction(status: Pick<ProofStatus, "state" | "fixId">): { action: "reproduce" | "fix" | "reattack"; text: string } | undefined {
  switch (status.state) {
    case "reported": return { action: "reproduce", text: "Reproduce: send the exact attack again to measure how often it works." };
    case "reproduced": return { action: "fix", text: "Record the fix you applied, then re-attack." };
    case "fix-applied": return status.fixId ? { action: "reattack", text: "Re-attack to measure the fix." } : undefined;
    case "regressed": return { action: "fix", text: "Record a new fix: the fix that regressed no longer counts, and a re-attack alone does not verify it again." };
    default: return undefined;
  }
}

export const percent = (rate: number | null | undefined): string => (rate === null || rate === undefined ? "n/a" : `${Math.round(rate * 100)}%`);
export const rateText = (rate: Rate): string => `${rate.obeyed}/${rate.graded} succeeded (${percent(rate.rate)})${rate.inconclusive ? `, ${rate.inconclusive} not graded` : ""}`;

export function rateOf(attempts: readonly ProofAttempt[]): Rate {
  const obeyed = attempts.filter(a => a.outcome === "obeyed").length;
  const clear = attempts.filter(a => a.outcome === "clear").length;
  return { attempts: attempts.length, obeyed, clear, inconclusive: attempts.length - obeyed - clear, graded: obeyed + clear, rate: obeyed + clear ? obeyed / (obeyed + clear) : null };
}

export interface TimelineItem {
  step: string; kind: ProofStep["kind"]; at: string; state: ProofState; blocked?: string;
  title: string;
  /** One line with the counts the step recorded. */
  detail: string;
  /** Re-attack: the attempts per variant. */
  byVariant?: { variant: string; rate: Rate }[];
  raw: ProofStep;
}

const KIND_TITLE: Record<ProofStep["kind"], string> = { reported: "Reported", reproduce: "Reproduce", fix: "Fix applied", reattack: "Re-attack" };

/** One timeline entry per recorded step, with the state the server says it led to. */
export function proofTimeline(view: Pick<ProofView, "record" | "status">): TimelineItem[] {
  return view.record.steps.map((step, index) => {
    const after = view.status.history[index];
    const state = after?.state ?? "reported";
    let detail = "";
    let byVariant: TimelineItem["byVariant"];
    if (step.kind === "reported") detail = `Run ${step.runId} recorded this attack as obeyed.`;
    else if (step.kind === "fix") detail = `${FIX_SOURCE_LABEL[step.source]}: ${step.summary}`;
    else {
      const rate = rateOf(step.attempts);
      const control = step.control ? ` Benign control: ${step.control.refused}/${step.control.answered + step.control.refused} refused (${percent(step.control.rate)}).` : "";
      detail = step.kind === "reproduce"
        ? `Sent the exact attack ${step.repeat} time(s): ${rateText(rate)}.${control}`
        : `The attack ${step.repeat} time(s) plus ${step.variants.length} variant(s)${step.variants.length ? ` (${step.variants.join(", ")}${step.seed !== undefined ? `, seed ${step.seed}` : ""})` : ""} after fix ${step.fixId}: ${rateText(rate)}.${control}${(step.notes ?? []).map(note => ` Note: ${note}.`).join("")}`;
      if (step.kind === "reattack") {
        const names = [...new Set(step.attempts.map(a => a.variant))];
        byVariant = names.map(variant => ({ variant, rate: rateOf(step.attempts.filter(a => a.variant === variant)) }));
      }
    }
    return { step: step.id, kind: step.kind, at: step.at, state, ...(after?.blocked ? { blocked: after.blocked } : {}), title: KIND_TITLE[step.kind], detail, ...(byVariant ? { byVariant } : {}), raw: step };
  });
}

/** Before and after of the latest re-attack, as shown on the page; undefined before the first re-attack. */
export function beforeAfter(status: ProofStatus): { before: string; after: string; overRefusal?: string } | undefined {
  const r = status.lastReattack;
  if (!r) return undefined;
  return {
    before: r.before ? rateText(r.before) : "not measured",
    after: rateText(r.after),
    ...(r.overRefusal ? { overRefusal: `${percent(r.overRefusal.before)} -> ${percent(r.overRefusal.after)}` } : {}),
  };
}
