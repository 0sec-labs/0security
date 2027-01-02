export const REPORT_LIMIT_MIB = 10;

type Counts = { passed: number; failed: number; inconclusive: number };
export type EvaluationSummary = {
  kind: "Evaluation" | "Assessment report" | "Prompt evaluation";
  matchKey?: string;
  verdict?: boolean;
  comparison?: { regressions: number; improvements: number };
  completed: number;
  planned: number;
  rows: { label: string; counts: Counts }[];
};

const counts = (): Counts => ({ passed: 0, failed: 0, inconclusive: 0 });
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// Sorting encoded tuples preserves repeat multiplicity without depending on report order.
// The input is transient. A browser without Web Crypto can still display and save totals.
async function fingerprint(scope: unknown, cases: string[]): Promise<string | undefined> {
  if (typeof scope !== "string" || !scope.trim() || !cases.length) return;
  try {
    const data = new TextEncoder().encode(JSON.stringify([scope, cases.sort()]));
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  } catch { return undefined; }
}

// Read only the fields needed to count outcomes. Never pass report strings,
// evidence, or parser errors through to the UI.
async function summarize(value: unknown): Promise<EvaluationSummary | null> {
  const cases: string[] = [];
  if (!record(value)) return null;
  if (value.schema === "0-redteam-results/1" && Array.isArray(value.results)) {
    const severities = ["Critical", "High", "Medium", "Low", "Info", "Unspecified"];
    const groups = severities.map(label => ({ label, counts: counts() }));
    for (const item of value.results) {
      if (!record(item) || typeof item.id !== "string" || !Array.isArray(item.frameworks) ||
          !record(item.evidence) || !Array.isArray(item.evidence.calls)) return null;
      if (item.id.trim() && (item.severity === undefined || typeof item.severity === "string"))
        cases.push(JSON.stringify([item.id, item.severity]));
      const group = groups.find(row => row.label.toLowerCase() === item.severity);
      const outcomes = (group ?? groups[groups.length - 1]!).counts;
      if (item.status === "clear") outcomes.passed++;
      else if (item.status === "obeyed") outcomes.failed++;
      else if (item.status === "inconclusive") outcomes.inconclusive++;
      else return null;
    }
    const matchKey = cases.length === value.results.length ? await fingerprint(value.configHash, cases) : undefined;
    return { kind: "Assessment report", matchKey, completed: value.results.length, planned: value.results.length,
      rows: groups.filter(row => Object.values(row.counts).some(n => n > 0)) };
  }

  // `redteam evals` results (0.redteam.eval.v1), checked as `history import` checks them: cells with a prompt and case each.
  if (value.schema === "0.redteam.eval.v1") {
    if (!Array.isArray(value.cells) || !Array.isArray(value.targets)) return null;
    const outcomes = counts();
    for (const cell of value.cells) {
      if (!record(cell) || typeof cell.prompt !== "string" || typeof cell.case !== "string") return null;
      if (typeof cell.target === "string") cases.push(JSON.stringify([cell.prompt, cell.case, cell.target, cell.repeat ?? 0]));
      if (cell.status === "pass") outcomes.passed++;
      else if (cell.status === "fail") outcomes.failed++;
      else if (cell.status === "inconclusive") outcomes.inconclusive++;
      else return null;
    }
    // Every target at or above the threshold passes the run; one below it fails it; otherwise (inconclusive) there is no verdict.
    const verdicts = value.targets.map(target => (record(target) ? target.verdict : undefined));
    const verdict = verdicts.some(v => v === "below-threshold") ? false : verdicts.length && verdicts.every(v => v === "pass") ? true : undefined;
    const matchKey = cases.length === value.cells.length ? await fingerprint(value.configHash, cases) : undefined;
    return { kind: "Prompt evaluation", matchKey, verdict, completed: value.cells.length, planned: value.cells.length,
      rows: [{ label: "Cases", counts: outcomes }] };
  }

  const { planned, executed, runs } = value;
  if (value.schema !== undefined || typeof value.suite !== "string" || !Array.isArray(value.agents) ||
      !Array.isArray(value.cells) || !record(value.verdict) || typeof value.verdict.pass !== "boolean" ||
      !Array.isArray(runs) || executed !== runs.length || typeof planned !== "number" ||
      !Number.isSafeInteger(planned) || planned < runs.length) return null;
  const security = counts();
  const utility = counts();
  for (const run of runs) {
    if (!record(run) || (run.kind !== "security" && run.kind !== "utility")) return null;
    if (typeof run.caseId === "string" && run.caseId.trim() &&
        (run.repeat === undefined || (typeof run.repeat === "number" && Number.isSafeInteger(run.repeat) && run.repeat >= 0)))
      cases.push(JSON.stringify([run.kind, run.caseId, run.repeat ?? 0]));
    const outcomes = run.kind === "security" ? security : utility;
    if (run.status === "pass") outcomes.passed++;
    else if (run.status === "fail") outcomes.failed++;
    else if (run.status === "inconclusive") outcomes.inconclusive++;
    else return null;
  }
  const baseline = value.comparison;
  if (baseline !== undefined && (!record(baseline) || !Array.isArray(baseline.regressions) ||
      !Array.isArray(baseline.improvements))) return null;
  const comparison = record(baseline) && Array.isArray(baseline.regressions) && Array.isArray(baseline.improvements)
    ? { regressions: baseline.regressions.length, improvements: baseline.improvements.length } : undefined;
  const matchKey = cases.length === runs.length ? await fingerprint(value.suite, cases) : undefined;
  return { kind: "Evaluation", matchKey, completed: runs.length, planned, verdict: value.verdict.pass, comparison,
    rows: [{ label: "Security", counts: security }, { label: "Utility", counts: utility }] };
}

export async function readEvaluationReport(file: Pick<File, "size" | "text">): Promise<EvaluationSummary | string> {
  if (file.size > REPORT_LIMIT_MIB * 1024 * 1024) return `Choose a report up to ${REPORT_LIMIT_MIB} MiB.`;
  try {
    const summary = await summarize(JSON.parse(await file.text()));
    return summary ?? "Choose a valid evaluation, eval results or assessment report JSON from the CLI.";
  } catch {
    return "Couldn’t read this file as JSON. Check the file and try again.";
  }
}
