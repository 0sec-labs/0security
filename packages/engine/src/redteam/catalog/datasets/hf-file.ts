/**
 * One pinned file from a Hugging Face dataset repo, gated or not, streamed to disk (archives run to hundreds of MB). The pin is the
 * repo commit, the exact size and the git object id from the public tree API (`/api/datasets/<repo>/tree/<commit>`), which stays
 * visible on gated repos while the LFS sha256 is masked: a plain file's id is sha1("blob <size>\0" + bytes); an LFS file's id is the
 * sha1 of its pointer, which embeds the sha256 of the bytes, so matching it pins the sha256 too. An optional sha256 is checked as well.
 * Same network rules as the remote dataset loader (validateRemoteUrl on every hop, at most 3 redirects); HF_TOKEN goes to Hugging Face
 * hosts only (huggingFaceAuth, per hop). The verified file is kept at <cacheDir>/hf/<git oid> and re-hashed before each use, so a cached
 * run makes no request.
 */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, createReadStream, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatasetError } from "../../history/dataset.js";
import { huggingFaceAuth, huggingFaceDenied, huggingFaceToken, isHuggingFaceHost, maskHuggingFaceToken, REMOTE_LIMITS, validateRemoteUrl, type RemoteFetch, type RemoteResponse } from "../../prompt-eval/dataset-remote.js";

export const HF_FILE_LIMITS = { maxBytes: 512 * 1024 * 1024, minTimeoutMs: 120_000, /** Slowest accepted rate, for the time limit of a big file. */ bytesPerSecond: 128 * 1024 } as const;

export interface HfFilePin {
  /** org/name of the dataset repo. */
  repo: string;
  /** The 40-hex commit. */
  revision: string;
  path: string;
  size: number;
  /** The git object id (40 hex) from the tree API at that commit. */
  gitOid: string;
  /** True when the tree API lists the file under `lfs`. */
  lfs: boolean;
  sha256?: string;
}
export interface HfFileOptions {
  cacheDir: string;
  fetch?: RemoteFetch;
  resolveHost?: (host: string) => Promise<string[]>;
  /** Test only: permit http:// and loopback hosts. */
  allowInsecureLocal?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}
export interface HfFile { path: string; sha256: string; cached: boolean; note: string }

export const huggingFaceResolveUrl = (pin: HfFilePin): string => `https://huggingface.co/datasets/${pin.repo}/resolve/${pin.revision}/${pin.path.split("/").map(encodeURIComponent).join("/")}`;

/** The git object id of an LFS pointer for a file with this sha256 and size. */
export function lfsPointerOid(sha256: string, size: number): string {
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256}\nsize ${size}\n`;
  return createHash("sha1").update(`blob ${Buffer.byteLength(pointer)}\0${pointer}`).digest("hex");
}

/** Streaming sha256 and git-blob sha1 of one file body. */
function digests(size: number): { update(chunk: Buffer): number; done(): { sha256: string; blob: string; bytes: number } } {
  const sha256 = createHash("sha256"), blob = createHash("sha1").update(`blob ${size}\0`); let bytes = 0;
  return { update(chunk) { sha256.update(chunk); blob.update(chunk); return (bytes += chunk.length); }, done: () => ({ sha256: sha256.digest("hex"), blob: blob.digest("hex"), bytes }) };
}

function checkPin(pin: HfFilePin, got: { sha256: string; blob: string; bytes: number }): string | undefined {
  if (got.bytes !== pin.size) return `size mismatch: expected ${pin.size} bytes, got ${got.bytes}`;
  const oid = pin.lfs ? lfsPointerOid(got.sha256, got.bytes) : got.blob;
  if (oid !== pin.gitOid) return `git object id mismatch: expected ${pin.gitOid}, got ${oid} (sha256 ${got.sha256})`;
  if (pin.sha256 && got.sha256 !== pin.sha256) return `sha256 mismatch: expected ${pin.sha256}, got ${got.sha256}`;
  return undefined;
}

async function hashFile(path: string, size: number): Promise<{ sha256: string; blob: string; bytes: number }> {
  const d = digests(size);
  for await (const chunk of createReadStream(path)) d.update(chunk as Buffer);
  return d.done();
}

/** Fetches (or reads from the cache) one pinned file. Throws a DatasetError naming the file on every refusal; the token never appears. */
export async function fetchHuggingFaceFile(pin: HfFilePin, options: HfFileOptions): Promise<HfFile> {
  const name = `${pin.repo}@${pin.revision.slice(0, 7)}/${pin.path}`.slice(0, 160);
  const token = huggingFaceToken(options.env);
  const fail = (message: string): never => { throw new DatasetError(maskHuggingFaceToken(`${name}: ${message}`, token)); };
  if (!/^[\w.-]+\/[\w.-]+$/.test(pin.repo) || !/^[0-9a-f]{40}$/.test(pin.revision) || !/^[0-9a-f]{40}$/.test(pin.gitOid)) fail("the pin needs org/name, a 40-hex commit and a 40-hex git object id");
  if (pin.path.split("/").some(part => !part || part === "." || part === "..")) fail("bad path in the pin");
  if (!Number.isSafeInteger(pin.size) || pin.size < 0 || pin.size > HF_FILE_LIMITS.maxBytes) fail(`the pinned size must be at most ${HF_FILE_LIMITS.maxBytes} bytes`);
  if (pin.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(pin.sha256)) fail("the sha256 pin must be 64 lowercase hex characters");
  const dir = join(options.cacheDir, "hf");
  const path = join(dir, pin.gitOid);
  try {
    if (statSync(path).size === pin.size) {
      const got = await hashFile(path, pin.size);
      if (!checkPin(pin, got)) return { path, sha256: got.sha256, cached: true, note: `${name}: cache hit, no request made` };
    }
  } catch { /* not cached */ }

  const doFetch: RemoteFetch = options.fetch ?? ((url, init) => fetch(url, init) as Promise<RemoteResponse>);
  const timeoutMs = Math.max(HF_FILE_LIMITS.minTimeoutMs, Math.ceil(pin.size / HF_FILE_LIMITS.bytesPerSecond) * 1000);
  const signal = AbortSignal.timeout(timeoutMs);
  let current = huggingFaceResolveUrl(pin);
  for (let hop = 0; hop <= REMOTE_LIMITS.redirects; hop++) {
    let url: URL;
    try { url = await validateRemoteUrl(current, options); } catch (error) { return fail(error instanceof Error ? error.message.replace(/^dataset: /, "") : String(error)); }
    let response: RemoteResponse;
    try { response = await doFetch(url.toString(), { headers: { accept: "*/*", "user-agent": "0security-dataset-fetch", ...huggingFaceAuth(url, token) }, redirect: "manual", signal }); }
    catch (error) { return fail(`could not fetch (${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error"})`); }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) return fail("a redirect had no Location header");
      if (hop === REMOTE_LIMITS.redirects) return fail(`more than ${REMOTE_LIMITS.redirects} redirects`);
      try { current = new URL(location, url).toString(); } catch { return fail("a redirect target is not a valid URL"); }
      continue;
    }
    if ((response.status === 401 || response.status === 403) && isHuggingFaceHost(url.hostname)) { await response.body?.cancel().catch(() => undefined); return fail(huggingFaceDenied("huggingface.co", response.status, token)); }
    if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return fail(`answered HTTP ${response.status}`); }
    // A login or error page instead of the file.
    if (/^text\/html\b/i.test(response.headers.get("content-type") ?? "")) { await response.body?.cancel().catch(() => undefined); return fail("answered an HTML page, not the file (is the dataset gated? accept the dataset terms on huggingface.co and set HF_TOKEN)"); }
    const length = Number(response.headers.get("content-length") ?? "");
    if (response.headers.get("content-length") !== null && Number.isFinite(length) && length !== pin.size) { await response.body?.cancel().catch(() => undefined); return fail(`size mismatch: expected ${pin.size} bytes, the server announced ${length}`); }
    if (!response.body) return fail("empty response");
    const tmp = join(dir, `${pin.gitOid}.${process.pid}.${Date.now()}.tmp`);
    let fd: number | undefined;
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); fd = openSync(tmp, "w", 0o600); } catch { return fail("cannot write the dataset cache"); }
    const d = digests(pin.size);
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        if (d.update(chunk) > pin.size) { await reader.cancel().catch(() => undefined); fail(`larger than the pinned ${pin.size} bytes`); }
        writeSync(fd, chunk);
      }
      closeSync(fd); fd = undefined;
      const got = d.done();
      const wrong = checkPin(pin, got);
      if (wrong) fail(wrong);
      chmodSync(tmp, 0o600); renameSync(tmp, path);
      return { path, sha256: got.sha256, cached: false, note: `${name}: fetched ${got.bytes} bytes, git object id and size verified (sha256 ${got.sha256})` };
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
      rmSync(tmp, { force: true });
      if (error instanceof DatasetError) throw error;
      return fail(`could not fetch (${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "read or write error"})`);
    }
  }
  return fail("too many redirects");
}
