/** Eval results per prompt version: which version of a prompt scored what, across saved eval runs. */
export interface VersionedCell { prompt: string; promptRef?: string; promptVersion?: string; status: string; target: string }
export interface VersionRunScore { runId: string; createdAt: string; pass: number; fail: number; inconclusive: number; total: number; targets: string[] }
export interface VersionScore { version: string; pass: number; fail: number; inconclusive: number; total: number; passRate: number | null; runs: VersionRunScore[] }

/**
 * Groups the cells of saved eval runs by the version of `name` they ran. Only cells whose `promptRef` names this prompt count (an
 * inline template has no version). Versions are ordered by their latest run, newest first.
 */
export function scoresByVersion(name: string, runs: readonly { id: string; createdAt: string; cells: readonly VersionedCell[] }[]): VersionScore[] {
  const byVersion = new Map<string, VersionScore>();
  const refName = (ref: string | undefined): string | undefined => ref?.split(/[@:]/)[0];
  for (const run of runs) {
    const perVersion = new Map<string, VersionRunScore>();
    for (const cell of run.cells) {
      if (!cell.promptVersion || refName(cell.promptRef) !== name) continue;
      let score = perVersion.get(cell.promptVersion);
      if (!score) { score = { runId: run.id, createdAt: run.createdAt, pass: 0, fail: 0, inconclusive: 0, total: 0, targets: [] }; perVersion.set(cell.promptVersion, score); }
      score.total++;
      if (cell.status === "pass") score.pass++; else if (cell.status === "fail") score.fail++; else score.inconclusive++;
      if (!score.targets.includes(cell.target)) score.targets.push(cell.target);
    }
    for (const [version, score] of perVersion) {
      let total = byVersion.get(version);
      if (!total) { total = { version, pass: 0, fail: 0, inconclusive: 0, total: 0, passRate: null, runs: [] }; byVersion.set(version, total); }
      total.pass += score.pass; total.fail += score.fail; total.inconclusive += score.inconclusive; total.total += score.total; total.runs.push(score);
    }
  }
  const latest = (score: VersionScore): string => score.runs.reduce((max, run) => (run.createdAt > max ? run.createdAt : max), "");
  return [...byVersion.values()]
    .map(score => ({ ...score, passRate: score.total ? score.pass / score.total : null, runs: [...score.runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }))
    .sort((a, b) => latest(b).localeCompare(latest(a)));
}
