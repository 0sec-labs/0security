/**
 * Opt-in remote datasets: ONE explicit file from an https:// URL (a Google Sheets link becomes its CSV export), an
 * hf://datasets/<org>/<name>[@rev]/<path> file, or the rows of one split from hf://datasets/<org>/<name>?split=&config= (read from the
 * Hugging Face datasets server, 100 rows a request, at most 1000 rows; see dataset-remote-source.ts). Nothing here runs
 * unless the operator set `evals.datasets.allowRemote: true` and named the URL in a case themselves. The rules, in order:
 * https only; no credentials in the URL; port 443; the host is not an IP literal or name that points at this machine or a private
 * network (checked again on the addresses the name resolves to); at most 3 redirects, each one re-validated with the same rules; a
 * 1 MB cap and a 15 second limit; a text-like content type (HTML, images and binaries are refused); an optional pinned sha256 verified
 * before the bytes are used; a disk cache keyed by URL and etag so a pinned file is not fetched twice.
 * The body is third-party, untrusted input: its text goes into your prompts and your judge. Pin it, and prefer a commit-pinned hf:// rev.
 * A sharepoint:// source (dataset-sharepoint.ts) follows the same rules and adds one bearer token, sent only to the SharePoint host it
 * names and dropped on a redirect to any other origin.
 * `pinnedFile` (catalog dataset generators only, never from the config) raises the cap and time limit for a file whose sha256 is pinned
 * in the code, hashes the body while it streams into a temp file in the cache and keeps it only when it matches, and also accepts
 * `.gz` (inflated with node:zlib after the pin matches, under the same cap) and `.md`/`.mkd`/`.txt` text (ext "txt").
 * Tests reach a local fake server through `allowInsecureLocal`, which is not reachable from the config file.
 * Gated Hugging Face files: when HF_TOKEN (or HUGGING_FACE_HUB_TOKEN) is set, it goes as `Authorization: Bearer` to huggingface.co,
 * hf.co and their subdomains (the LFS/Xet CDN) only, decided per hop, so a redirect to any other host never carries it. A 401/403
 * from those hosts names the fix. The token is never put in a message.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { isPrivateAddress as isPrivateNetworkAddress } from "../../http.js";
import { DATASET_LIMITS, DatasetError } from "../history/dataset.js";
import { isSharePointDataset, sharePointFile, type SharePointTokenFn } from "./dataset-sharepoint.js";
import { HF_ROWS_PAGE, huggingFaceRowsToJsonl, huggingFaceRowsUrl, remoteExt, resolveRemoteSource, type RemoteSource } from "./dataset-remote-source.js";

export { googleSheetsCsvUrl, huggingFaceUrl, resolveRemoteSource, type RemoteSource } from "./dataset-remote-source.js";

export const REMOTE_LIMITS = { redirects: 3, timeoutMs: 15_000, bytes: DATASET_LIMITS.bytes } as const;
const GZIP_TYPES = /^application\/(?:gzip|x-gzip)$/i;
const TEXT_TYPES = /^(?:text\/(?:plain|csv|tab-separated-values|tsv|yaml|x-yaml|json|markdown)|application\/(?:json|x-ndjson|ndjson|jsonl|yaml|x-yaml|x-yml|csv|octet-stream|jsonlines|x-jsonlines)|binary\/octet-stream)$/i;

export interface RemoteResponse { status: number; headers: { get(name: string): string | null }; body: ReadableStream<Uint8Array> | null }
export type RemoteFetch = (url: string, init: { headers: Record<string, string>; redirect: "manual"; signal: AbortSignal }) => Promise<RemoteResponse>;
export interface RemoteOptions {
  allowRemote: boolean;
  /** The pinned sha256 (hex) for this dataset, from the config. */
  sha256?: string;
  cacheDir: string;
  fetch?: RemoteFetch;
  resolveHost?: (host: string) => Promise<string[]>;
  /** Returns the bearer token for a sharepoint:// source's host. Without it a sharepoint:// source is refused. */
  sharePointToken?: SharePointTokenFn;
  /** Test only: permit http:// and loopback/private hosts on any port. Never set from the config. */
  allowInsecureLocal?: boolean;
  /** Catalog pinned files only: a higher cap and time limit (the sha256 pin is then required), `.gz` and text files. Never set from the config. */
  pinnedFile?: { maxBytes: number; timeoutMs?: number };
  /** Where HF_TOKEN / HUGGING_FACE_HUB_TOKEN are read; process.env by default. */
  env?: Readonly<Record<string, string | undefined>>;
}
export interface RemoteDataset { text: string; ext: string; note: string }

const fail = (message: string): never => { throw new DatasetError(message); };
export const isRemoteDataset = (source: string): boolean => /^(?:https?|hf|sharepoint):\/\//i.test(source);

/** huggingface.co, hf.co and their subdomains: the only hosts that ever receive the Hugging Face token. */
export function isHuggingFaceHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === "huggingface.co" || h === "hf.co" || h.endsWith(".huggingface.co") || h.endsWith(".hf.co");
}
/** HF_TOKEN, else HUGGING_FACE_HUB_TOKEN; undefined when unset or not a plausible token (no spaces or control characters). */
export function huggingFaceToken(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const token = (env["HF_TOKEN"]?.trim() || env["HUGGING_FACE_HUB_TOKEN"]?.trim()) ?? "";
  return /^[\x21-\x7e]{8,512}$/.test(token) ? token : undefined;
}
/** The Authorization header for one request: only over https, only to a Hugging Face host, only with a token. */
export function huggingFaceAuth(url: URL, token: string | undefined): Record<string, string> {
  return token && url.protocol === "https:" && isHuggingFaceHost(url.hostname) ? { authorization: `Bearer ${token}` } : {};
}
/** Replaces every occurrence of the token (and anything shaped like an hf_ token) with a mask. */
export function maskHuggingFaceToken(text: string, token: string | undefined): string {
  const out = token ? text.split(token).join("hf_***") : text;
  return out.replace(/\bhf_[A-Za-z0-9]{8,}\b/g, "hf_***");
}
/** The refusal for a 401/403 from a Hugging Face host. */
export function huggingFaceDenied(name: string, status: number, token: string | undefined): string {
  return `${name} answered HTTP ${status}: the file is gated or private; accept the dataset terms on huggingface.co and set HF_TOKEN${token ? " (a token is set: check it has read access and the terms are accepted for this account)" : ""}`;
}

function privateV4(parts: number[]): boolean {
  const [a, b] = parts as [number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && parts[2] === 0) || (a === 198 && (b === 18 || b === 19));
}
/** True for an address that is loopback, private, link-local, unspecified, multicast or reserved. */
export function isPrivateAddress(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  // The shared network guard also knows the cloud metadata hosts and IPv4 tunnelled in IPv6 (compatible, NAT64, 6to4).
  if (isPrivateNetworkAddress(host)) return true;
  if (isIP(host) === 4) return privateV4(host.split(".").map(Number));
  if (isIP(host) === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) return privateV4(mapped[1]!.split(".").map(Number));
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (hex) { const hi = parseInt(hex[1]!, 16), lo = parseInt(hex[2]!, 16); return privateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]); }
    return host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith("ff") || host.startsWith("64:ff9b");
  }
  return false;
}
const privateName = (host: string): boolean => host === "localhost" || /\.(?:localhost|local|internal|lan|home|corp|intranet)$/.test(host) || !host.includes(".") ;

/** Checks one URL (the first one or a redirect target) against the rules. Returns the parsed URL. */
export async function validateRemoteUrl(raw: string, options: Pick<RemoteOptions, "allowInsecureLocal" | "resolveHost">): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { return fail("dataset: the URL is not valid"); }
  const local = options.allowInsecureLocal === true;
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return fail("dataset: remote datasets must use https://");
  if (url.username || url.password) return fail("dataset: a remote dataset URL must not contain credentials");
  if (!local && url.port && url.port !== "443") return fail("dataset: remote datasets must use the default https port");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!local) {
    if (isIP(host) ? isPrivateAddress(host) : privateName(host)) return fail("dataset: remote datasets must not point at this machine or a private network");
    if (!isIP(host)) {
      let addresses: string[];
      try { addresses = await (options.resolveHost ?? (async (name: string) => (await lookup(name, { all: true })).map(entry => entry.address)))(host); } catch { return fail("dataset: the host name could not be resolved"); }
      if (!addresses.length || addresses.some(isPrivateAddress)) return fail("dataset: the host resolves to this machine or a private network");
    }
  }
  return url;
}

/** Reads the body under `limit` bytes, handing each chunk to `sink` as it arrives (the streaming hash and cache file of a pinned file). */
async function readCapped(response: RemoteResponse, limit: number, sink?: (chunk: Buffer) => void): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(); const chunks: Buffer[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel().catch(() => undefined); return fail(`dataset: the remote file is larger than ${limit} bytes`); }
    const chunk = Buffer.from(value);
    sink?.(chunk); chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}


const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
/** Pinned catalog files: the formats above, Markdown or plain text (ext "txt"), each optionally gzipped. */
function pinnedExtOf(path: string): { ext: string; gzip: boolean } | undefined {
  const m = /\.(csv|tsv|jsonl|ndjson|json|ya?ml|md|mkd|txt)(\.gz)?$/i.exec(path);
  if (!m) return undefined;
  const ext = m[1]!.toLowerCase();
  return { ext: ext === "md" || ext === "mkd" ? "txt" : ext, gzip: Boolean(m[2]) };
}


interface CacheMeta { url: string; etag?: string; sha256: string; fetchedAt: string }
function readCache(dir: string, key: string, limit: number): { meta: CacheMeta; body: Buffer } | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(dir, `${key}.json`), "utf8")) as CacheMeta;
    const body = readFileSync(join(dir, `${key}.body`));
    if (body.length > limit || sha(body) !== meta.sha256) return undefined;
    return { meta, body };
  } catch { return undefined; }
}
function writeCache(dir: string, key: string, meta: CacheMeta, body?: Buffer): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, data] of [...(body ? [[`${key}.body`, body] as const] : []), [`${key}.json`, JSON.stringify(meta)] as const]) {
      const tmp = join(dir, `${name}.${process.pid}.tmp`);
      writeFileSync(tmp, data, { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, join(dir, name));
    }
  } catch { /* an unwritable cache only costs a refetch */ }
}

type Fetched = { notModified: true } | { notModified: false; body: Buffer; etag: string | undefined };
/** Per request: the byte cap, the time limit, whether a gzip body is accepted, and the bearer token for the source's own origin. */
interface FetchRules { cap: number; timeoutMs: number; gzip: boolean; token?: { origin: string; get: () => Promise<string> } }

/** One GET with every rule applied: each hop re-validated, at most 3 redirects, a text content type, the byte cap. No pin check here. */
async function fetchBody(first: string, source: string, options: RemoteOptions, etag: string | undefined, hint: string, rules: FetchRules): Promise<Fetched> {
  const doFetch: RemoteFetch = options.fetch ?? ((url, init) => fetch(url, init) as Promise<RemoteResponse>);
  const token = huggingFaceToken(options.env);
  let current = first;
  for (let hop = 0; hop <= REMOTE_LIMITS.redirects; hop++) {
    const url = await validateRemoteUrl(current, options);
    const headers: Record<string, string> = { accept: "text/csv, text/plain, application/json, application/yaml, */*;q=0.1", "user-agent": "0security-dataset-fetch", ...huggingFaceAuth(url, token) };
    if (hop === 0 && etag) headers["if-none-match"] = etag;
    // A token (SharePoint) goes only to the origin the source names, never to a redirect target elsewhere.
    if (rules.token && url.origin === rules.token.origin) headers.authorization = `Bearer ${await rules.token.get()}`;
    let response: RemoteResponse;
    try { response = await doFetch(url.toString(), { headers, redirect: "manual", signal: AbortSignal.timeout(rules.timeoutMs) }); }
    catch (error) { return fail(`dataset: could not fetch ${source.slice(0, 80)} (${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error"})`); }
    const drop = async (): Promise<void> => { await response.body?.cancel().catch(() => undefined); };
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      const location = response.headers.get("location");
      await drop();
      if (!location) return fail("dataset: a redirect had no Location header");
      if (hop === REMOTE_LIMITS.redirects) return fail(`dataset: more than ${REMOTE_LIMITS.redirects} redirects`);
      try { current = new URL(location, url).toString(); } catch { return fail("dataset: a redirect target is not a valid URL"); }
      continue;
    }
    if (response.status === 304 && etag) { await drop(); return { notModified: true }; }
    if ((response.status === 401 || response.status === 403) && isHuggingFaceHost(url.hostname)) { await drop(); return fail(maskHuggingFaceToken(`dataset: ${huggingFaceDenied(source.slice(0, 80), response.status, token)}`, token)); }
    if (response.status !== 200) { await drop(); return fail(`dataset: ${source.slice(0, 80)} answered HTTP ${response.status}${hint}`); }
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
    if (type && !TEXT_TYPES.test(type) && !(rules.gzip && GZIP_TYPES.test(type))) { await drop(); return fail(`dataset: unexpected content type ${type.slice(0, 40)}; expected CSV, TSV, JSON, JSONL or YAML text${hint}`); }
    const length = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > rules.cap) { await drop(); return fail(`dataset: the remote file is larger than ${rules.cap} bytes`); }
    const body = await readCapped(response, rules.cap);
    return { notModified: false, body, etag: response.headers.get("etag") ?? undefined };
  }
  return fail("dataset: too many redirects");
}

const HINTS: Record<RemoteSource["kind"], string> = {
  file: "",
  sheet: " (a Google Sheet must be shared as 'anyone with the link can view'; no Google sign-in is used)",
  "hf-rows": " (check the dataset name, split and config on its Hugging Face page)",
};

/** Reads the rows of one hf:// split page by page and returns them as JSONL text, within the row and byte caps. */
async function fetchHuggingFaceRows(source: string, rows: Extract<RemoteSource, { kind: "hf-rows" }>, options: RemoteOptions): Promise<Buffer> {
  const lines: string[] = []; let bytes = 0;
  const rules: FetchRules = { cap: REMOTE_LIMITS.bytes, timeoutMs: REMOTE_LIMITS.timeoutMs, gzip: false };
  while (lines.length < rows.limit) {
    const length = Math.min(HF_ROWS_PAGE, rows.limit - lines.length);
    const page = await fetchBody(huggingFaceRowsUrl(rows, lines.length, length), source, options, undefined, HINTS["hf-rows"], rules);
    if (page.notModified) return fail("dataset: the Hugging Face rows service answered 304 without a request for it");
    let json: unknown;
    try { json = JSON.parse(page.body.toString("utf8")); } catch { return fail("dataset: the Hugging Face rows service did not return JSON"); }
    const { lines: got, total } = huggingFaceRowsToJsonl(json);
    for (const line of got.slice(0, length)) {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > REMOTE_LIMITS.bytes) return fail(`dataset: the rows of ${source.slice(0, 80)} are larger than ${REMOTE_LIMITS.bytes} bytes; lower ?limit=`);
      lines.push(line);
    }
    if (got.length < length || (total !== undefined && lines.length >= total)) break;
  }
  if (!lines.length) return fail(`dataset: ${source.slice(0, 80)} has no rows`);
  return Buffer.from(`${lines.join("\n")}\n`);
}

/** Fetches (or reads from the cache) one remote dataset. Throws a DatasetError for every refusal; nothing is contacted when allowRemote is false. */
export async function fetchRemoteDataset(source: string, options: RemoteOptions): Promise<RemoteDataset> {
  if (!options.allowRemote) return fail(`dataset: ${source.slice(0, 80)} is a remote dataset; set evals.datasets.allowRemote: true to allow fetching it (third-party, untrusted input; pin it with evals.datasets.sha256)`);
  const pin = options.sha256?.toLowerCase();
  if (pin !== undefined && !/^[0-9a-f]{64}$/.test(pin)) return fail("dataset: the sha256 pin must be 64 hex characters");
  const pinned = options.pinnedFile;
  if (pinned && pin === undefined) return fail("dataset: a pinned catalog file needs its sha256");
  const cap = pinned ? Math.max(REMOTE_LIMITS.bytes, pinned.maxBytes) : REMOTE_LIMITS.bytes;
  const sharePoint = isSharePointDataset(source) ? sharePointFile(source) : undefined;
  if (sharePoint && !options.sharePointToken) return fail("dataset: sharepoint:// datasets are not available here");
  const resolved: RemoteSource = sharePoint ? { kind: "file", url: sharePoint.url, ext: remoteExt(sharePoint.path) } : resolveRemoteSource(source);
  let ext: string | undefined; let gzip = false;
  if (resolved.kind === "hf-rows") ext = "jsonl";
  else if (resolved.kind === "sheet") ext = "csv";
  else {
    try {
      const path = sharePoint ? sharePoint.path : new URL(resolved.url).pathname;
      // A pinned catalog file may also be Markdown or plain text (ext "txt"), optionally gzipped.
      const format = pinned ? pinnedExtOf(path) : undefined;
      gzip = format?.gzip ?? false;
      ext = pinned ? format?.ext : remoteExt(path);
    } catch { return fail("dataset: the URL is not valid"); }
  }
  if (!ext) return fail("dataset: the remote file must end in .csv, .tsv, .jsonl, .json or .yaml");
  const first = resolved.kind === "hf-rows" ? huggingFaceRowsUrl(resolved, 0, 1) : resolved.url;
  await validateRemoteUrl(first, options);
  const key = sha(resolved.url).slice(0, 32);
  const cached = readCache(options.cacheDir, key, cap);
  const verify = (body: Buffer): void => { if (pin !== undefined && sha(body) !== pin) fail(`dataset: sha256 mismatch for ${source.slice(0, 80)}: expected ${pin}, got ${sha(body)}; the file changed or the pin is wrong`); };
  // The pin covers the compressed bytes; inflating stops at the same cap, so a small archive cannot expand without bound.
  const inflate = (body: Buffer): Buffer => {
    if (!gzip) return body;
    try { return gunzipSync(body, { maxOutputLength: cap }); } catch (error) { return fail(error instanceof RangeError || (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|buffer|Cannot create a Buffer/i.test(String(error)) ? `dataset: the inflated file is larger than ${cap} bytes` : "dataset: the .gz file is not valid gzip"); }
  };
  const finish = (body: Buffer, note: string): RemoteDataset => { verify(body); return { text: inflate(body).toString("utf8"), ext, note: `${note}; third-party input, ${pin ? "sha256 verified" : `not pinned (set evals.datasets.sha256 to ${sha(body)})`}` }; };
  // A pinned file that is already cached and still matches the pin needs no network at all.
  if (cached && pin !== undefined && sha(cached.body) === pin) return finish(cached.body, `${source.slice(0, 80)}: cache hit, no request made`);

  if (resolved.kind === "hf-rows") {
    // The rows service has no etag for a whole split, so an unpinned split is read again each run. The pin covers the JSONL text built here.
    const body = await fetchHuggingFaceRows(source, resolved, options);
    verify(body);
    writeCache(options.cacheDir, key, { url: resolved.url, sha256: sha(body), fetchedAt: new Date().toISOString() }, body);
    return finish(body, `${source.slice(0, 80)}: fetched ${body.toString("utf8").split("\n").length - 1} rows of split ${resolved.split} (config ${resolved.config}) as JSONL`);
  }
  const tokenFn = options.sharePointToken;
  const rules: FetchRules = {
    cap, gzip, timeoutMs: pinned?.timeoutMs ?? REMOTE_LIMITS.timeoutMs,
    ...(sharePoint && tokenFn ? { token: { origin: new URL(first).origin, get: () => tokenFn(sharePoint.host) } } : {}),
  };
  const fetched = await fetchBody(first, source, options, cached?.meta.etag, HINTS[resolved.kind], rules);
  if (fetched.notModified) return cached ? finish(cached.body, `${source.slice(0, 80)}: cache hit (etag revalidated)`) : fail("dataset: the server answered 304 for a file that is not cached");
  const body = fetched.body;
  verify(body);
  const etag = fetched.etag;
  writeCache(options.cacheDir, key, { url: first, ...(etag ? { etag: etag.slice(0, 200) } : {}), sha256: sha(body), fetchedAt: new Date().toISOString() }, body);
  return finish(body, `${source.slice(0, 80)}: fetched ${body.length} bytes (cached by URL and etag)`);
}
