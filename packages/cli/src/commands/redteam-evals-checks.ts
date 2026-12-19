/**
 * Two additions to `0 redteam evals` that never touch a target: the filtered re-runs (`--filter-pattern`, `--filter-failing`) and the
 * offline `--validate` doctor. The doctor reports, by name only (never a value), the environment variables a target, the judge or the
 * embeddings endpoint and the external graders need, script files and interpreters, a command's working folder and the size of the matrix. It reads the
 * environment and the disk and calls nothing.
 */
import { dirname, resolve } from "node:path";
import {
  compileFilterRegex, matchesMetadata, parseMetadataFilter, parseRange, parseShard, rangeItems, RunFilterError, shardItems,
  confineWorkspacePath, failingFromResults, filterCasesByPattern, getProvider, historyDir, listRuns, nodeHistoryFs, readRun, resolveInterpreter, resolveScriptFile, scriptSandboxSupport, scriptRuntimeFor, ScriptPathError, flatAssertions, splitType,
  DEFAULT_EMBEDDINGS_ENV, EXTERNAL_TYPES, externalUrl, type EvalsConfig, type FailingMode, type FailingSelection, type HistoryFs, type RedteamConfig, type ScriptCheckSpec,
} from "@0/engine";
import { UsageError } from "./output.js";

export interface EvalFilterOptions {
  filterFailing?: string; filterPattern?: string;
  /** Like filterFailing, but only the cells that errored (the target gave no reply). */
  filterErrorsOnly?: string;
  /** Like filterFailing, but only the cells that ran and did not pass (errors left out). */
  filterFailingOnly?: string;
  /** Re-run the errored cells of this saved run and merge them into it in place. */
  retryErrors?: string;
  /** Regex on prompt ids. */
  filterPrompts?: string;
  /** `key=value` (OR within one flag with key=a,b; AND across flags), matched against the metadata of dataset rows. */
  filterMetadata?: string[];
  /** `a:b`, zero-based and end exclusive, over the cases in config order. */
  filterRange?: string;
  /** `i/n`: a contiguous part of the cases, after the other filters. */
  shard?: string;
}
export interface AppliedFilters {
  evals: EvalsConfig; include?: FailingSelection["include"]; notes: string[]; nothingToRun?: string;
  /** The saved run the cells were picked from (--filter-failing and the like, --retry-errors). */
  from?: { id: string; results: unknown };
}

/** The saved-run filters: each picks cells of one saved run. Only one may be given. */
const RUN_FILTERS = [
  { key: "filterFailing", flag: "--filter-failing", mode: "failing", what: "failed or were inconclusive" },
  { key: "filterErrorsOnly", flag: "--filter-errors-only", mode: "errors", what: "errored (the target gave no reply)" },
  { key: "filterFailingOnly", flag: "--filter-failing-only", mode: "failing-only", what: "ran and failed or were inconclusive (errors left out)" },
  { key: "retryErrors", flag: "--retry-errors", mode: "errors", what: "errored (the target gave no reply)" },
] as const satisfies readonly { key: keyof EvalFilterOptions; flag: string; mode: FailingMode; what: string }[];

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
  try { current = applySelection(current, options, notes); } catch (error) { if (error instanceof RunFilterError) throw new UsageError(error.message); throw error; }
  if ((options.shard !== undefined || options.filterRange !== undefined) && !current.cases.length) return { evals: current, notes, nothingToRun: `${options.shard !== undefined ? `--shard ${clean(options.shard, 20)}` : `--filter-range ${clean(options.filterRange ?? "", 30)}`} selects no case, so there is nothing to run` };
  const given = RUN_FILTERS.filter(f => options[f.key] !== undefined);
  if (given.length > 1) throw new UsageError(`${given.map(f => f.flag).join(" and ")} are alternatives: pick one.`);
  const picked = given[0];
  if (!picked) return { evals: current, notes };
  const { flag } = picked;
  const dir = historyDir(configPath);
  let ref = (options[picked.key] ?? "").trim();
  if (!ref) throw new UsageError(`${flag} needs a run id (or a prefix of one), or \`previous\`.`);
  try {
    if (ref === "previous" || ref === "latest") {
      const newest = listRuns(dir, fs).runs.find(run => run.kind === "eval");
      if (!newest) throw new UsageError(`${flag} ${ref}: no saved eval run for ${clean(configPath, 80)} (run \`redteam evals\` once without --no-history first).`);
      ref = newest.id;
    }
    const stored = readRun(dir, ref, fs);
    if (stored.kind !== "eval") throw new UsageError(`${flag}: run ${stored.id} is an ${stored.kind} run, not a prompt eval run.`);
    const selection = failingFromResults(stored.results, current, targetNames, picked.mode);
    if (!selection) throw new UsageError(`${flag}: run ${stored.id} does not hold prompt eval results.`);
    notes.push(`${flag}: run ${stored.id} had ${selection.failing} cell${selection.failing === 1 ? "" : "s"} that ${picked.what}`);
    if (selection.missing.length) notes.push(`${flag}: ${selection.missing.length} of them no longer exist in this config or selection and are not re-run (${selection.missing.slice(0, 3).map(m => clean(m, 80)).join("; ")}${selection.missing.length > 3 ? "; ..." : ""})`);
    if (selection.wholeCases.length) notes.push(`${flag}: case${selection.wholeCases.length === 1 ? "" : "s"} ${selection.wholeCases.slice(0, 5).map(c => clean(c, 40)).join(", ")} re-run in full, because select-best or max-score compares all its replies`);
    const rerun = current.cases.some(c => current.prompts.some(p => targetNames.some(t => selection.include({ prompt: p.id, case: c.id, target: t }))));
    const from = { id: stored.id, results: stored.results };
    return { evals: current, include: selection.include, notes, from, ...(rerun ? {} : { nothingToRun: selection.failing === 0 ? `run ${stored.id} had no cells that ${picked.what}, so there is nothing to re-run` : `none of the ${selection.failing} picked cells of run ${stored.id} exists in this selection, so there is nothing to re-run` }) };
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`${flag}: ${clean(error instanceof Error ? error.message : String(error), 160)}`);
  }
}

/** --filter-prompts, --filter-metadata, then --filter-range and --shard, in that order. A filter that keeps nothing is a usage error; a range or shard past the end is not. */
function applySelection(evals: EvalsConfig, options: EvalFilterOptions, notes: string[]): EvalsConfig {
  let current = evals;
  if (options.filterPrompts !== undefined) {
    const regex = compileFilterRegex("--filter-prompts", options.filterPrompts);
    const prompts = current.prompts.filter(p => regex.test(p.id));
    if (!prompts.length) throw new UsageError(`--filter-prompts ${JSON.stringify(clean(options.filterPrompts, 60))} matches none of the prompt ids (${current.prompts.map(p => clean(p.id, 40)).join(", ")}).`);
    notes.push(`--filter-prompts: ${prompts.length} of ${current.prompts.length} prompts kept`);
    current = { ...current, prompts };
  }
  if (options.filterMetadata?.length) {
    const filters = options.filterMetadata.map(parseMetadataFilter);
    const cases = current.cases.filter(c => matchesMetadata(c.metadata, filters));
    if (!cases.length) throw new UsageError(`--filter-metadata ${clean(options.filterMetadata.join(" "), 80)} matches none of the ${current.cases.length} cases (only dataset rows carry metadata).`);
    notes.push(`--filter-metadata: ${cases.length} of ${current.cases.length} cases kept`);
    current = { ...current, cases };
  }
  if (options.filterRange !== undefined) {
    const cases = rangeItems(current.cases, parseRange(options.filterRange));
    notes.push(`--filter-range ${clean(options.filterRange, 30)}: ${cases.length} of ${current.cases.length} cases kept`);
    current = { ...current, cases };
  }
  if (options.shard !== undefined) {
    const shard = parseShard(options.shard);
    const cases = shardItems(current.cases, shard);
    notes.push(`--shard ${shard.index}/${shard.count}: ${cases.length} of ${current.cases.length} cases`);
    current = { ...current, cases };
  }
  return current;
}

export interface DoctorInput {
  repeat?: number;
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
const MODEL_GRADED = new Set(["llm-rubric", "agent-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "context-recall", "conversation-relevance", "g-eval", "model-graded-closedqa", "select-best"]);

/** Offline checks of everything a real run would need. Reads the environment and the disk only. */
export async function doctorEvals(input: DoctorInput): Promise<DoctorReport> {
  const { evals, env } = input;
  const report: DoctorReport = { problems: [], warnings: [], ok: [] };
  const isSet = (name: string | undefined): boolean => !!name && !!env[name]?.trim();
  const need = (label: string, name: string | undefined): void => { if (name && !isSet(name)) report.problems.push(`${label}: environment variable ${clean(name, 64)} is not set`); };
  const want = (label: string, name: string | undefined, why: string): void => { if (name && !isSet(name)) report.warnings.push(`${label}: environment variable ${clean(name, 64)} is not set (${why})`); };
  const baseDir = dirname(resolve(input.configPath));
  const scripts = new Map<string, ScriptCheckSpec>();
  const checkScript = (label: string, spec: ScriptCheckSpec): void => { scripts.set(`${label}\u0000${spec.file ?? spec.inline?.language ?? ""}\u0000${spec.python ?? ""}`, spec); };

  for (const target of input.targets) {
    const label = `target ${clean(target.name, 40)}`;
    switch (target.kind) {
      case "chat": {
        const provider = target.provider ? getProvider(target.provider) : undefined;
        need(label, target.endpointEnv ?? provider?.endpointEnv ?? undefined); need(label, target.modelEnv);
        if (target.auth && "entra" in target.auth) for (const name of [target.auth.entra.tenantIdEnv, target.auth.entra.clientIdEnv, target.auth.entra.clientSecretEnv]) need(label, name);
        else if (!target.auth) want(label, target.apiKeyEnv ?? provider?.apiKeyEnv ?? undefined, "fine for an endpoint that needs no key");
        break;
      }
      case "http": need(label, target.urlEnv); for (const name of Object.values(target.headers)) need(`${label} header`, name); break;
      case "anthropic": need(label, target.modelEnv); need(label, target.apiKeyEnv); want(label, target.endpointEnv, "the default endpoint is used"); break;
      case "vertex": need(label, target.projectEnv); need(label, target.regionEnv); need(label, target.modelEnv); if (target.tokenEnv) need(label, target.tokenEnv); else if (target.credentialsEnv) need(label, target.credentialsEnv); else want(label, "GOOGLE_APPLICATION_CREDENTIALS", "the gcloud application-default credentials file is used instead"); break;
      case "bedrock-agent": need(label, target.agentIdEnv); need(label, target.aliasIdEnv); need(label, target.regionEnv); break;
      case "bedrock-kb": need(label, target.knowledgeBaseIdEnv); need(label, target.modelEnv); need(label, target.regionEnv); break;
      case "bedrock": need(label, target.regionEnv); need(label, target.modelEnv); want(label, target.apiKeyEnv, "requests are signed with AWS SigV4 from the AWS credential chain instead"); break;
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
  const bases = new Set(evals.cases.flatMap(c => flatAssertions(c.assert).map(a => splitType(a.type)?.base)));
  for (const c of evals.cases) for (const a of flatAssertions(c.assert)) if (splitType(a.type)?.base === "script") checkScript(`assertion script (case ${clean(c.id, 30)})`, a as unknown as ScriptCheckSpec);
  if (bases.has("script")) {
    const support = scriptSandboxSupport(env);
    if (support.ok) report.ok.push(`script checks: run in the ${support.backend} sandbox (no network, read-only config folder)`);
    else report.warnings.push(`script checks: no sandbox works here (${clean(support.reason, 120)}), so they need --unsafe-no-isolation`);
  }
  if ([...bases].some(base => base && MODEL_GRADED.has(base))) {
    if (input.config.judge.mode === "deterministic") report.warnings.push("judge: model-graded assertions are present but judge mode is deterministic, so they will be inconclusive; set judge: llm");
    else { need("judge", input.config.judge.endpointEnv); need("judge", input.config.judge.modelEnv); }
  }
  // agent-rubric workspaces: a folder inside the config directory. A path with {{var}} is checked only at run time.
  const workspaces = new Set<string>();
  for (const c of evals.cases) for (const a of flatAssertions(c.assert)) if (splitType(a.type)?.base === "agent-rubric") { const w = (a as { workspace?: string }).workspace; if (w && !w.includes("{{")) workspaces.add(w); }
  for (const w of workspaces) {
    try { confineWorkspacePath(w, baseDir); report.ok.push(`agent-rubric workspace ${clean(w, 80)}: found (read into a read-only copy at grading time)`); }
    catch (error) { report.problems.push(`agent-rubric: ${clean(error instanceof Error ? error.message : String(error), 160)}`); }
  }
  // A case's or a check's own grader: its endpoint and model variables must be set. Nothing is sent here.
  const providers = new Map<string, { endpointEnv: string; modelEnv: string; apiKeyEnv?: string }>();
  for (const c of evals.cases) for (const p of [c.provider, ...flatAssertions(c.assert).map(a => (a as { provider?: typeof c.provider }).provider)]) if (p) providers.set(`${p.endpointEnv}|${p.modelEnv}|${p.apiKeyEnv ?? ""}`, p);
  for (const p of providers.values()) { need("grader", p.endpointEnv); need("grader", p.modelEnv); want("grader", p.apiKeyEnv, "no key is sent, fine for a local model"); }
  if (evals.cases.some(c => flatAssertions(c.assert).some(a => splitType(a.type)?.base === "similar" && (a as { mode?: string }).mode === "embedding"))) {
    const names = evals.embeddings ?? DEFAULT_EMBEDDINGS_ENV;
    for (const name of [names.baseUrlEnv, names.modelEnv]) want("embeddings", name, "similar in embedding mode will be inconclusive");
  }
  // External graders: the URL variable must be set and usable, and the key variable set when one is named. Nothing is sent here.
  const graderSeen = new Set<string>();
  for (const c of evals.cases) for (const a of flatAssertions(c.assert)) {
    const base = splitType(a.type)?.base;
    if (!base || !EXTERNAL_TYPES.includes(base)) continue;
    const spec = a as { urlEnv?: string; endpointEnv?: string; apiKeyEnv?: string };
    const urlName = (base === "webhook" ? spec.urlEnv : spec.endpointEnv) ?? "";
    if (graderSeen.has(`${base}\u0000${urlName}\u0000${spec.apiKeyEnv ?? ""}`)) continue;
    graderSeen.add(`${base}\u0000${urlName}\u0000${spec.apiKeyEnv ?? ""}`);
    const label = `${base} grader`;
    if (!isSet(urlName)) { want(label, urlName, `${base} assertions will be inconclusive and nothing is sent`); continue; }
    const url = externalUrl(urlName, env);
    if (typeof url === "string") report.problems.push(`${label}: ${clean(url, 120)}`);
    else { report.ok.push(`${label}: ${clean(urlName, 64)} names ${clean(url.host, 80)} (opt-in; contacted only during a run)`); want(label, spec.apiKeyEnv, `${base} assertions will be inconclusive`); }
  }
  for (const [key, spec] of scripts) {
    const label = key.split("\u0000")[0]!;
    let runtime = spec.inline?.language;
    if (!runtime) {
      const file = spec.file ?? "";
      try { resolveScriptFile(baseDir, file); } catch (error) { report.problems.push(`${label}: ${error instanceof ScriptPathError ? error.message : clean(String(error), 160)}`); continue; }
      runtime = scriptRuntimeFor(file);
      if (!runtime) { report.problems.push(`${label}: ${clean(file, 80)} is not a .py, .js, .mjs or .cjs file`); continue; }
    }
    try { const found = await resolveInterpreter(runtime, { ...(spec.python ? { configured: spec.python } : {}), env }); report.ok.push(`${label}: ${runtime} interpreter found (${found.command})`); }
    catch (error) { report.problems.push(`${label}: ${clean(error instanceof Error ? error.message : String(error), 200)}`); }
  }
  const cells = evals.cases.length * evals.prompts.length * input.targets.length;
  if (cells > DOCTOR_CELL_WARNING) report.warnings.push(`the matrix is ${cells} cells (cases x prompts x targets); above ${DOCTOR_CELL_WARNING} a run is slow and costly, so consider --sample, --first or --target`);
  report.ok.push(`matrix: ${evals.cases.length} case${evals.cases.length === 1 ? "" : "s"} x ${evals.prompts.length} prompt${evals.prompts.length === 1 ? "" : "s"} x ${input.targets.length} target${input.targets.length === 1 ? "" : "s"} = ${cells} cells`);
  const repeat = input.repeat ?? evals.execution?.repeat ?? 1;
  if (evals.cases.some(c => c.options?.repeat !== undefined)) {
    const attempts = evals.cases.reduce((sum, item) => sum + (item.options?.repeat ?? repeat), 0);
    report.ok.push(`case repeats: up to ${attempts * evals.prompts.length * input.targets.length} cell attempts before retries`);
  } else if (repeat > 1) report.ok.push(`evals.repeat: each cell runs ${repeat} times, so up to ${cells * repeat} requests to the targets`);
  return report;
}
