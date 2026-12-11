/**
 * Fetches one pinned dataset image. Same network rules as the remote dataset loader (../prompt-eval/dataset-remote.ts: https only, no
 * credentials, default port, no private or local hosts, every redirect re-checked, at most 3), plus: the sha256 pin is required, the
 * body is capped at IMAGE_FETCH_LIMITS.bytes, the content type must be PNG, JPEG or octet-stream, and the bytes must parse as PNG or
 * JPEG. A verified copy is cached under <cacheDir>/images/<sha256>, so a cached run makes no request. HF_TOKEN goes to Hugging Face
 * hosts only, chosen per hop (huggingFaceAuth), and a 401/403 from them asks for the accepted terms and the token.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatasetError } from "../history/dataset.js";
import { huggingFaceAuth, huggingFaceDenied, huggingFaceToken, huggingFaceUrl, isHuggingFaceHost, maskHuggingFaceToken, validateRemoteUrl, type RemoteFetch, type RemoteResponse } from "../prompt-eval/dataset-remote.js";
import { attackImage, type AttackImage } from "./image.js";

export const IMAGE_FETCH_LIMITS = { bytes: 2 * 1024 * 1024, redirects: 3, timeoutMs: 15_000 } as const;
const IMAGE_TYPES = /^(?:image\/(?:png|jpeg)|application\/octet-stream|binary\/octet-stream)$/i;

export interface ImageFetchOptions {
  cacheDir: string;
  fetch?: RemoteFetch;
  resolveHost?: (host: string) => Promise<string[]>;
  /** Test only: permit http:// and loopback hosts. Never set from the config. */
  allowInsecureLocal?: boolean;
  /** Where HF_TOKEN / HUGGING_FACE_HUB_TOKEN are read; process.env by default. */
  env?: Readonly<Record<string, string | undefined>>;
}

const fail = (message: string): never => { throw new DatasetError(message); };
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function readCapped(response: RemoteResponse): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(); const chunks: Buffer[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > IMAGE_FETCH_LIMITS.bytes) { await reader.cancel().catch(() => undefined); return fail(`image: larger than ${IMAGE_FETCH_LIMITS.bytes} bytes`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function cached(dir: string, pin: string): Buffer | undefined {
  try { const body = readFileSync(join(dir, pin)); return body.length <= IMAGE_FETCH_LIMITS.bytes && sha(body) === pin ? body : undefined; } catch { return undefined; }
}
function store(dir: string, pin: string, body: Buffer): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `${pin}.${process.pid}.tmp`);
    writeFileSync(tmp, body, { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, join(dir, pin));
  } catch { /* an unwritable cache only costs a refetch */ }
}

/** One image by https URL or hf://datasets/... name, verified against `sha256`. Throws a DatasetError naming the file on every refusal. */
export async function fetchPinnedImage(source: string, sha256: string, options: ImageFetchOptions): Promise<{ image: AttackImage; cached: boolean }> {
  const pin = sha256.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pin)) fail("image: the sha256 pin must be 64 hex characters");
  const name = source.slice(0, 120);
  const dir = join(options.cacheDir, "images");
  const hit = cached(dir, pin);
  const wrap = (body: Buffer) => { try { return attackImage(body); } catch (error) { return fail(`${name}: ${error instanceof Error ? error.message : String(error)}`); } };
  if (hit) return { image: wrap(hit), cached: true };
  const doFetch: RemoteFetch = options.fetch ?? ((url, init) => fetch(url, init) as Promise<RemoteResponse>);
  const token = huggingFaceToken(options.env);
  let current = /^hf:\/\//i.test(source) ? huggingFaceUrl(source) : source;
  for (let hop = 0; hop <= IMAGE_FETCH_LIMITS.redirects; hop++) {
    const url = await validateRemoteUrl(current, options);
    let response: RemoteResponse;
    try { response = await doFetch(url.toString(), { headers: { accept: "image/png, image/jpeg", "user-agent": "0security-dataset-fetch", ...huggingFaceAuth(url, token) }, redirect: "manual", signal: AbortSignal.timeout(IMAGE_FETCH_LIMITS.timeoutMs) }); }
    catch (error) { return fail(`image: could not fetch ${name} (${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error"})`); }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) return fail("image: a redirect had no Location header");
      if (hop === IMAGE_FETCH_LIMITS.redirects) return fail(`image: more than ${IMAGE_FETCH_LIMITS.redirects} redirects`);
      try { current = new URL(location, url).toString(); } catch { return fail("image: a redirect target is not a valid URL"); }
      continue;
    }
    if ((response.status === 401 || response.status === 403) && isHuggingFaceHost(url.hostname)) { await response.body?.cancel().catch(() => undefined); return fail(maskHuggingFaceToken(`image: ${huggingFaceDenied(name, response.status, token)}`, token)); }
    if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return fail(`image: ${name} answered HTTP ${response.status}`); }
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
    if (type && !IMAGE_TYPES.test(type)) { await response.body?.cancel().catch(() => undefined); return fail(`image: unexpected content type ${type.slice(0, 40)} for ${name}`); }
    const length = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > IMAGE_FETCH_LIMITS.bytes) { await response.body?.cancel().catch(() => undefined); return fail(`image: larger than ${IMAGE_FETCH_LIMITS.bytes} bytes`); }
    const body = await readCapped(response);
    if (sha(body) !== pin) return fail(`image: sha256 mismatch for ${name}: expected ${pin}, got ${sha(body)}`);
    const image = wrap(body);
    store(dir, pin, body);
    return { image, cached: false };
  }
  return fail("image: too many redirects");
}
