/**
 * Dataset handling of `0 redteam evals`: row selection flags (--filter-tag, --first, --sample with --seed), the opt-in fetch of a remote
 * dataset (only with `evals.datasets.allowRemote: true` and a case that names the URL; see the `redteam-eval-datasets-remote` entry in
 * scripts/egress-inventory.json) and `--validate` / `--validate-dataset`, which check datasets without running any target. The request
 * itself is made by the engine's dataset-remote.ts; this file only passes it the CLI's fetch and, for a sharepoint:// source, the
 * Entra ID token provider that reads the SHAREPOINT_* (or workload identity) variables (`redteam-eval-datasets-sharepoint`).
 * Prompts that name a registry `source:` (langfuse://, helicone://, portkey://) are resolved first, only with
 * `evals.promptSources.allowRemote: true` (`redteam-eval-prompt-sources`; the request is made by the engine's prompt-sources.ts).
 */
import { join } from "node:path";
import { createSharePointTokenProvider, DatasetError, expandDatasets, fetchRemoteDatasets, PromptSourceError, resolvePromptSources, type EvalsConfig, templateVarRoots, type ExpandedEvals, type PromptFetch, type PromptSourceRecord, type RemoteFetch, type DatasetSelectOptions } from "@0/engine";
import { UsageError } from "./output.js";

export interface EvalsDatasetOptions { filterTag?: string[]; first?: number; sample?: number; seed?: string; validate?: boolean; validateDataset?: string }
// eslint-disable-next-line no-control-regex
const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export function selectionFrom(options: EvalsDatasetOptions): DatasetSelectOptions {
  for (const [flag, value] of [["--first", options.first], ["--sample", options.sample]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) throw new UsageError(`${flag} must be a whole number of 1 or more.`);
  }
  if (options.seed !== undefined && options.sample === undefined) throw new UsageError("--seed only applies together with --sample.");
  return { ...(options.filterTag?.length ? { filterTags: options.filterTag } : {}), ...(options.first !== undefined ? { first: options.first } : {}), ...(options.sample !== undefined ? { sample: options.sample } : {}), ...(options.seed !== undefined ? { seed: options.seed } : {}) };
}

/** Expands the datasets of an evals block. `validateDataset` swaps the cases for one case that names that file. Throws UsageError. */
export async function expandForCli(evals: EvalsConfig, baseDir: string, label: string, options: EvalsDatasetOptions, fetchImpl: RemoteFetch, env: Readonly<NodeJS.ProcessEnv> = process.env): Promise<ExpandedEvals & { promptSources: PromptSourceRecord[] }> {
  const select = selectionFrom(options);
  const declared: EvalsConfig = options.validateDataset
    ? { ...evals, cases: [{ id: "dataset", vars: {}, assert: evals.cases.find(c => c.dataset)?.assert ?? [], dataset: options.validateDataset }] }
    : evals;
  try {
    const sourced = await resolvePromptSources(declared, { env, cacheDir: join(baseDir, ".redteam", "prompt-sources-cache"), fetch: fetchImpl as unknown as PromptFetch });
    const target = sourced.evals;
    const remote = await fetchRemoteDatasets(target, { cacheDir: join(baseDir, ".redteam", "datasets-cache"), fetch: fetchImpl, sharePointToken: createSharePointTokenProvider({ env, fetch: fetchImpl as unknown as typeof fetch }) });
    const expanded = expandDatasets(target, baseDir, undefined, { select, remote });
    if (Object.keys(select).length && !target.cases.some(c => c.dataset)) expanded.notes.push("--filter-tag, --first and --sample apply to dataset cases only; no case names a dataset");
    return { ...expanded, notes: [...sourced.notes, ...expanded.notes], promptSources: sourced.records };
  } catch (error) {
    if (error instanceof DatasetError || error instanceof PromptSourceError) throw new UsageError(`${label}: ${clean(error.message).slice(0, 240)}`);
    throw error;
  }
}

/** Problems `--validate` reports beyond the dataset itself: a prompt placeholder that some expanded case has no value for. */
export function validationProblems(evals: EvalsConfig): string[] {
  const problems: string[] = [];
  const stored = new Set<string>();
  for (const c of evals.cases) {
    const has = (name: string) => Object.hasOwn(c.vars, name) || Object.hasOwn(c.derivedVars ?? {}, name) || stored.has(name);
    for (const [name, template] of Object.entries(c.derivedVars ?? {})) {
      const missing = templateVarRoots(template).find(root => !has(root));
      if (Object.hasOwn(c.vars, name) && problems.length < 20) problems.push(`case ${c.id}: derivedVars.${name} conflicts with an input variable`);
      if (missing && problems.length < 20) problems.push(`case ${c.id}: derivedVars.${name} uses {{${missing}}}, which the row does not define`);
    }
    for (const p of evals.prompts) {
      if (c.prompts && !c.prompts.includes(p.id)) continue;
      const missing = templateVarRoots(p.template).find(name => !has(name));
      if (missing && problems.length < 20) problems.push(`case ${c.id}: prompt ${p.id} uses {{${missing}}}, which the row does not define`);
    }
    if (c.storeOutputAs) stored.add(c.storeOutputAs);
  }
  return problems;
}
