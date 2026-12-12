/**
 * Two additions to `0 redteam evals` that never touch a target: the filtered re-runs (`--filter-pattern`, `--filter-failing`) and the
 * offline `--validate` doctor. The doctor reports, by name only (never a value), the environment variables a target, the judge or the
 * embeddings endpoint needs, script files and interpreters, a command's working folder and the size of the matrix. It reads the
 * environment and the disk and calls nothing.
 */
import { dirname, resolve } from "node:path";
import {
  failingFromResults, filterCasesByPattern, getProvider, historyDir, listRuns, nodeHistoryFs, readRun, resolveInterpreter, resolveScriptFile, scriptRuntimeFor, ScriptPathError, splitType,
  DEFAULT_EMBEDDINGS_ENV, type EvalsConfig, type FailingSelection, type HistoryFs, type RedteamConfig, type ScriptSpec,
} from "@0/engine";
import { UsageError } from "./output.js";

export interface EvalFilterOptions { filterFailing?: string; filterPattern?: string }
export interface AppliedFilters { evals: EvalsConfig; include?: FailingSelection["include"]; notes: string[]; nothingToRun?: string }

// eslint-disable-next-line no-control-regex
const clean = (text: string, max = 120): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, max);

/** Narrows the cases by id, then picks the failing cells of a saved eval run. `previous` is the newest saved eval run (the run before this one). */
export function applyEvalFilters(evals: EvalsConfig, options: EvalFilterOptions, configPath: string, targetNames: readonly string[], fs: HistoryFs = nodeHistoryFs): AppliedFilters {
  const notes: string[] = [];
  let current = evals;
  if (options.filterPattern !== undefined) {
    const filtered = filterCasesByPattern(current, options.filterPattern);
    if (!filtered.ok) throw new UsageError(filtered.error);
    if (!filtered.matched) throw new UsageError(`--filter-pattern ${JSON.stringify(clean(options.filterPattern, 60))} matches none of the ${filtered.of} case ids.`);
    notes.push(`--filter-pattern: ${filtered.matched} of ${filtered.of} cases kept`);
    current = filtered.evals;
  }
  if (options.filterFailing === undefined) return { evals: current, notes };
  const dir = historyDir(configPath);
  let ref = options.filterFailing.trim();
  if (!ref) throw new UsageError("--filter-failing needs a run id (or a prefix of one), or `previous`.");
  try {
    if (ref === "previous" || ref === "latest") {
      const newest = listRuns(dir, fs).runs.find(run => run.kind === "eval");
      if (!newest) throw new UsageError(`--filter-failing ${ref}: no saved eval run for ${clean(configPath, 80)} (run \`redteam evals\` once without --no-history first).`);
      ref = newest.id;
    }
    const stored = readRun(dir, ref, fs);
    if (stored.kind !== "eval") throw new UsageError(`--filter-failing: run ${stored.id} is an ${stored.kind} run, not a prompt eval run.`);
    const selection = failingFromResults(stored.results, current, targetNames);
    if (!selection) throw new UsageError(`--filter-failing: run ${stored.id} does not hold prompt eval results.`);
    notes.push(`--filter-failing: run ${stored.id} had ${selection.failing} cell${selection.failing === 1 ? "" : "s"} that failed or were inconclusive`);
    if (selection.missing.length) notes.push(`--filter-failing: ${selection.missing.length} of them no longer exist in this config or selection and are not re-run (${selection.missing.slice(0, 3).map(m => clean(m, 80)).join("; ")}${selection.missing.length > 3 ? "; ..." : ""})`);
    if (selection.wholeCases.length) notes.push(`--filter-failing: case${selection.wholeCases.length === 1 ? "" : "s"} ${selection.wholeCases.slice(0, 5).map(c => clean(c, 40)).join(", ")} re-run in full, because select-best compares all its replies`);
    const rerun = current.cases.some(c => current.prompts.some(p => targetNames.some(t => selection.include({ prompt: p.id, case: c.id, target: t }))));
    return { evals: current, include: selection.include, notes, ...(rerun ? {} : { nothingToRun: selection.failing === 0 ? `run ${stored.id} had no failed or inconclusive cells, so there is nothing to re-run` : `none of the ${selection.failing} failing cells of run ${stored.id} exists in this selection, so there is nothing to re-run` }) };
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`--filter-failing: ${clean(error instanceof Error ? error.message : String(error), 160)}`);
  }
}

export interface DoctorInput {
  config: RedteamConfig;
  evals: EvalsConfig;
  /** The non-agent targets that would run. */
  targets: readonly RedteamConfig["targets"][number][];
  configPath: string;
  env: NodeJS.ProcessEnv;
  isDir(path: string): boolean;
}
export interface DoctorReport { problems: string[]; warnings: string[]; ok: string[] }
export const DOCTOR_CELL_WARNING = 5000;
const MODEL_GRADED = new Set(["llm-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "g-eval", "model-graded-closedqa", "select-best"]);

/** Offline checks of everything a real run would need. Reads the environment and the disk only. */
export async function doctorEvals(input: DoctorInput): Promise<DoctorReport> {
  const { evals, env } = input;
  const report: DoctorReport = { problems: [], warnings: [], ok: [] };
  const isSet = (name: string | undefined): boolean => !!name && !!env[name]?.trim();
  const need = (label: string, name: string | undefined): void => { if (name && !isSet(name)) report.problems.push(`${label}: environment variable ${clean(name, 64)} is not set`); };
  const want = (label: string, name: string | undefined, why: string): void => { if (name && !isSet(name)) report.warnings.push(`${label}: environment variable ${clean(name, 64)} is not set (${why})`); };
  const baseDir = dirname(resolve(input.configPath));
  const scripts = new Map<string, ScriptSpec>();
  const checkScript = (label: string, spec: ScriptSpec): void => { scripts.set(`${label}\u0000${spec.file}\u0000${spec.python ?? ""}`, spec); };

  for (const target of input.targets) {
    const label = `target ${clean(target.name, 40)}`;
    switch (target.kind) {
      case "chat": {
        const provider = target.provider ? getProvider(target.provider) : undefined;
        need(label, target.endpointEnv ?? provider?.endpointEnv ?? undefined); need(label, target.modelEnv);
        want(label, target.apiKeyEnv ?? provider?.apiKeyEnv ?? undefined, "fine for an endpoint that needs no key");
        break;
      }
      case "http": need(label, target.urlEnv); for (const name of Object.values(target.headers)) need(`${label} header`, name); break;
      case "anthropic": need(label, target.modelEnv); need(label, target.apiKeyEnv); want(label, target.endpointEnv, "the default endpoint is used"); break;
      case "bedrock": need(label, target.regionEnv); need(label, target.modelEnv); want(label, target.apiKeyEnv, "a signing client must be supplied instead"); break;
      case "command": {
        for (const name of target.env) want(label, name, "forwarded to the command only when set");
        const cwd = resolve(target.cwd ?? baseDir);
        if (!input.isDir(cwd)) report.problems.push(`${label}: working folder ${clean(cwd, 120)} does not exist or is not a folder`);
        break;
      }
      case "script": for (const name of target.env) want(label, name, "passed to the script only when set"); checkScript(label, target); break;
      default: break;
    }
  }
  const bases = new Set(evals.cases.flatMap(c => c.assert.map(a => splitType(a.type)?.base)));
  for (const c of evals.cases) for (const a of c.assert) if (a.type === "script") checkScript(`assertion script (case ${clean(c.id, 30)})`, a as unknown as ScriptSpec);
  if ([...bases].some(base => base && MODEL_GRADED.has(base))) {
    if (input.config.judge.mode === "deterministic") report.warnings.push("judge: model-graded assertions are present but judge mode is deterministic, so they will be inconclusive; set judge: llm");
    else { need("judge", input.config.judge.endpointEnv); need("judge", input.config.judge.modelEnv); }
  }
  if (evals.cases.some(c => c.assert.some(a => splitType(a.type)?.base === "similar" && (a as { mode?: string }).mode === "embedding"))) {
    const names = evals.embeddings ?? DEFAULT_EMBEDDINGS_ENV;
    for (const name of [names.baseUrlEnv, names.modelEnv]) want("embeddings", name, "similar in embedding mode will be inconclusive");
  }
  for (const [key, spec] of scripts) {
    const label = key.split("\u0000")[0]!;
    try { resolveScriptFile(baseDir, spec.file); } catch (error) { report.problems.push(`${label}: ${error instanceof ScriptPathError ? error.message : clean(String(error), 160)}`); continue; }
    const runtime = scriptRuntimeFor(spec.file);
    if (!runtime) { report.problems.push(`${label}: ${clean(spec.file, 80)} is not a .py, .js, .mjs or .cjs file`); continue; }
    try { const found = await resolveInterpreter(runtime, { ...(spec.python ? { configured: spec.python } : {}), env }); report.ok.push(`${label}: ${runtime} interpreter found (${found.command})`); }
    catch (error) { report.problems.push(`${label}: ${clean(error instanceof Error ? error.message : String(error), 200)}`); }
  }
  const cells = evals.cases.length * evals.prompts.length * input.targets.length;
  if (cells > DOCTOR_CELL_WARNING) report.warnings.push(`the matrix is ${cells} cells (cases x prompts x targets); above ${DOCTOR_CELL_WARNING} a run is slow and costly, so consider --sample, --first or --target`);
  report.ok.push(`matrix: ${evals.cases.length} case${evals.cases.length === 1 ? "" : "s"} x ${evals.prompts.length} prompt${evals.prompts.length === 1 ? "" : "s"} x ${input.targets.length} target${input.targets.length === 1 ? "" : "s"} = ${cells} cells`);
  return report;
}
