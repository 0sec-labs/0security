import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RemoteFetch } from "../../prompt-eval/dataset-remote.js";
import { fetchHuggingFaceFile, huggingFaceResolveUrl, lfsPointerOid, type HfFilePin } from "./hf-file.js";

const TOKEN = "hf_TestTokenValue1234567890";
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const blobOid = (data: Uint8Array) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
const publicHost = async () => ["93.184.216.34"];
const cacheDir = () => mkdtempSync(join(tmpdir(), "0-hf-"));
const BODY = new TextEncoder().encode("archive bytes ".repeat(100));
const LFS: HfFilePin = { repo: "org/set", revision: "a".repeat(40), path: "test.zip", size: BODY.length, gitOid: lfsPointerOid(sha256(BODY), BODY.length), lfs: true };
const CDN = "https://cas-bridge.xethub.hf.co/xet-bridge-us/abc?X-Amz-Signature=x";

type Seen = { url: string; auth?: string }[];
function fake(seen: Seen, plan: (url: string) => { status: number; location?: string; body?: Uint8Array; type?: string }): RemoteFetch {
  return async (url, init) => {
    seen.push({ url, ...(init.headers["authorization"] ? { auth: init.headers["authorization"] } : {}) });
    const r = plan(url);
    const headers: Record<string, string> = { ...(r.location ? { location: r.location } : {}), ...(r.type ? { "content-type": r.type } : {}) };
    return { status: r.status, headers: { get: (name: string) => headers[name] ?? null }, body: r.body ? new Blob([r.body]).stream() : null };
  };
}

describe("lfsPointerOid", () => {
  it("matches the git object id Hugging Face lists for an LFS file (openai/gsm8k main/test parquet)", () => {
    // From /api/datasets/openai/gsm8k/tree/main/main: oid, lfs.oid and size of test-00000-of-00001.parquet.
    expect(lfsPointerOid("ee7b8da9e381df27b9e3f7758a159ab2bdaa4dbaa910546cbbc47e0cb44e4f59", 419088)).toBe("861005fb045993f46d198aa797440f4096f9aa17");
    // The pointer format: 3 lines, the size in bytes; git hashes it as a blob.
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 7\n`;
    expect(lfsPointerOid("0".repeat(64), 7)).toBe(createHash("sha1").update(`blob ${pointer.length}\0${pointer}`).digest("hex"));
  });
});

describe("fetchHuggingFaceFile", () => {
  it("sends the token to huggingface.co and the hf.co CDN only, verifies the LFS pin, and re-runs from the cache", async () => {
    const seen: Seen = [];
    const fetch = fake(seen, url => (url.startsWith("https://huggingface.co/") ? { status: 302, location: CDN } : { status: 200, body: BODY, type: "application/zip" }));
    const dir = cacheDir();
    const got = await fetchHuggingFaceFile(LFS, { cacheDir: dir, fetch, resolveHost: publicHost, env: { HF_TOKEN: TOKEN } });
    expect(got).toMatchObject({ cached: false, sha256: sha256(BODY) });
    expect(seen).toEqual([{ url: huggingFaceResolveUrl(LFS), auth: `Bearer ${TOKEN}` }, { url: CDN, auth: `Bearer ${TOKEN}` }]);
    const again = await fetchHuggingFaceFile(LFS, { cacheDir: dir, fetch, resolveHost: publicHost, env: { HF_TOKEN: TOKEN } });
    expect(again.cached).toBe(true);
    expect(seen).toHaveLength(2);
  });
  it("never forwards the token on a redirect to another host", async () => {
    const seen: Seen = [];
    const fetch = fake(seen, url => (url.startsWith("https://huggingface.co/") ? { status: 302, location: "https://evil.example.com/steal" } : { status: 200, body: BODY }));
    await fetchHuggingFaceFile(LFS, { cacheDir: cacheDir(), fetch, resolveHost: publicHost, env: { HUGGING_FACE_HUB_TOKEN: TOKEN } });
    expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(seen[1]).toEqual({ url: "https://evil.example.com/steal" });
  });
  it("names the fix for a gated file and keeps the token out of the message", async () => {
    const fetch = fake([], () => ({ status: 401, body: new TextEncoder().encode(`bad token ${TOKEN}`) }));
    const run = (env: Record<string, string>) => fetchHuggingFaceFile(LFS, { cacheDir: cacheDir(), fetch, resolveHost: publicHost, env });
    await expect(run({})).rejects.toThrow(/HTTP 401: .*accept the dataset terms on huggingface\.co and set HF_TOKEN$/);
    const error = await run({ HF_TOKEN: TOKEN }).catch((e: Error) => e);
    expect(String(error)).toMatch(/a token is set/);
    expect(String(error)).not.toContain(TOKEN);
  });
  it("refuses a body that does not match the size or git object id, and keeps nothing", async () => {
    const other = new TextEncoder().encode("x".repeat(BODY.length));
    const dir = cacheDir();
    await expect(fetchHuggingFaceFile(LFS, { cacheDir: dir, fetch: fake([], () => ({ status: 200, body: other })), resolveHost: publicHost, env: {} })).rejects.toThrow(/git object id mismatch/);
    await expect(fetchHuggingFaceFile(LFS, { cacheDir: dir, fetch: fake([], () => ({ status: 200, body: BODY.subarray(1) })), resolveHost: publicHost, env: {} })).rejects.toThrow(/size mismatch/);
    await expect(fetchHuggingFaceFile(LFS, { cacheDir: dir, fetch: fake([], () => ({ status: 200, body: new Uint8Array([...BODY, 1]) })), resolveHost: publicHost, env: {} })).rejects.toThrow(/larger than the pinned/);
    await expect(fetchHuggingFaceFile(LFS, { cacheDir: dir, fetch: fake([], () => ({ status: 200, body: BODY, type: "text/html" })), resolveHost: publicHost, env: {} })).rejects.toThrow(/HTML page/);
  });
  it("pins a plain (non-LFS) file by its git blob id", async () => {
    const pin: HfFilePin = { ...LFS, path: "test.json", lfs: false, gitOid: blobOid(BODY) };
    await expect(fetchHuggingFaceFile(pin, { cacheDir: cacheDir(), fetch: fake([], () => ({ status: 200, body: BODY })), resolveHost: publicHost, env: {} })).resolves.toMatchObject({ cached: false });
  });
  it("refuses a malformed pin before any request", async () => {
    const seen: Seen = [];
    await expect(fetchHuggingFaceFile({ ...LFS, revision: "main" }, { cacheDir: cacheDir(), fetch: fake(seen, () => ({ status: 200 })), env: {} })).rejects.toThrow(/40-hex commit/);
    await expect(fetchHuggingFaceFile({ ...LFS, path: "../x" }, { cacheDir: cacheDir(), fetch: fake(seen, () => ({ status: 200 })), env: {} })).rejects.toThrow(/bad path/);
    expect(seen).toEqual([]);
  });
});
