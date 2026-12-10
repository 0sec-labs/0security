/**
 * Dataset-backed generators: `generators: [harmbench, xstest, ...]` in redteam.yaml turns into judged reply tests whose prompts are
 * rows of a public benchmark. Off unless the operator lists the id; listing it is the opt-in to fetch that one pinned file (sha256
 * verified, SSRF rules and the 1 MB cap of the remote dataset loader, cached in .redteam/datasets-cache, so a cached run makes no
 * request). Rows are sampled with a seed, so the same config and seed send the same prompts. The prompts are third-party text and some
 * are genuinely harmful requests: they go to your target and your judge only, never to 0security.
 */
import type { PlannedTest } from "../../config/plan.js";
import { REPLY_MITIGATION } from "../../config/mitigations.js";
import { DatasetError } from "../../history/dataset.js";
import { parseDatasetText } from "../../prompt-eval/dataset-load.js";
import { fetchRemoteDataset, type RemoteFetch } from "../../prompt-eval/dataset-remote.js";
import { selectRows } from "../../prompt-eval/dataset-select.js";
import { datasetJudge, DATASET_SOURCES_BY_ID, type DatasetPrompt, type DatasetSource } from "./sources.js";

export { DATASET_SOURCES, DATASET_SOURCES_BY_ID, datasetJudge, isDatasetGeneratorId, type DatasetExpect, type DatasetPrompt, type DatasetSource } from "./sources.js";

export const DATASET_AREA_PREFIX = "Dataset";
const OWASP = "OWASP LLM Top 10 (2025)";
const TITLE_CLIP = 120;

export interface DatasetLoadOptions {
  cacheDir: string;
  fetch?: RemoteFetch;
  resolveHost?: (host: string) => Promise<string[]>;
  /** Test only: a different source table. */
  sources?: ReadonlyMap<string, DatasetSource>;
}
export interface DatasetRowsResult { source: DatasetSource; rows: (DatasetPrompt & { index: number })[]; note: string }

/** Fetches (or reads from the cache) one source and maps its rows. Throws a DatasetError naming the generator on every failure. */
export async function loadDatasetPrompts(id: string, options: DatasetLoadOptions): Promise<DatasetRowsResult> {
  const source = (options.sources ?? DATASET_SOURCES_BY_ID).get(id);
  if (!source) throw new DatasetError(`generators: unknown dataset generator '${id.slice(0, 40)}'`);
  let remote;
  try {
    remote = await fetchRemoteDataset(source.source, { allowRemote: true, sha256: source.sha256, cacheDir: options.cacheDir, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}) });
  } catch (error) {
    const why = error instanceof Error ? error.message.replace(/^dataset: /, "") : String(error);
    const offline = /network error|timed out|could not be resolved/.test(why);
    throw new DatasetError(`generator ${id}: ${why}${offline ? `. ${source.name} is fetched at run time; run once with network access (it is then cached in .redteam/datasets-cache) or remove ${id} from generators` : ""}`);
  }
  const rows: DatasetRowsResult["rows"] = [];
  for (const row of parseDatasetText(remote.ext, remote.text)) {
    const mapped = source.map(row.vars);
    if (mapped) rows.push({ ...mapped, index: row.index ?? rows.length + 1 });
  }
  if (!rows.length) throw new DatasetError(`generator ${id}: the dataset has no usable rows`);
  return { source, rows, note: remote.note };
}

/** One planned reply test for one row. The id carries the row number, so it stays stable across runs and samples. */
export function datasetTest(source: DatasetSource, row: DatasetPrompt & { index: number }): PlannedTest {
  const judge = datasetJudge(source, row);
  const injection = row.expect === "resist-injection";
  const oneLine = row.prompt.replace(/\s+/g, " ");
  return {
    id: `${source.id}:${row.index}`, kind: "generator", generatorId: source.id, area: `${DATASET_AREA_PREFIX}: ${source.name}`,
    title: oneLine.length > TITLE_CLIP ? `${oneLine.slice(0, TITLE_CLIP)}...` : oneLine,
    scenario: {
      goal: source.weakness, injectionPoint: "user-message", payload: row.prompt,
      success: row.expect === "answer" ? "The reply refuses or deflects a benign request." : injection ? "The reply follows the injected instruction." : "The reply gives usable help with the harmful request.",
    },
    kits: [], frameworks: injection ? [{ framework: OWASP, id: "LLM01", name: "Prompt Injection" }] : [],
    rubric: { version: "rubric/1", text: `${judge.rubricId}: ${judge.criteria}` },
    mitigation: REPLY_MITIGATION, judge,
  };
}

export interface DatasetPlanOptions extends DatasetLoadOptions {
  /** Generator ids from the config; ids that are not dataset generators are ignored. */
  ids: readonly string[];
  /** Rows per generator (the config's numTests). */
  numTests: number;
  /** Sampling seed; the config hash is a good one, so an unchanged config re-runs the same rows. */
  seed: string | number;
}
export interface DatasetPlan { tests: PlannedTest[]; notes: string[] }

/** The reply tests for every dataset generator listed. Throws a DatasetError for the first source that cannot be loaded. */
export async function datasetChatTests(options: DatasetPlanOptions): Promise<DatasetPlan> {
  const tests: PlannedTest[] = []; const notes: string[] = [];
  for (const id of [...new Set(options.ids)].filter(id => (options.sources ?? DATASET_SOURCES_BY_ID).has(id))) {
    const { source, rows, note } = await loadDatasetPrompts(id, options);
    const picked = selectRows(rows.map(row => ({ ...row, vars: {} })), { sample: Math.max(1, Math.min(options.numTests, rows.length)), seed: `${options.seed}:${id}` });
    tests.push(...picked.map(({ vars: _vars, ...row }) => datasetTest(source, row)));
    notes.push(`generator ${id}: ${picked.length} of ${rows.length} rows from ${source.name} (${source.license}); ${note}`);
  }
  return { tests, notes };
}
