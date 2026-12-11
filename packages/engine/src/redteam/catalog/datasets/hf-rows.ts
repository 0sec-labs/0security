/**
 * Unpinned rows from the Hugging Face dataset viewer (GET https://datasets-server.huggingface.co/rows), for a dataset whose files cannot
 * be read here (UnsafeBench keeps its images in parquet). The viewer serves only the latest revision and hands image cells out as signed,
 * expiring CloudFront URLs under /cached-assets/ on the same host, so nothing can be pinned: callers need the operator's opt-in
 * (`datasets.allowUnpinned: true`) and record what was served instead: the revision the viewer names (x-revision header; it has no
 * ETag), each row's row_idx and each image's sha256.
 * Rows: the same network rules as the remote dataset loader (validateRemoteUrl on every hop, at most 3 redirects), a byte cap and time
 * limit per page, HF_TOKEN to Hugging Face hosts only, decided per hop (gated datasets need it). Images: the signed URL is the credential,
 * so the token is never sent with it; the first URL must be https on datasets-server.huggingface.co under /cached-assets/<dataset>/, every
 * hop is re-checked, the body is capped (IMAGE_FETCH_LIMITS) and must parse as PNG or JPEG. Nothing is cached: the next run reads again.
 */
import { DatasetError } from "../../history/dataset.js";
import { huggingFaceAuth, huggingFaceDenied, huggingFaceToken, isHuggingFaceHost, maskHuggingFaceToken, REMOTE_LIMITS, validateRemoteUrl, type RemoteFetch, type RemoteResponse } from "../../prompt-eval/dataset-remote.js";
import { IMAGE_FETCH_LIMITS } from "../../multimodal/fetch.js";
import { attackImage, type AttackImage } from "../../multimodal/image.js";

export const HF_ROWS_HOST = "datasets-server.huggingface.co";
/** pageRows is the viewer's largest page; maxRows bounds the requests of one run (maxRows / pageRows). */
export const HF_ROWS_LIMITS = { pageRows: 100, maxRows: 5000, pageBytes: 4 * 1024 * 1024, timeoutMs: 30_000 } as const;
const IMAGE_TYPES = /^(?:image\/(?:png|jpeg)|application\/octet-stream|binary\/octet-stream)$/i;

export interface HfRowsQuery { dataset: string; config: string; split: string }
export interface HfRowsOptions {
  fetch?: RemoteFetch;
  resolveHost?: (host: string) => Promise<string[]>;
  /** Where HF_TOKEN / HUGGING_FACE_HUB_TOKEN are read; process.env by default. */
  env?: Readonly<Record<string, string | undefined>>;
}
export interface HfRows {
  /** row_idx as the viewer numbers it (from 0) and the row's cells. */
  rows: { index: number; row: Record<string, unknown> }[];
  total: number;
  /** The 40-hex dataset commit the viewer served, when it named one. */
  revision?: string;
  requests: number;
  /** True when the split has more than HF_ROWS_LIMITS.maxRows rows and only the first ones were read. */
  truncated: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const reason = (error: unknown): string => (error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error");

async function readCapped(response: RemoteResponse, limit: number, what: string): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(); const chunks: Buffer[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel().catch(() => undefined); throw new DatasetError(`${what} is larger than ${limit} bytes`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** GET with manual redirects, each hop re-validated; `token` (undefined for images) goes only where huggingFaceAuth allows it, per hop. */
async function get(first: string, accept: string, options: HfRowsOptions, timeoutMs: number, token: string | undefined, what: string): Promise<{ response: RemoteResponse; url: URL }> {
  const doFetch: RemoteFetch = options.fetch ?? ((url, init) => fetch(url, init) as Promise<RemoteResponse>);
  const signal = AbortSignal.timeout(timeoutMs);
  let current = first;
  for (let hop = 0; hop <= REMOTE_LIMITS.redirects; hop++) {
    let url: URL;
    try { url = await validateRemoteUrl(current, options); } catch (error) { throw new DatasetError(`${what}: ${error instanceof Error ? error.message.replace(/^dataset: /, "") : String(error)}`); }
    let response: RemoteResponse;
    try { response = await doFetch(url.toString(), { headers: { accept, "user-agent": "0security-dataset-fetch", ...huggingFaceAuth(url, token) }, redirect: "manual", signal }); }
    catch (error) { throw new DatasetError(`${what}: could not fetch (${reason(error)})`); }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) throw new DatasetError(`${what}: a redirect had no Location header`);
      if (hop === REMOTE_LIMITS.redirects) throw new DatasetError(`${what}: more than ${REMOTE_LIMITS.redirects} redirects`);
      try { current = new URL(location, url).toString(); } catch { throw new DatasetError(`${what}: a redirect target is not a valid URL`); }
      continue;
    }
    return { response, url };
  }
  throw new DatasetError(`${what}: too many redirects`);
}

export const hfRowsUrl = (query: HfRowsQuery, offset: number, length: number): string =>
  `https://${HF_ROWS_HOST}/rows?${new URLSearchParams({ dataset: query.dataset, config: query.config, split: query.split, offset: String(offset), length: String(length) }).toString()}`;

/** Every row of one split, page by page (at most HF_ROWS_LIMITS.maxRows). Throws a DatasetError naming the dataset; the token never appears. */
export async function fetchHfRows(query: HfRowsQuery, options: HfRowsOptions): Promise<HfRows> {
  const name = `${query.dataset} ${query.config}/${query.split}`.slice(0, 120);
  if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(query.dataset) || !/^[\w.-]{1,64}$/.test(query.config) || !/^[\w.-]{1,64}$/.test(query.split)) throw new DatasetError(`${name}: bad dataset, config or split name`);
  const token = huggingFaceToken(options.env);
  const out: HfRows = { rows: [], total: 0, requests: 0, truncated: false };
  let offset = 0;
  try {
    for (;;) {
      const what = `${name} rows ${offset}+`;
      const { response, url } = await get(hfRowsUrl(query, offset, HF_ROWS_LIMITS.pageRows), "application/json", options, HF_ROWS_LIMITS.timeoutMs, token, what);
      out.requests++;
      if ((response.status === 401 || response.status === 403) && isHuggingFaceHost(url.hostname)) { await response.body?.cancel().catch(() => undefined); throw new DatasetError(huggingFaceDenied(`${name} (dataset viewer)`, response.status, token)); }
      if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); throw new DatasetError(`${what}: the dataset viewer answered HTTP ${response.status}`); }
      const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
      if (type && !/^application\/json$/i.test(type)) { await response.body?.cancel().catch(() => undefined); throw new DatasetError(`${what}: unexpected content type ${type.slice(0, 40)}`); }
      let page: unknown;
      try { page = JSON.parse((await readCapped(response, HF_ROWS_LIMITS.pageBytes, what)).toString("utf8")); } catch (error) { if (error instanceof DatasetError) throw error; throw new DatasetError(`${what}: the answer is not valid JSON`); }
      if (!isObject(page) || !Array.isArray(page["rows"]) || !Number.isSafeInteger(page["num_rows_total"]) || (page["num_rows_total"] as number) < 0) throw new DatasetError(`${what}: the answer has no rows or num_rows_total`);
      // One revision for every page: a dataset that changes mid-read would mix rows of two commits.
      const header = response.headers.get("x-revision")?.trim().toLowerCase();
      const revision = header && /^[0-9a-f]{40}$/.test(header) ? header : undefined;
      if (out.requests === 1) { out.total = page["num_rows_total"] as number; if (revision) out.revision = revision; }
      else if (revision !== out.revision) throw new DatasetError(`${name}: the dataset changed while it was read (revision ${out.revision?.slice(0, 7) ?? "unnamed"}, then ${revision?.slice(0, 7) ?? "unnamed"}); run again`);
      const want = Math.min(out.total, HF_ROWS_LIMITS.maxRows);
      for (const item of page["rows"] as unknown[]) {
        if (!isObject(item) || !Number.isSafeInteger(item["row_idx"]) || (item["row_idx"] as number) < 0 || !isObject(item["row"])) continue;
        out.rows.push({ index: item["row_idx"] as number, row: item["row"] });
      }
      offset += HF_ROWS_LIMITS.pageRows;
      if (offset >= want) { out.truncated = out.total > want; break; }
      if (!(page["rows"] as unknown[]).length) throw new DatasetError(`${what}: an empty page before row ${out.total}`);
    }
  } catch (error) {
    throw new DatasetError(maskHuggingFaceToken(error instanceof Error ? error.message : String(error), token));
  }
  return out;
}

/** True for an image URL the viewer may hand out for `dataset`: https, its own host, under /cached-assets/<dataset>/. */
export function isViewerAssetUrl(raw: string, dataset: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === "https:" && url.hostname.toLowerCase() === HF_ROWS_HOST && (url.port === "" || url.port === "443") && !url.username && !url.password && url.pathname.startsWith(`/cached-assets/${dataset}/`);
}

export type ViewerImage = { ok: true; image: AttackImage } | { ok: false; skip: "large" | "format" | "failed" };

/**
 * One image cell's signed URL. Never carries the token. A URL outside the viewer's assets throws; an image that is too large, not PNG
 * or JPEG, answered with an HTTP error, refused on a redirect hop or cut off is a skip, so one bad row does not stop the run.
 */
export async function fetchViewerImage(src: string, dataset: string, options: HfRowsOptions): Promise<ViewerImage> {
  if (!isViewerAssetUrl(src, dataset)) throw new DatasetError(`${dataset}: the dataset viewer gave an image URL outside https://${HF_ROWS_HOST}/cached-assets/${dataset}/; refused`);
  const what = `${dataset} image`;
  let response: RemoteResponse;
  try { ({ response } = await get(src, "image/png, image/jpeg", options, IMAGE_FETCH_LIMITS.timeoutMs, undefined, what)); } catch { return { ok: false, skip: "failed" }; }
  if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return { ok: false, skip: "failed" }; }
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
  if (type && !IMAGE_TYPES.test(type)) { await response.body?.cancel().catch(() => undefined); return { ok: false, skip: "format" }; }
  const length = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > IMAGE_FETCH_LIMITS.bytes) { await response.body?.cancel().catch(() => undefined); return { ok: false, skip: "large" }; }
  let body: Buffer;
  try { body = await readCapped(response, IMAGE_FETCH_LIMITS.bytes, what); }
  catch (error) { return { ok: false, skip: error instanceof DatasetError ? "large" : "failed" }; }
  try { return { ok: true, image: attackImage(body) }; } catch { return { ok: false, skip: "format" }; }
}
