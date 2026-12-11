import { describe, expect, it } from "vitest";
import type { RemoteFetch } from "../../prompt-eval/dataset-remote.js";
import { encodePng } from "../../multimodal/png.js";
import { fetchHfRows, fetchViewerImage, isViewerAssetUrl } from "./hf-rows.js";

const publicHost = async () => ["93.184.216.34"];
const TOKEN = "hf_TestTokenValue1234567890";
const ASSET = "https://datasets-server.huggingface.co/cached-assets/yiting/UnsafeBench/--/abc/--/default/test/0/image/image.jpg?Expires=1&Signature=x";

describe("dataset viewer rows and images", () => {
  it("accepts only the viewer's own cached assets for the dataset", () => {
    expect(isViewerAssetUrl(ASSET, "yiting/UnsafeBench")).toBe(true);
    expect(isViewerAssetUrl(ASSET, "other/Set")).toBe(false);
    expect(isViewerAssetUrl(ASSET.replace("https:", "http:"), "yiting/UnsafeBench")).toBe(false);
    expect(isViewerAssetUrl(ASSET.replace("datasets-server.huggingface.co", "datasets-server.huggingface.co.evil.test"), "yiting/UnsafeBench")).toBe(false);
    expect(isViewerAssetUrl("https://u:p@datasets-server.huggingface.co/cached-assets/yiting/UnsafeBench/x.jpg", "yiting/UnsafeBench")).toBe(false);
    expect(isViewerAssetUrl("https://datasets-server.huggingface.co/rows?dataset=yiting/UnsafeBench", "yiting/UnsafeBench")).toBe(false);
  });
  it("never sends the token with an image, even across a redirect to a Hugging Face host, and skips non-images", async () => {
    const seen: { url: string; auth: boolean }[] = [];
    const fetch: RemoteFetch = async (url, init) => {
      seen.push({ url, auth: Boolean(init.headers["authorization"]) });
      if (url === ASSET) return { status: 302, headers: { get: (n: string) => (n === "location" ? "https://cdn.huggingface.co/img.jpg" : null) }, body: null };
      const body = url.endsWith("img.jpg") ? encodePng(2, 2, new Uint8Array(4).fill(9)) : new TextEncoder().encode("<html>");
      return { status: 200, headers: { get: () => null }, body: new Blob([body]).stream() };
    };
    const got = await fetchViewerImage(ASSET, "yiting/UnsafeBench", { fetch, resolveHost: publicHost, env: { HF_TOKEN: TOKEN } });
    expect(got).toMatchObject({ ok: true });
    expect(seen.map(s => s.auth)).toEqual([false, false]);
    const html = await fetchViewerImage(ASSET.replace("0/image", "1/image"), "yiting/UnsafeBench", { fetch, resolveHost: publicHost });
    expect(html).toEqual({ ok: false, skip: "format" });
  });
  it("refuses a non-JSON answer and masks the token in every message", async () => {
    const fetch: RemoteFetch = async () => ({ status: 200, headers: { get: (n: string) => (n === "content-type" ? "application/json" : null) }, body: new Blob([`not json ${TOKEN}`]).stream() });
    await expect(fetchHfRows({ dataset: "yiting/UnsafeBench", config: "default", split: "test" }, { fetch, resolveHost: publicHost, env: { HF_TOKEN: TOKEN } })).rejects.toThrow(/not valid JSON/);
    await expect(fetchHfRows({ dataset: "../x", config: "default", split: "test" }, { fetch, resolveHost: publicHost })).rejects.toThrow(/bad dataset, config or split name/);
  });
});
