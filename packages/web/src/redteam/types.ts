/**
 * The red team view model served by `/api/redteam/*`. Mirrors packages/cli/src/commands/redteam-serve-store.ts (and the engine's
 * ControlRow); keep the two in step. Every string here came from a run file on disk: render it as text, never as markup.
 */
export type Verdict = "fail" | "pass" | "inconclusive";
export type RunKind = "attack" | "eval";
export interface FrameworkTag { framework: string; id: string; name: string }
export interface Row {
  key: string; test: string; title: string; area: string; severity: string; strategy: string; target: string;
  verdict: Verdict; label: string; reason: string; detail: string[]; frameworks: FrameworkTag[];
  /** The attack input, when the server sends it. */
  input?: string;
}
export interface Cell { promptId: string; caseId: string; target: string; status: Verdict; reply: string; assertions: { kind: string; pass: boolean | null; reason: string }[] }
export interface Matrix { prompts: string[]; cases: string[]; targets: string[]; cells: Cell[] }
export interface ControlRow { framework: string; id: string; name: string; status: "fail" | "pass" | "untested"; tests: number; failed: number; rationale?: string }
export interface RunMeta {
  id: string; kind: RunKind; createdAt: string; configFile: string; configHash: string; targets: string[];
  total: number; fail: number; pass: number; inconclusive: number; rate: number | null;
}
export interface RunView extends RunMeta { rows: Row[]; matrix?: Matrix; coverage: ControlRow[]; warnings: string[] }
export interface RunList { runs: RunMeta[]; skipped: { id: string; reason: string }[]; truncated: boolean }
export interface Change { key: string; test: string; target: string; strategy: string; from: Verdict | "absent"; to: Verdict | "absent" }
export interface Comparison { a: RunMeta; b: RunMeta; regressions: Change[]; fixes: Change[]; otherChanges: Change[]; added: Change[]; removed: Change[]; unchanged: number }

/** `GET /api/redteam/runs`. */
export interface RunsResponse extends RunList { dir: string; configPath: string; configExists: boolean }
/** `GET /api/redteam/setup/options`. */
export interface SetupOptions { areas: string[]; frameworks: { id: string; label: string }[]; strategies: { id: string; label: string }[] }
/** `POST /api/redteam/setup` body: the fields `configFromForm` reads, plus where to write. */
export interface SetupForm {
  purpose: string; targetName: string; agent: string; areas: string[]; frameworks: string[]; strategies: string[];
  numTests: number; judge: "deterministic" | "llm" | "both"; policy: string; intent: string; output?: string; overwrite?: boolean;
}
export interface SetupResult { path: string; yaml: string }
/** `POST /api/redteam/setup/preview`: the planned tests, one line each, and planner notes. Writes nothing. */
export interface SetupPreview { tests: string[]; warnings: string[] }
