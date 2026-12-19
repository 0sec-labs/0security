/**
 * Remote model sources for `scan-models`: Hugging Face (hf://), S3 (s3://), Google Cloud Storage (gs://) and OCI
 * registries (oci://). Nothing here runs unless the operator names a remote source and opts in with --remote.
 *
 * Every download goes into a fresh temporary folder under a total byte cap and a file cap, both checked before a
 * download starts (from the listed sizes) and again while the bytes stream in. Only the files a folder scan would read
 * are fetched. Remote names are untrusted: each is checked for traversal before it becomes a path. The caller scans the
 * folder with scanModelPath and then calls cleanup(), which removes everything.
 *
 * Every hop (the first request, each redirect, a registry token realm) resolves its host once, checks every address and
 * connects to a checked address (fetchScoped in ../http.ts), so a DNS answer cannot change between the check and the
 * connection. Metadata and link-local addresses are always refused. Internal addresses (isPrivateAddress) are reached only
 * when the user named an internal host: the source itself, or a redirect or realm reached from one.
 *
 * When HTTPS_PROXY or HTTP_PROXY applies to a hop (NO_PROXY is honoured, as fetch reads it), the hop goes through that proxy
 * instead. The proxy resolves the name, so the address cannot be pinned; the same rules are applied to what the URL itself
 * says: metadata names and metadata or link-local literals (in any spelling the URL parser accepts) are always refused, and
 * an internal name or literal is reached only from a host the user named that is internal. A note says so once per run.
 */
import { createHash, type Hash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fetchScoped, isPrivateAddress } from "../http.js";
import { proxyForUrl, proxySettingsFromEnv, redactProxyUrl, type EnvProxySettings } from "../proxy-env.js";
import { classifyAddress } from "../policy/scoped-target.js";
import { modelScanRole } from "./scan.js";
import { signV4, uriEncode } from "./sigv4.js";

export type RemoteSource =
  | { kind: "hf"; repoType: "model" | "dataset"; repo: string; revision: string }
  | { kind: "s3"; bucket: string; key: string }
  | { kind: "gs"; bucket: string; key: string }
  | { kind: "oci"; registry: string; repository: string; reference: string };

export class RemoteSourceError extends Error {}
/** The download would pass the byte or file cap. Nothing is kept. */
export class RemoteSizeLimitError extends RemoteSourceError {}

export interface RemoteOptions {
  /** Replaces the pinned transport (tests). The caller then owns DNS and the address checks. */
  fetch?: typeof fetch;
  /** Replaces DNS for the pinned transport (tests). */
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  /** Where credentials and endpoint overrides are read from. Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** Most bytes downloaded in total. Default 2 GiB. */
  maxBytes?: number;
  /** Most files downloaded. Default 500. */
  maxFiles?: number;
  /** Also fetch configs, model cards and YAML next to the weights (default true). */
  metadata?: boolean;
  /** Parent of the temporary folder. Default: the OS temp folder. */
  tempRoot?: string;
  /** Aborts every request; the temporary folder is removed. */
  signal?: AbortSignal;
  /** Where the one-time proxy note goes. Default: stderr. */
  onNote?: (text: string) => void;
}
export interface RemoteFile { path: string; size: number }
export interface RemoteDownload {
  /** Temporary folder holding the downloaded files, laid out as in the source. */
  dir: string;
  /** How the source is shown in output, for example hf://org/model@main. */
  label: string;
  files: RemoteFile[];
  /** Files the source lists that a scan would not read, so they were not downloaded. */
  skipped: number;
  bytes: number;
  /** Removes the temporary folder. Safe to call twice. */
  cleanup(): void;
}

export const DEFAULT_REMOTE_LIMITS = { maxBytes: 2 * 1024 ** 3, maxFiles: 500 } as const;
const METADATA_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60_000;
const MAX_LISTING_BYTES = 16 * 1024 * 1024;
const MAX_LIST_PAGES = 200;
const MAX_PATH_DEPTH = 32;

const megabytes = (bytes: number): string => (bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0);
const LOCAL_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?$/i;
const MAX_REDIRECTS = 5;
const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata", "instance-data", "instance-data.ec2.internal", "metadata.azure.internal", "metadata.tencentyun.com"]);

const bareHost = (url: URL): string => url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");

/** A host that only exists inside the operator's own network: a non-public address, localhost, .internal, .local or a single label. */
function isInternalHost(url: URL): boolean {
  const host = bareHost(url);
  if (isIP(host)) return classifyAddress(host) !== "public";
  return host === "localhost" || /\.(?:localhost|internal|local)$/.test(host) || !host.includes(".");
}

/**
 * May a redirect or a token realm send us to target, when the user asked for from?
 * Never to a metadata or link-local address, https only (http stays on localhost), and an internal host only when the user already pointed at one.
 */
function isSafeHop(target: URL, from: URL, fromInternal = isInternalHost(from)): boolean {
  if (target.protocol === "http:") { if (!LOCAL_HOST.test(target.host) || !LOCAL_HOST.test(from.host)) return false; }
  else if (target.protocol !== "https:") return false;
  const host = bareHost(target);
  if (METADATA_HOSTS.has(host) || (isIP(host) && classifyAddress(host) === "blocked")) return false;
  return !isInternalHost(target) || fromInternal;
}

/**
 * Check an http(s) remote named by a scanned project (a DVC remote url) before the first request. Metadata and link-local
 * targets are always refused, as for redirects. Internal hosts and plain http stay allowed: DVC remotes on a company
 * server (http://dvc.corp:8080, an address on the private network) are the normal setup.
 */
export function assertSafeHttpRemoteUrl(rawUrl: string): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch (error) { throw new RemoteSourceError(`Invalid remote URL '${rawUrl}': ${(error as Error).message}`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new RemoteSourceError(`Refused unsupported remote protocol ${parsed.protocol}`);
  const host = bareHost(parsed);
  if (METADATA_HOSTS.has(host) || (isIP(host) && classifyAddress(host) === "blocked")) throw new RemoteSourceError(`Refused unsafe remote destination ${parsed.origin}: metadata and link-local addresses are never fetched.`);
  return parsed;
}

/** Registries whose token service lives on another domain. */
const REGISTRY_REALMS: Record<string, string> = { "nvcr.io": "authn.nvidia.com", "registry.redhat.io": "sso.redhat.com" };

/** Does the token realm belong to the registry? The same host, a known pair, or a host under the registry's parent domain (registry-1.docker.io and auth.docker.io, registry.gitlab.example.com and gitlab.example.com). */
function isRegistryRealm(registry: URL, realm: URL): boolean {
  const reg = bareHost(registry);
  const host = bareHost(realm);
  if (host === reg || REGISTRY_REALMS[reg] === host) return true;
  if (isIP(reg) || isIP(host)) return false;
  const parent = reg.split(".").slice(1);
  if (parent.length < 2) return false;
  const domain = parent.join(".");
  return host === domain || host.endsWith(`.${domain}`);
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower !== "authorization" && lower !== "proxy-authorization" && lower !== "cookie") filtered[key] = value;
  }
  return filtered;
}

/** Parse hf://, s3://, gs:// and oci:// specs. Undefined for anything else (a local path). Throws on a malformed remote spec. */
export function parseRemoteSource(spec: string): RemoteSource | undefined {
  const match = /^(hf|s3|gs|oci):\/\/(.*)$/i.exec(spec.trim());
  if (!match) return undefined;
  const scheme = match[1]!.toLowerCase();
  const rest = match[2]!;
  if (scheme === "hf") {
    const parsed = /^(?:(datasets|models)\/)?([\w.-]+\/[\w.-]+)(?:@([\w./-]+))?\/?$/.exec(rest);
    if (!parsed || parsed[3]?.split("/").some(part => part === ".." || part === "")) throw new RemoteSourceError(`'${spec}' is not a Hugging Face reference. Use hf://owner/name or hf://owner/name@revision (hf://datasets/owner/name for a dataset).`);
    return { kind: "hf", repoType: parsed[1] === "datasets" ? "dataset" : "model", repo: parsed[2]!, revision: parsed[3] ?? "main" };
  }
  if (scheme === "s3" || scheme === "gs") {
    const slash = rest.indexOf("/");
    const bucket = slash < 0 ? rest : rest.slice(0, slash);
    const key = slash < 0 ? "" : rest.slice(slash + 1);
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)) throw new RemoteSourceError(`'${spec}' does not name a valid bucket. Use ${scheme}://bucket/path.`);
    return { kind: scheme, bucket, key };
  }
  const parsed = /^([^/]+)\/([a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*)(?::([\w][\w.-]{0,127})|@(sha256:[a-f0-9]{64}))?$/.exec(rest);
  if (!parsed || !(/[.:]/.test(parsed[1]!) || parsed[1] === "localhost")) throw new RemoteSourceError(`'${spec}' is not an OCI reference. Use oci://registry/repository:tag or oci://registry/repository@sha256:..., for example oci://ghcr.io/org/model:v1.`);
  let registry = parsed[1]!.toLowerCase();
  let repository = parsed[2]!;
  if (registry === "docker.io" || registry === "index.docker.io") { registry = "registry-1.docker.io"; if (!repository.includes("/")) repository = `library/${repository}`; }
  return { kind: "oci", registry, repository, reference: parsed[4] ?? parsed[3] ?? "latest" };
}

export function remoteLabel(source: RemoteSource): string {
  switch (source.kind) {
    case "hf": return `hf://${source.repoType === "dataset" ? "datasets/" : ""}${source.repo}@${source.revision}`;
    case "s3": case "gs": return `${source.kind}://${source.bucket}/${source.key}`;
    case "oci": return `oci://${source.registry}/${source.repository}${source.reference.startsWith("sha256:") ? "@" : ":"}${source.reference}`;
  }
}

/** A remote name as a relative path inside the download folder, or undefined when it could escape or is not a plain name. */
export function safeRelativePath(name: string): string | undefined {
  if (!name || name.length > 1024 || name.includes("\\") || name.includes("\0") || name.startsWith("/") || /^[a-z]:/i.test(name)) return undefined;
  const parts = name.split("/").filter(part => part !== "");
  if (!parts.length || parts.length > MAX_PATH_DEPTH || parts.some(part => part === "." || part === ".." || part.length > 255)) return undefined;
  return parts.join("/");
}

/** Shared by every source: the temporary folder, the caps and the streaming writer. */
export class DownloadSession {
  readonly dir: string;
  readonly files: RemoteFile[] = [];
  bytes = 0;
  skipped = 0;
  readonly fetch?: typeof fetch;
  readonly lookup?: RemoteOptions["lookup"];
  readonly env: NodeJS.ProcessEnv;
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly metadata: boolean;
  readonly signal?: AbortSignal;
  readonly #proxy: EnvProxySettings | undefined;
  readonly #onNote: (text: string) => void;
  #proxyNoted = false;
  #removed = false;
  /** Origins the user named whose host is internal by its DNS answer. */
  readonly #internalOrigins = new Set<string>();

  constructor(options: RemoteOptions) {
    if (options.fetch) this.fetch = options.fetch;
    if (options.lookup) this.lookup = options.lookup;
    this.env = options.env ?? process.env;
    this.maxBytes = options.maxBytes ?? DEFAULT_REMOTE_LIMITS.maxBytes;
    this.maxFiles = options.maxFiles ?? DEFAULT_REMOTE_LIMITS.maxFiles;
    this.metadata = options.metadata !== false;
    if (options.signal) this.signal = options.signal;
    this.#proxy = proxySettingsFromEnv(this.env);
    this.#onNote = options.onNote ?? (text => { process.stderr.write(`${text}\n`); });
    this.dir = mkdtempSync(join(options.tempRoot ?? tmpdir(), "0-modelscan-"));
  }

  cleanup(): void {
    if (this.#removed) return;
    this.#removed = true;
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** Whether a scan would read this file. Counts the ones it would not. */
  wants(name: string): boolean {
    const role = modelScanRole(name.split("/").pop() ?? name);
    const wanted = role === "model" || (role === "metadata" && this.metadata);
    if (!wanted) this.skipped++;
    return wanted;
  }

  /** Fail before any byte moves when the listed sizes already pass a cap. */
  plan(files: Array<{ size?: number }>): void {
    if (files.length > this.maxFiles) throw new RemoteSizeLimitError(`The source has ${files.length} files to scan, more than the limit of ${this.maxFiles}. Point at a smaller folder.`);
    let listed = 0;
    for (const file of files) {
      if (file.size === undefined) continue;
      if (!Number.isSafeInteger(file.size) || file.size < 0) throw new RemoteSourceError(`The source declares an invalid file size (${String(file.size)}).`);
      listed += file.size;
    }
    if (this.bytes + listed > this.maxBytes) throw new RemoteSizeLimitError(`The files to scan add up to ${megabytes(listed)} MB, more than the download limit of ${megabytes(this.maxBytes)} MB. Raise --max-download or point at fewer files.`);
  }

  signalFor(timeoutMs: number): AbortSignal {
    return this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  }

  /**
   * Refuse a DNS answer: metadata and link-local always; an internal address unless the user named this host (`from` is
   * undefined) or reached it from a host they named that is internal.
   */
  #checkAddress(url: URL, address: string, from: URL | undefined): void {
    if (classifyAddress(address) === "blocked") throw new RemoteSourceError(`Refused ${url.host}: it resolves to ${address}, a metadata or link-local address, which is never fetched.`);
    if (!isPrivateAddress(address)) return;
    if (!from) { this.#internalOrigins.add(url.origin); return; }
    if (this.isInternalSource(from)) return;
    throw new RemoteSourceError(`Refused ${url.host}: it resolves to the internal address ${address}, and ${from.host}, which sent us there, is not an internal host you named.`);
  }

  /** Did the user name an internal host here: by its name, or by the DNS answer of a request already made to it? */
  isInternalSource(url: URL): boolean {
    return isInternalHost(url) || this.#internalOrigins.has(url.origin);
  }

  /**
   * The checks for a hop that goes through the operator's proxy, which resolves the name itself: a metadata name is refused,
   * and an internal name only when the user named this host or reached it from an internal host they named. A literal
   * address gets the full address check in fetchScoped (authorizeAddress).
   */
  #checkProxiedHost(url: URL, from: URL | undefined): void {
    const host = bareHost(url);
    if (METADATA_HOSTS.has(host)) throw new RemoteSourceError(`Refused ${url.host}: it is a metadata host, which is never fetched.`);
    if (isIP(host) || !from || !isInternalHost(url) || this.isInternalSource(from)) return;
    throw new RemoteSourceError(`Refused ${url.host}: it is an internal host, and ${from.host}, which sent us there, is not an internal host you named.`);
  }

  /** One hop. The default transport resolves once, checks every answer and connects to a checked address, or goes through the operator's proxy. */
  #send(url: URL, headers: Record<string, string>, download: boolean, from: URL | undefined): Promise<Response> {
    const timeoutMs = download ? DOWNLOAD_TIMEOUT_MS : METADATA_TIMEOUT_MS;
    const init: RequestInit = { headers, redirect: "manual", signal: this.signalFor(timeoutMs) };
    if (this.fetch) return this.fetch(url.href, init);
    const proxy = proxyForUrl(url, this.#proxy);
    if (proxy) {
      this.#checkProxiedHost(url, from);
      if (!this.#proxyNoted) {
        this.#proxyNoted = true;
        this.#onNote(`Model downloads go through the proxy ${redactProxyUrl(proxy)}. The proxy resolves host names, so the address a name resolves to is not checked or pinned; metadata and link-local addresses written in a URL are still refused.`);
      }
    }
    return fetchScoped(url.href, init, {
      baseUrl: url.href, allowPublicNetwork: true, maxRedirects: 0, timeoutMs, maxResponseBytes: Number.MAX_SAFE_INTEGER,
      authorizeAddress: (target, address) => this.#checkAddress(target, address, from),
      ...(proxy ? { proxy } : this.lookup ? { lookup: this.lookup } : {}),
    });
  }

  /** GET with manual redirects. `from` is the host the user named when this URL came from a server (a token realm). */
  async request(url: string, headers: Record<string, string> = {}, download = false, from?: URL): Promise<Response> {
    let initialUrl: URL;
    try { initialUrl = new URL(url); } catch (error) { throw new RemoteSourceError(`Invalid URL '${url}': ${(error as Error).message}`); }
    const named = from ?? initialUrl;
    let currentUrl = initialUrl;
    let currentHeaders = { ...headers };
    for (let redirects = 0; ; redirects++) {
      let response: Response;
      try {
        response = await this.#send(currentUrl, currentHeaders, download, redirects === 0 && !from ? undefined : named);
      } catch (error) {
        if (this.signal?.aborted) throw new RemoteSourceError("The download was cancelled.");
        if (error instanceof RemoteSourceError) throw error;
        throw new RemoteSourceError(`Could not reach ${currentUrl.host}: ${(error as Error).message}`);
      }
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      await response.body?.cancel().catch(() => undefined);
      if (redirects >= MAX_REDIRECTS) throw new RemoteSourceError(`Too many redirects from ${initialUrl.host}.`);
      let nextUrl: URL;
      try { nextUrl = new URL(location, currentUrl); } catch { throw new RemoteSourceError(`The server redirected to an invalid URL.`); }
      if (!isSafeHop(nextUrl, named, this.isInternalSource(named))) throw new RemoteSourceError(`Refused redirect to unsafe target ${nextUrl.origin}.`);
      if (nextUrl.origin !== currentUrl.origin) currentHeaders = stripSensitiveHeaders(currentHeaders);
      currentUrl = nextUrl;
    }
  }

  /** Read a small response (a listing or manifest) as text, bounded. */
  async text(response: Response, max = MAX_LISTING_BYTES): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of streamOf(response)) {
      total += chunk.length;
      if (total > max) throw new RemoteSourceError(`A listing from the source is larger than ${megabytes(max)} MB.`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /** Stream a response into the folder under a safe relative name, enforcing the caps; optionally check a digest. */
  async save(name: string, response: Response, verify?: { algorithm: "sha256" | "md5"; hex: string }): Promise<RemoteFile> {
    const rel = safeRelativePath(name);
    if (!rel) throw new RemoteSourceError(`The source names a file '${name.slice(0, 200)}' that is not a safe relative path; nothing was written.`);
    if (this.files.length >= this.maxFiles) throw new RemoteSizeLimitError(`The download passed the limit of ${this.maxFiles} files.`);
    const target = resolve(this.dir, ...rel.split("/"));
    if (!target.startsWith(this.dir + sep)) throw new RemoteSourceError(`'${rel}' resolves outside the download folder.`);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 0 && this.bytes + declared > this.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteSizeLimitError(`${rel} is ${megabytes(declared)} MB, which passes the download limit of ${megabytes(this.maxBytes)} MB. Raise --max-download.`);
    }
    const hash: Hash | undefined = verify ? createHash(verify.algorithm) : undefined;
    let size = 0;
    let fd: number | undefined;
    try {
      mkdirSync(dirname(target), { recursive: true });
      fd = openSync(target, "wx", 0o600);
      for await (const chunk of streamOf(response)) {
        size += chunk.length;
        this.bytes += chunk.length;
        if (this.bytes > this.maxBytes) throw new RemoteSizeLimitError(`The download passed the limit of ${megabytes(this.maxBytes)} MB while reading ${rel}; it was stopped. Raise --max-download.`);
        hash?.update(chunk);
        writeSync(fd, chunk);
      }
    } catch (error) {
      if (error instanceof RemoteSourceError) throw error;
      if (this.signal?.aborted) throw new RemoteSourceError("The download was cancelled.");
      throw new RemoteSourceError(`Reading ${rel} failed: ${(error as Error).message}`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (hash && verify && hash.digest("hex") !== verify.hex.toLowerCase()) throw new RemoteSourceError(`${rel} does not match its ${verify.algorithm} digest; the source changed or was tampered with.`);
    const file = { path: rel, size };
    this.files.push(file);
    return file;
  }

  result(label: string): RemoteDownload {
    return { dir: this.dir, label, files: this.files, skipped: this.skipped, bytes: this.bytes, cleanup: () => this.cleanup() };
  }
}

/** Iterate a response body as Buffers, cancelling the stream when the consumer stops early. */
async function* streamOf(response: Response): AsyncGenerator<Buffer> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let done = false;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) { done = true; return; }
      yield Buffer.from(next.value);
    }
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
  }
}

const failed = (what: string, response: Response): RemoteSourceError =>
  new RemoteSourceError(`${what} failed: ${response.status}${response.status === 401 || response.status === 403 ? " (not allowed; check the credentials in the environment)" : response.status === 404 ? " (not found)" : ""}.`);

// ---------------------------------------------------------------- Hugging Face

async function downloadHf(source: Extract<RemoteSource, { kind: "hf" }>, session: DownloadSession): Promise<void> {
  const endpoint = (session.env.HF_ENDPOINT || "https://huggingface.co").replace(/\/+$/, "");
  const token = session.env.HF_TOKEN || session.env.HUGGING_FACE_HUB_TOKEN;
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const plural = source.repoType === "dataset" ? "datasets" : "models";
  const revision = encodeURIComponent(source.revision);
  const entries: Array<{ path: string; size: number }> = [];
  let url: string | undefined = `${endpoint}/api/${plural}/${source.repo}/tree/${revision}?recursive=true`;
  for (let page = 0; url && page < MAX_LIST_PAGES; page++) {
    const response = await session.request(url, headers);
    if (!response.ok) throw failed(`Listing ${source.repo} at ${source.revision}`, response);
    let items: unknown;
    try { items = JSON.parse(await session.text(response)); } catch (error) { if (error instanceof RemoteSourceError) throw error; throw new RemoteSourceError("The Hugging Face listing is not JSON."); }
    for (const item of Array.isArray(items) ? items : []) {
      const entry = item as { type?: unknown; path?: unknown; size?: unknown; lfs?: { size?: unknown } };
      if (entry.type !== "file" || typeof entry.path !== "string") continue;
      const size = typeof entry.lfs?.size === "number" ? entry.lfs.size : typeof entry.size === "number" ? entry.size : 0;
      entries.push({ path: entry.path, size });
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
    // Follow pagination only on the same host as the endpoint.
    url = next && new URL(next, endpoint).origin === new URL(endpoint).origin ? new URL(next, endpoint).href : undefined;
  }
  const wanted = entries.filter(entry => session.wants(entry.path));
  session.plan(wanted);
  const prefix = source.repoType === "dataset" ? "datasets/" : "";
  for (const entry of wanted) {
    const rel = safeRelativePath(entry.path);
    if (!rel) throw new RemoteSourceError(`The repository lists a file '${entry.path.slice(0, 200)}' that is not a safe relative path.`);
    const response = await session.request(`${endpoint}/${prefix}${source.repo}/resolve/${revision}/${rel.split("/").map(encodeURIComponent).join("/")}`, headers, true);
    if (!response.ok) throw failed(`Downloading ${rel}`, response);
    await session.save(rel, response);
  }
}

// ---------------------------------------------------------------- S3 and GCS (XML object listing)

/** A bucket on S3, an S3-compatible store or GCS: builds object URLs and signs requests. */
export interface BucketStore {
  objectUrl(key: string): string;
  listUrl(prefix: string, token?: string): string;
  headers(url: string): Record<string, string>;
  /** S3 tells a client in the wrong region where the bucket is; returns true when the store switched and the request should be retried. */
  retry?(response: Response): boolean;
}

export function s3Store(bucket: string, env: NodeJS.ProcessEnv): BucketStore {
  const custom = (env.AWS_ENDPOINT_URL_S3 || env.AWS_ENDPOINT_URL || "").replace(/\/+$/, "");
  let region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1";
  const base = (): string => custom ? `${custom}/${bucket}` : bucket.includes(".") ? `https://s3.${region}.amazonaws.com/${bucket}` : `https://${bucket}.s3.${region}.amazonaws.com`;
  const credentials = env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
    ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) } : undefined;
  return {
    objectUrl: key => `${base()}/${key.split("/").map(uriEncode).join("/")}`,
    listUrl: (prefix, token) => `${base()}/?list-type=2&prefix=${uriEncode(prefix)}${token ? `&continuation-token=${uriEncode(token)}` : ""}`,
    headers: url => {
      if (!credentials) return {};
      const { host: _host, ...signed } = signV4({ method: "GET", url: new URL(url), headers: { "x-amz-content-sha256": "UNSIGNED-PAYLOAD" }, region, service: "s3", payloadHash: "UNSIGNED-PAYLOAD" }, credentials);
      return signed;
    },
    retry: response => {
      const actual = response.headers.get("x-amz-bucket-region");
      if (custom || response.ok || !actual || actual === region || !/^[a-z0-9-]{1,32}$/.test(actual)) return false;
      region = actual;
      return true;
    },
  };
}

export function gcsStore(bucket: string, env: NodeJS.ProcessEnv): BucketStore {
  const emulator = env.STORAGE_EMULATOR_HOST?.replace(/\/+$/, "");
  const endpoint = emulator ? (/^https?:\/\//.test(emulator) ? emulator : `http://${emulator}`) : "https://storage.googleapis.com";
  const token = env.GOOGLE_OAUTH_ACCESS_TOKEN || env.CLOUDSDK_AUTH_ACCESS_TOKEN;
  return {
    objectUrl: key => `${endpoint}/${bucket}/${key.split("/").map(uriEncode).join("/")}`,
    listUrl: (prefix, next) => `${endpoint}/${bucket}?list-type=2&prefix=${uriEncode(prefix)}${next ? `&continuation-token=${uriEncode(next)}` : ""}`,
    headers: (): Record<string, string> => token ? { authorization: `Bearer ${token}` } : {},
  };
}

const xmlText = (value: string): string => value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (_, dec: string | undefined, hex: string | undefined, name: string | undefined) =>
  dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" } as Record<string, string>)[name!.toLowerCase()]!);

/** Parse a ListObjectsV2 (S3) or XML API (GCS) listing page. */
export function parseBucketListing(xml: string): { objects: Array<{ key: string; size: number }>; next?: string } {
  const objects: Array<{ key: string; size: number }> = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([\s\S]*?)<\/Key>/.exec(match[1]!)?.[1];
    if (key === undefined) continue;
    objects.push({ key: xmlText(key), size: Number(/<Size>(\d+)<\/Size>/.exec(match[1]!)?.[1] ?? 0) });
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
  return { objects, ...(truncated && next ? { next: xmlText(next) } : {}) };
}

async function bucketGet(store: BucketStore, session: DownloadSession, url: () => string, download = false): Promise<Response> {
  let response = await session.request(url(), store.headers(url()), download);
  if (!response.ok && store.retry?.(response)) { await response.body?.cancel().catch(() => undefined); response = await session.request(url(), store.headers(url()), download); }
  return response;
}

async function listBucket(store: BucketStore, session: DownloadSession, prefix: string, what: string): Promise<Array<{ key: string; size: number }>> {
  const objects: Array<{ key: string; size: number }> = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const current = token;
    const response = await bucketGet(store, session, () => store.listUrl(prefix, current));
    if (!response.ok) throw failed(`Listing ${what}`, response);
    const parsed = parseBucketListing(await session.text(response));
    objects.push(...parsed.objects);
    if (objects.length > 100_000) throw new RemoteSizeLimitError(`${what} lists more than 100000 objects. Point at a smaller folder.`);
    token = parsed.next;
    if (!token) break;
  }
  return objects;
}

/** Download one object, or every object under a folder, from a bucket store. */
export async function downloadFromBucket(store: BucketStore, session: DownloadSession, key: string, label: string): Promise<void> {
  let folder = key === "" || key.endsWith("/") ? key : undefined;
  let objects: Array<{ key: string; size: number }> = [];
  if (folder === undefined) {
    const listed = await listBucket(store, session, key, label);
    const exact = listed.find(object => object.key === key);
    if (exact) objects = [exact];
    else folder = `${key}/`;
  }
  if (folder !== undefined) objects = (await listBucket(store, session, folder, label)).filter(object => !object.key.endsWith("/"));
  if (!objects.length) throw new RemoteSourceError(`Nothing found at ${label}.`);
  const named = objects.map(object => ({ ...object, name: folder !== undefined ? object.key.slice(folder.length) : object.key.split("/").pop()! }));
  const wanted = named.filter(object => session.wants(object.name));
  session.plan(wanted);
  for (const object of wanted) {
    const response = await bucketGet(store, session, () => store.objectUrl(object.key), true);
    if (!response.ok) throw failed(`Downloading ${object.key}`, response);
    await session.save(object.name, response);
  }
}

// ---------------------------------------------------------------- OCI registries

const MANIFEST_TYPES = [
  "application/vnd.oci.image.manifest.v1+json", "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json", "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");
const TITLE = "org.opencontainers.image.title";

interface OciDescriptor { mediaType?: string; digest?: string; size?: number; annotations?: Record<string, string>; platform?: { os?: string; architecture?: string } }

/** Name for a layer: its title annotation (ORAS artifacts), else the digest with an extension the scan understands. */
export function ociLayerName(layer: OciDescriptor): string | undefined {
  const type = (layer.mediaType ?? "").toLowerCase();
  const gzip = /tar\+gzip|tar\.gzip|\.tar\.gz$|gzip$/.test(type) && !type.includes("zstd");
  const tar = gzip || /tar$/.test(type);
  const title = layer.annotations?.[TITLE];
  if (title && safeRelativePath(title)) {
    const lower = title.toLowerCase();
    if (tar && !/\.(?:tar|tgz|tar\.gz)$/.test(lower) && (layer.annotations?.["io.deis.oras.content.unpack"] === "true" || !modelScanRole(title))) return `${title}${gzip ? ".tar.gz" : ".tar"}`;
    return title;
  }
  if (type.includes("zstd")) return undefined;
  const short = (layer.digest ?? "").replace(/^sha256:/, "").slice(0, 16);
  return `layers/${short}${gzip ? ".tar.gz" : tar ? ".tar" : ".bin"}`;
}

/** Parse a WWW-Authenticate Bearer challenge. */
export function parseBearerChallenge(header: string): { realm: string; service?: string; scope?: string } | undefined {
  if (!/^\s*bearer\s/i.test(header)) return undefined;
  const params: Record<string, string> = {};
  for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) params[match[1]!.toLowerCase()] = match[2]!;
  return params.realm ? { realm: params.realm, ...(params.service ? { service: params.service } : {}), ...(params.scope ? { scope: params.scope } : {}) } : undefined;
}

async function downloadOci(source: Extract<RemoteSource, { kind: "oci" }>, session: DownloadSession): Promise<void> {
  const scheme = LOCAL_HOST.test(source.registry) ? "http" : "https";
  const base = `${scheme}://${source.registry}/v2/${source.repository}`;
  const user = session.env.OCI_USERNAME;
  const password = session.env.OCI_PASSWORD;
  const basic = user && password ? `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` : undefined;
  let auth: string | undefined = session.env.OCI_TOKEN ? `Bearer ${session.env.OCI_TOKEN}` : undefined;

  const get = async (url: string, accept?: string, download = false): Promise<Response> => {
    const headers = (): Record<string, string> => ({ ...(accept ? { accept } : {}), ...(auth ? { authorization: auth } : {}) });
    let response = await session.request(url, headers(), download);
    if (response.status !== 401) return response;
    const challenge = response.headers.get("www-authenticate") ?? "";
    await response.body?.cancel().catch(() => undefined);
    const bearer = parseBearerChallenge(challenge);
    if (bearer) {
      let realm: URL;
      try { realm = new URL(bearer.realm); } catch { throw new RemoteSourceError("The registry returned an invalid Bearer realm URL."); }
      const registryUrl = new URL(base);
      if (!isSafeHop(realm, registryUrl, session.isInternalSource(registryUrl))) throw new RemoteSourceError(`The registry asked for a token from ${realm.origin}, which is not https or is an unsafe destination; refused.`);
      if (bearer.service) realm.searchParams.set("service", bearer.service);
      realm.searchParams.set("scope", bearer.scope ?? `repository:${source.repository}:pull`);
      // OCI_USERNAME and OCI_PASSWORD go only to the registry's own token service; any other realm gets an anonymous token request.
      const withheld = Boolean(basic) && !isRegistryRealm(registryUrl, realm);
      const tokenResponse = await session.request(realm.href, basic && !withheld ? { authorization: basic } : {}, false, registryUrl);
      if (!tokenResponse.ok && withheld) throw new RemoteSourceError(`${source.registry} asked for a token from ${realm.host}, which is not part of the registry, so OCI_USERNAME and OCI_PASSWORD were not sent and the anonymous request failed (${tokenResponse.status}). Set OCI_TOKEN to pull from this registry.`);
      if (!tokenResponse.ok) throw failed("Getting a registry token", tokenResponse);
      let body: { token?: unknown; access_token?: unknown };
      try { body = JSON.parse(await session.text(tokenResponse, 1024 * 1024)) as typeof body; } catch { throw new RemoteSourceError("The registry token answer is not JSON."); }
      const token = typeof body.token === "string" ? body.token : typeof body.access_token === "string" ? body.access_token : undefined;
      if (!token) throw new RemoteSourceError("The registry token answer holds no token.");
      auth = `Bearer ${token}`;
    } else if (/^\s*basic/i.test(challenge) && basic) auth = basic;
    else return response;
    return session.request(url, headers(), download);
  };

  const manifestOf = async (reference: string): Promise<{ mediaType?: string; manifests?: OciDescriptor[]; layers?: OciDescriptor[] }> => {
    const response = await get(`${base}/manifests/${reference}`, MANIFEST_TYPES);
    if (!response.ok) throw failed(`Reading the manifest of ${source.repository}:${reference}`, response);
    try { return JSON.parse(await session.text(response, 4 * 1024 * 1024)) as { manifests?: OciDescriptor[]; layers?: OciDescriptor[] }; }
    catch (error) { if (error instanceof RemoteSourceError) throw error; throw new RemoteSourceError("The registry manifest is not JSON."); }
  };

  let manifest = await manifestOf(source.reference);
  if (Array.isArray(manifest.manifests)) {
    const choice = manifest.manifests.find(item => item.platform?.os === "linux" && item.platform.architecture === "amd64") ?? manifest.manifests[0];
    if (!choice?.digest || !/^sha256:[a-f0-9]{64}$/.test(choice.digest)) throw new RemoteSourceError("The image index lists no manifest to read.");
    manifest = await manifestOf(choice.digest);
  }
  const layers = (Array.isArray(manifest.layers) ? manifest.layers : []).filter(layer => typeof layer.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(layer.digest));
  if (!layers.length) throw new RemoteSourceError(`${source.repository}:${source.reference} has no layers to scan.`);
  const named: Array<{ layer: OciDescriptor; name: string; size: number }> = [];
  const usedNames = new Set<string>();
  // Two layers may carry the same title (or differ only in case): prefix the later one with its short digest, keeping the extension the scan goes by.
  const uniquify = (rawName: string, digest: string): string => {
    if (!usedNames.has(rawName.toLowerCase())) return rawName;
    const short = digest.replace(/^sha256:/, "").slice(0, 12);
    const slash = rawName.lastIndexOf("/");
    const dir = rawName.slice(0, slash + 1);
    const base = rawName.slice(slash + 1);
    for (let n = 1; ; n++) {
      const candidate = `${dir}${short}${n > 1 ? `-${n}` : ""}-${base}`;
      if (!usedNames.has(candidate.toLowerCase())) return candidate;
    }
  };
  for (const layer of layers) {
    const rawName = ociLayerName(layer);
    if (!rawName || !session.wants(rawName)) { if (!rawName) session.skipped++; continue; }
    const name = uniquify(rawName, layer.digest!);
    usedNames.add(name.toLowerCase());
    named.push({ layer, name, size: typeof layer.size === "number" ? layer.size : 0 });
  }
  session.plan(named);
  for (const { layer, name } of named) {
    const response = await get(`${base}/blobs/${layer.digest}`, undefined, true);
    if (!response.ok) throw failed(`Downloading layer ${layer.digest}`, response);
    await session.save(name, response, { algorithm: "sha256", hex: layer.digest!.slice("sha256:".length) });
  }
}

// ---------------------------------------------------------------- entry point

/** Download what a scan of the remote source would read into a temporary folder. The caller must call cleanup(). */
export async function downloadRemoteModel(source: RemoteSource, options: RemoteOptions = {}): Promise<RemoteDownload> {
  const session = new DownloadSession(options);
  try {
    switch (source.kind) {
      case "hf": await downloadHf(source, session); break;
      case "s3": await downloadFromBucket(s3Store(source.bucket, session.env), session, source.key, remoteLabel(source)); break;
      case "gs": await downloadFromBucket(gcsStore(source.bucket, session.env), session, source.key, remoteLabel(source)); break;
      case "oci": await downloadOci(source, session); break;
    }
    return session.result(remoteLabel(source));
  } catch (error) {
    session.cleanup();
    throw error;
  }
}
