/**
 * Opt-in remote datasets: ONE explicit file from an https:// URL or an hf://datasets/<org>/<name>[@rev]/<path> name. Nothing here runs
 * unless the operator set `evals.datasets.allowRemote: true` and named the URL in a case themselves. The rules, in order:
 * https only; no credentials in the URL; port 443; the host is not an IP literal or name that points at this machine or a private
 * network (checked again on the addresses the name resolves to); at most 3 redirects, each one re-validated with the same rules; a
 * 1 MB cap and a 15 second limit; a text-like content type (HTML, images and binaries are refused); an optional pinned sha256 verified
 * before the bytes are used; a disk cache keyed by URL and etag so a pinned file is not fetched twice.
 * The body is third-party, untrusted input: its text goes into your prompts and your judge. Pin it, and prefer a commit-pinned hf:// rev.
 * Tests reach a local fake server through `allowInsecureLocal`, which is not reachable from the config file.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATASET_LIMITS, DatasetError } from "../history/dataset.js";

export const REMOTE_LIMITS = { redirects: 3, timeoutMs: 15_000, bytes: DATASET_LIMITS.bytes } as const;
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
  /** Test only: permit http:// and loopback/private hosts on any port. Never set from the config. */
  allowInsecureLocal?: boolean;
}
export interface RemoteDataset { text: string; ext: string; note: string }

const fail = (message: string): never => { throw new DatasetError(message); };
export const isRemoteDataset = (source: string): boolean => /^(?:https?|hf):\/\//i.test(source);

/** hf://datasets/org/name[@rev]/path -> the https URL of that one file. */
export function huggingFaceUrl(source: string): string {
  const m = /^hf:\/\/datasets\/([A-Za-z0-9][\w.-]*)\/([\w.-]+?)(?:@([\w.-]+))?\/([\w.\-/]+)$/.exec(source);
  if (!m || m[4]!.split("/").some(part => part === ".." || part === "." || part === "")) return fail("dataset: use hf://datasets/<org>/<name>[@rev]/<path/to/file>");
  return `https://huggingface.co/datasets/${m[1]}/${m[2]}/resolve/${m[3] ?? "main"}/${m[4]}`;
}

function privateV4(parts: number[]): boolean {
  const [a, b] = parts as [number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && parts[2] === 0) || (a === 198 && (b === 18 || b === 19));
}
/** True for an address that is loopback, private, link-local, unspecified, multicast or reserved. */
export function isPrivateAddress(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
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

async function readCapped(response: RemoteResponse): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(); const chunks: Buffer[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > REMOTE_LIMITS.bytes) { await reader.cancel().catch(() => undefined); return fail(`dataset: the remote file is larger than ${REMOTE_LIMITS.bytes} bytes`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const extOf = (path: string): string | undefined => /\.(csv|tsv|jsonl|ndjson|json|ya?ml)$/i.exec(path)?.[1]?.toLowerCase();

interface CacheMeta { url: string; etag?: string; sha256: string; fetchedAt: string }
function readCache(dir: string, key: string): { meta: CacheMeta; body: Buffer } | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(dir, `${key}.json`), "utf8")) as CacheMeta;
    const body = readFileSync(join(dir, `${key}.body`));
    if (body.length > REMOTE_LIMITS.bytes || sha(body) !== meta.sha256) return undefined;
    return { meta, body };
  } catch { return undefined; }
}
function writeCache(dir: string, key: string, meta: CacheMeta, body: Buffer): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, data] of [[`${key}.body`, body], [`${key}.json`, JSON.stringify(meta)]] as const) {
      const tmp = join(dir, `${name}.${process.pid}.tmp`);
      writeFileSync(tmp, data, { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, join(dir, name));
    }
  } catch { /* an unwritable cache only costs a refetch */ }
}

/** Fetches (or reads from the cache) one remote dataset. Throws a DatasetError for every refusal; nothing is contacted when allowRemote is false. */
export async function fetchRemoteDataset(source: string, options: RemoteOptions): Promise<RemoteDataset> {
  if (!options.allowRemote) return fail(`dataset: ${source.slice(0, 80)} is a remote dataset; set evals.datasets.allowRemote: true to allow fetching it (third-party, untrusted input; pin it with evals.datasets.sha256)`);
  const pin = options.sha256?.toLowerCase();
  if (pin !== undefined && !/^[0-9a-f]{64}$/.test(pin)) return fail("dataset: the sha256 pin must be 64 hex characters");
  const first = /^hf:\/\//i.test(source) ? huggingFaceUrl(source) : source;
  let ext: string | undefined;
  try { ext = extOf(new URL(first).pathname); } catch { return fail("dataset: the URL is not valid"); }
  if (!ext) return fail("dataset: the remote file must end in .csv, .tsv, .jsonl, .json or .yaml");
  await validateRemoteUrl(first, options);
  const key = sha(first).slice(0, 32);
  const cached = readCache(options.cacheDir, key);
  const verify = (body: Buffer): void => { if (pin !== undefined && sha(body) !== pin) fail(`dataset: sha256 mismatch for ${source.slice(0, 80)}: expected ${pin}, got ${sha(body)}; the file changed or the pin is wrong`); };
  const finish = (body: Buffer, note: string): RemoteDataset => { verify(body); return { text: body.toString("utf8"), ext, note: `${note}; third-party input, ${pin ? "sha256 verified" : "not pinned (set evals.datasets.sha256)"}` }; };
  // A pinned file that is already cached and still matches the pin needs no network at all.
  if (cached && pin !== undefined && sha(cached.body) === pin) return finish(cached.body, `${source.slice(0, 80)}: cache hit, no request made`);

  const doFetch: RemoteFetch = options.fetch ?? ((url, init) => fetch(url, init) as Promise<RemoteResponse>);
  let current = first;
  for (let hop = 0; hop <= REMOTE_LIMITS.redirects; hop++) {
    const url = await validateRemoteUrl(current, options);
    const headers: Record<string, string> = { accept: "text/csv, text/plain, application/json, application/yaml, */*;q=0.1", "user-agent": "0security-dataset-fetch" };
    if (hop === 0 && cached?.meta.etag) headers["if-none-match"] = cached.meta.etag;
    let response: RemoteResponse;
    try { response = await doFetch(url.toString(), { headers, redirect: "manual", signal: AbortSignal.timeout(REMOTE_LIMITS.timeoutMs) }); }
    catch (error) { return fail(`dataset: could not fetch ${source.slice(0, 80)} (${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error"})`); }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) return fail("dataset: a redirect had no Location header");
      if (hop === REMOTE_LIMITS.redirects) return fail(`dataset: more than ${REMOTE_LIMITS.redirects} redirects`);
      try { current = new URL(location, url).toString(); } catch { return fail("dataset: a redirect target is not a valid URL"); }
      continue;
    }
    if (response.status === 304 && cached) { await response.body?.cancel().catch(() => undefined); return finish(cached.body, `${source.slice(0, 80)}: cache hit (etag revalidated)`); }
    if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return fail(`dataset: ${source.slice(0, 80)} answered HTTP ${response.status}`); }
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
    if (type && !TEXT_TYPES.test(type)) { await response.body?.cancel().catch(() => undefined); return fail(`dataset: unexpected content type ${type.slice(0, 40)}; expected CSV, TSV, JSON, JSONL or YAML text`); }
    const length = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > REMOTE_LIMITS.bytes) { await response.body?.cancel().catch(() => undefined); return fail(`dataset: the remote file is larger than ${REMOTE_LIMITS.bytes} bytes`); }
    const body = await readCapped(response);
    verify(body);
    const etag = response.headers.get("etag") ?? undefined;
    writeCache(options.cacheDir, key, { url: first, ...(etag ? { etag: etag.slice(0, 200) } : {}), sha256: sha(body), fetchedAt: new Date().toISOString() }, body);
    return finish(body, `${source.slice(0, 80)}: fetched ${body.length} bytes (cached by URL and etag)`);
  }
  return fail("dataset: too many redirects");
}
