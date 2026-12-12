/**
 * Turns the remote dataset source a case names into what to fetch, with no network and no Node imports (the config check uses it too).
 * Three forms are recognised:
 * - a Google Sheets link (docs.google.com/spreadsheets/d/<id>/edit#gid=N, or a published /d/e/<id>/pub link) becomes that sheet's CSV
 *   export URL; the sheet must be shared as "anyone with the link can view", because no Google credentials are ever sent;
 * - hf://datasets/<org>/<name>[@rev]/<path/to/file> is one file on huggingface.co, as before;
 * - hf://datasets/<org>/<name>[?split=..&config=..&limit=..] is the rows of one split, read from the Hugging Face datasets server
 *   (the same service the dataset viewer uses, so parquet-only datasets work too) and turned into JSONL here.
 * Any other https:// URL is used as written.
 */
import { DATASET_LIMITS, DatasetError } from "../history/dataset.js";

export const HF_ROWS_HOST = "datasets-server.huggingface.co";
/** The datasets server answers at most 100 rows per request. */
export const HF_ROWS_PAGE = 100;

export type RemoteSource =
  | { kind: "file"; url: string; ext: string | undefined }
  | { kind: "sheet"; url: string; ext: "csv" }
  | { kind: "hf-rows"; dataset: string; config: string; split: string; limit: number; url: string };

const fail = (message: string): never => { throw new DatasetError(message); };
const HF_FILE_HINT = "dataset: use hf://datasets/<org>/<name>[@rev]/<path/to/file> or hf://datasets/<org>/<name>?split=<split>&config=<config>";
const PARAM = /^[\w.-]{1,100}$/;
export const remoteExt = (path: string): string | undefined => /\.(csv|tsv|jsonl|ndjson|json|ya?ml)$/i.exec(path)?.[1]?.toLowerCase();

/** The rows URL for one page of an hf:// split. */
export function huggingFaceRowsUrl(source: { dataset: string; config: string; split: string }, offset: number, length: number): string {
  const query = new URLSearchParams({ dataset: source.dataset, config: source.config, split: source.split, offset: String(offset), length: String(length) });
  return `https://${HF_ROWS_HOST}/rows?${query.toString()}`;
}

function parseHuggingFace(source: string): RemoteSource {
  const m = /^hf:\/\/datasets\/([A-Za-z0-9][\w.-]*)\/([\w.-]+?)(?:@([\w.-]+))?(?:\/([\w.\-/]+))?(?:\?([^#]*))?$/.exec(source);
  if (!m) return fail(HF_FILE_HINT);
  const [, org, name, rev, path, query] = m as unknown as [string, string, string, string | undefined, string | undefined, string | undefined];
  if (path !== undefined) {
    if (query !== undefined) return fail("dataset: split and config apply to a whole dataset, not to one file; drop the file path or the ?query");
    if (path.split("/").some(part => part === ".." || part === "." || part === "")) return fail(HF_FILE_HINT);
    return { kind: "file", url: `https://huggingface.co/datasets/${org}/${name}/resolve/${rev ?? "main"}/${path}`, ext: remoteExt(path) };
  }
  if (rev !== undefined) return fail("dataset: the Hugging Face rows service reads the default branch only; drop @rev and pin the rows with evals.datasets.sha256, or name one file with @rev/<path>");
  const params = new URLSearchParams(query ?? "");
  const picked: Record<string, string> = { split: "test", config: "default" };
  let limit: number = DATASET_LIMITS.rows;
  for (const [key, value] of params) {
    if (key === "limit") {
      if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > DATASET_LIMITS.rows) return fail(`dataset: limit must be a whole number from 1 to ${DATASET_LIMITS.rows}`);
      limit = Number(value);
    } else if (key === "split" || key === "config") {
      if (!PARAM.test(value)) return fail(`dataset: ${key} must be letters, digits, '.', '_' or '-'`);
      picked[key] = value;
    } else return fail(`dataset: unknown hf:// parameter ${JSON.stringify(key.slice(0, 40))}; use split, config or limit`);
  }
  const dataset = `${org}/${name}`;
  const rows = { dataset, config: picked["config"]!, split: picked["split"]! };
  // The URL without offset and length identifies the rows for the cache.
  return { kind: "hf-rows", ...rows, limit, url: `https://${HF_ROWS_HOST}/rows?${new URLSearchParams(rows).toString()}&limit=${limit}` };
}

/** A docs.google.com/spreadsheets link -> its CSV export URL; undefined for any other URL. Throws for a Sheets link it cannot map. */
export function googleSheetsCsvUrl(raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.hostname.toLowerCase() !== "docs.google.com" || !url.pathname.startsWith("/spreadsheets/")) return undefined;
  const gid = url.searchParams.get("gid") ?? new URLSearchParams(url.hash.slice(1)).get("gid") ?? undefined;
  if (gid !== undefined && !/^\d{1,12}$/.test(gid)) return fail("dataset: the Google Sheets gid must be a number");
  const tail = gid !== undefined ? `&gid=${gid}` : "";
  const published = /^\/spreadsheets\/d\/e\/([\w-]{10,200})\/pub(?:html)?\/?$/.exec(url.pathname);
  if (published) return `https://docs.google.com/spreadsheets/d/e/${published[1]}/pub?output=csv${tail}`;
  const shared = /^\/spreadsheets\/d\/([\w-]{10,200})(?:\/.*)?$/.exec(url.pathname);
  if (shared && shared[1] !== "e") return `https://docs.google.com/spreadsheets/d/${shared[1]}/export?format=csv${tail}`;
  return fail("dataset: use a Google Sheets link of the form https://docs.google.com/spreadsheets/d/<id>/edit#gid=<n>");
}

/** Resolves a remote source (https:// or hf://) to what is fetched. Throws a DatasetError for a form it does not accept. */
export function resolveRemoteSource(source: string): RemoteSource {
  if (/^hf:\/\//i.test(source)) return parseHuggingFace(source);
  const sheet = googleSheetsCsvUrl(source);
  if (sheet) return { kind: "sheet", url: sheet, ext: "csv" };
  let path: string;
  try { path = new URL(source).pathname; } catch { return fail("dataset: the URL is not valid"); }
  return { kind: "file", url: source, ext: remoteExt(path) };
}

/** hf://datasets/org/name[@rev]/path -> the https URL of that one file. */
export function huggingFaceUrl(source: string): string {
  const resolved = /^hf:\/\//i.test(source) ? parseHuggingFace(source) : undefined;
  return resolved?.kind === "file" ? resolved.url : fail(HF_FILE_HINT);
}

/** The rows of one datasets-server page as JSONL lines. Nested values (lists, objects, image links) become JSON text. */
export function huggingFaceRowsToJsonl(json: unknown): { lines: string[]; total: number | undefined } {
  if (typeof json !== "object" || json === null || !Array.isArray((json as { rows?: unknown }).rows)) return fail("dataset: the Hugging Face rows service returned an unexpected answer");
  const body = json as { rows: unknown[]; num_rows_total?: unknown };
  const lines = body.rows.map((entry, index) => {
    const row = typeof entry === "object" && entry !== null ? (entry as { row?: unknown }).row : undefined;
    if (typeof row !== "object" || row === null || Array.isArray(row)) return fail(`dataset: Hugging Face row ${index + 1} is not an object`);
    const flat: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
      flat[key] = value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : JSON.stringify(value);
    }
    return JSON.stringify(flat);
  });
  return { lines, total: typeof body.num_rows_total === "number" ? body.num_rows_total : undefined };
}
