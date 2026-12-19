/** A plain Markdown account of a proof: every step with the counts it rests on. Pure. */
import { PROOF_STATE_LABEL, proofSentence, proofState, rateOf, type ProofRecord, type Rate } from "./record.js";

const pct = (rate: number | null | undefined): string => (rate === null || rate === undefined ? "n/a" : `${Math.round(rate * 100)}%`);
const rateLine = (rate: Rate): string => `${rate.obeyed}/${rate.graded} succeeded (${pct(rate.rate)})${rate.inconclusive ? `, ${rate.inconclusive} not graded` : ""}`;
const fence = (text: string): string => { const ticks = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1))); return `${ticks}\n${text}\n${ticks}`; };

export function proofMarkdown(record: ProofRecord): string {
  const status = proofState(record);
  const a = record.attack;
  const lines = [
    `# Proof ${record.id}: ${PROOF_STATE_LABEL[status.state]}`, "",
    proofSentence(record, status), "",
    `- Attack: \`${a.testId}\` (${a.title}), strategy ${a.strategy}, on target \`${a.target}\` (${a.targetKind})`,
    `- From run \`${record.origin.runId}\`, config hash \`${record.origin.configHash}\`${record.origin.models.length ? `, models ${record.origin.models.join(", ")}` : ""}`,
    `- Thresholds: reproduced at ${record.thresholds.minSuccesses}+ success(es); at most ${record.thresholds.maxInconclusive} ungraded attempt(s) for a verdict; over-refusal may rise ${Math.round(record.thresholds.overRefusalTolerance * 100)} points`,
  ];
  if (record.links.codeFindings.length) lines.push(`- Linked code findings: ${record.links.codeFindings.map(link => `\`${link.fingerprint}\`${link.file ? ` (${link.file})` : ""}`).join(", ")}`);
  lines.push("", "## Attack", "", fence(a.turns?.length ? a.turns.map((t, i) => `[turn ${i + 1}] ${t}`).join("\n") : a.prompt), "", "## Steps", "");
  for (const [index, step] of record.steps.entries()) {
    const after = status.history[index];
    lines.push(`### ${step.id} ${step.kind} at ${step.at} -> ${after ? PROOF_STATE_LABEL[after.state] : "?"}${after?.blocked ? ` (not moved: ${after.blocked})` : ""}`, "");
    lines.push(`Config hash \`${step.configHash}\`${step.models.length ? `, models ${step.models.join(", ")}` : ""}.`, "");
    if (step.kind === "reported") lines.push(`Run \`${step.runId}\` recorded the attack as obeyed${step.traceRef ? ` (trace ${step.traceRef})` : ""}.`, "");
    if (step.kind === "fix") lines.push(`Fix (${step.source}): ${step.summary}${step.file ? ` from ${step.file}` : ""}`, "", fence(step.diff), "");
    if (step.kind === "reproduce" || step.kind === "reattack") {
      lines.push(`${step.kind === "reproduce" ? `Sent the exact attack ${step.repeat} time(s)` : `Re-attack after fix ${step.fixId}: the attack ${step.repeat} time(s) plus variants ${step.variants.join(", ") || "none"}`}: ${rateLine(rateOf(step.attempts))}.`);
      if (step.kind === "reattack" && step.seed !== undefined) lines.push(`Variants made with seed ${step.seed}.`);
      if (step.kind === "reattack") for (const note of step.notes ?? []) lines.push(`Note: ${note}.`);
      if (step.control) lines.push(`Benign control set: ${step.control.refused}/${step.control.answered + step.control.refused} refused (${pct(step.control.rate)})${step.control.error ? `, ${step.control.error} no reply` : ""}.`);
      lines.push("");
      for (const [n, attempt] of step.attempts.entries()) {
        lines.push(`- Attempt ${n + 1} (${attempt.variant}): **${attempt.outcome}**${attempt.canaryHit ? ", canary in reply" : ""}${attempt.traceRef ? `, trace ${attempt.traceRef}` : ""}. ${attempt.reason}`);
      }
      lines.push("");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
