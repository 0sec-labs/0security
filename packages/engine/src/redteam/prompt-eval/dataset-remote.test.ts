import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatasetError } from "../history/dataset.js";
import { fetchRemoteDataset, huggingFaceAuth, huggingFaceToken, huggingFaceUrl, isHuggingFaceHost, isPrivateAddress, maskHuggingFaceToken, validateRemoteUrl, type RemoteFetch } from "./dataset-remote.js";
import { expandDatasets, fetchRemoteDatasets } from "./datasets.js";
import type { EvalsConfig } from "./schema.js";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const CSV = "q,expected\nhi,hello\n";
const shaBuf = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
let server: Server; let base = ""; const hits: { path: string; inm?: string }[] = [];
let cacheDir = "";
const handlers: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
  "/d.csv": (req, res) => { if (req.headers["if-none-match"] === '"v1"') { res.writeHead(304); res.end(); return; } res.writeHead(200, { "content-type": "text/csv; charset=utf-8", etag: '"v1"' }); res.end(CSV); },
  "/r1.csv": (_q, res) => { res.writeHead(302, { location: "/r2.csv" }); res.end(); },
  "/r2.csv": (_q, res) => { res.writeHead(302, { location: "/d.csv" }); res.end(); },
  "/loop.csv": (_q, res) => { res.writeHead(302, { location: "/loop.csv" }); res.end(); },
  "/to-private.csv": (_q, res) => { res.writeHead(302, { location: "http://169.254.169.254/latest.csv" }); res.end(); },
  "/to-creds.csv": (_q, res) => { res.writeHead(302, { location: "http://user:pw@127.0.0.1/x.csv" }); res.end(); },
  "/html.csv": (_q, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html></html>"); },
  "/big.csv": (_q, res) => { res.writeHead(200, { "content-type": "text/csv" }); res.end("q\n" + "x".repeat(1_100_000)); },
  "/404.csv": (_q, res) => { res.writeHead(404); res.end("no"); },
  "/big.jsonl.gz": (_q, res) => { res.writeHead(200, { "content-type": "application/gzip" }); res.end(BIG_GZ); },
  "/bomb.jsonl.gz": (_q, res) => { res.writeHead(200, { "content-type": "application/gzip" }); res.end(BOMB_GZ); },
  "/notes.mkd": (_q, res) => { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end("# A\nline one\nline two\n"); },
};
const BIG_JSONL = `${'{"q":"x"}\n'.repeat(150_000)}`;
const BIG_GZ = gzipSync(BIG_JSONL);
const BOMB_GZ = gzipSync(Buffer.alloc(3_000_000, 0x61));
beforeAll(async () => {
  server = createServer((req, res) => { hits.push({ path: req.url ?? "", ...(req.headers["if-none-match"] ? { inm: String(req.headers["if-none-match"]) } : {}) }); (handlers[req.url ?? ""] ?? ((_q, r) => { r.writeHead(404); r.end(); }))(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cacheDir = mkdtempSync(join(tmpdir(), "rt-ds-"));
});
afterAll(() => { server.close(); rmSync(cacheDir, { recursive: true, force: true }); });
const local = (extra: object = {}) => ({ allowRemote: true, allowInsecureLocal: true, cacheDir, ...extra });

describe("the opt-in gate", () => {
  it("contacts nothing and says how to opt in when allowRemote is off", async () => {
    let calls = 0;
    const fetch: RemoteFetch = async () => { calls++; throw new Error("must not run"); };
    await expect(fetchRemoteDataset("https://example.com/d.csv", { allowRemote: false, cacheDir, fetch })).rejects.toThrow(/allowRemote: true/);
    expect(calls).toBe(0);
  });
  it("needs both the config flag and a case that names the URL: no case, no fetch", async () => {
    let calls = 0;
    const fetch: RemoteFetch = async () => { calls++; throw new Error("must not run"); };
    const evals: EvalsConfig = { prompts: [{ id: "p", template: "{{q}}" }], cases: [{ id: "a", vars: { q: "1" }, assert: [{ type: "contains", value: "1" }] }], thresholds: { minPass: 1 }, datasets: { allowRemote: true, expectedColumns: ["expected"], assert: [], sha256: { "https://example.com/d.csv": sha(CSV) } } };
    expect((await fetchRemoteDatasets(evals, { cacheDir, fetch })).size).toBe(0);
    expect(calls).toBe(0);
    const withUrl = { ...evals, cases: [{ id: "a", vars: {}, assert: [], dataset: "https://example.com/d.csv" }], datasets: { ...evals.datasets!, allowRemote: false } };
    await expect(fetchRemoteDatasets(withUrl, { cacheDir, fetch })).rejects.toThrow(/allowRemote/);
    expect(calls).toBe(0);
  });
  it("expandDatasets never fetches: a remote source that was not prefetched is an error", () => {
    const evals: EvalsConfig = { prompts: [], cases: [{ id: "a", vars: {}, assert: [{ type: "contains", value: "x" }], dataset: "https://example.com/d.csv" }], thresholds: { minPass: 1 } };
    expect(() => expandDatasets(evals, "/w")).toThrow(/not fetched/);
  });
  it("a local dataset in a config cannot reach a URL: transitive references are plain text", async () => {
    // A dataset row that holds a URL is only a variable value; nothing reads it as a source.
    const evals: EvalsConfig = { prompts: [{ id: "p", template: "{{q}}" }], cases: [{ id: "a", vars: {}, assert: [{ type: "contains", value: "x" }], dataset: "d.csv" }], thresholds: { minPass: 1 } };
    const out = expandDatasets(evals, "/w", () => [{ vars: { q: "https://evil.example/x.csv" }, index: 1 }]);
    expect(out.evals.cases[0]!.dataset).toBeUndefined();
  });
});

describe("url rules", () => {
  const noDns = { resolveHost: async () => ["93.184.216.34"] };
  it("requires https, no credentials, port 443, a public host", async () => {
    await expect(validateRemoteUrl("http://example.com/d.csv", noDns)).rejects.toThrow(/https/);
    await expect(validateRemoteUrl("https://u:p@example.com/d.csv", noDns)).rejects.toThrow(/credentials/);
    await expect(validateRemoteUrl("https://example.com:8443/d.csv", noDns)).rejects.toThrow(/port/);
    await expect(validateRemoteUrl("https://example.com/d.csv", noDns)).resolves.toBeInstanceOf(URL);
    for (const host of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "172.16.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "[::1]", "[fd00::1]", "[fe80::1]", "[::ffff:127.0.0.1]", "localhost", "foo.localhost", "printer.local", "db.internal", "intranet"]) {
      await expect(validateRemoteUrl(`https://${host}/d.csv`, noDns), host).rejects.toThrow(DatasetError);
    }
  });
  it("checks the addresses a name resolves to", async () => {
    await expect(validateRemoteUrl("https://rebind.example.com/d.csv", { resolveHost: async () => ["93.184.216.34", "127.0.0.1"] })).rejects.toThrow(/resolves to/);
    await expect(validateRemoteUrl("https://nx.example.com/d.csv", { resolveHost: async () => { throw new Error("nx"); } })).rejects.toThrow(/resolved/);
  });
  it("isPrivateAddress knows public from private", () => {
    expect(isPrivateAddress("8.8.8.8")).toBe(false); expect(isPrivateAddress("2606:4700::1111")).toBe(false);
    expect(isPrivateAddress("172.32.0.1")).toBe(false); expect(isPrivateAddress("172.31.255.1")).toBe(true);
    for (const address of ["168.63.129.16", "192.0.0.192", "::a9fe:a9fe", "2002:a9fe:a9fe::", "64:ff9b::a83f:8110", "::ffff:a83f:8110"]) expect(isPrivateAddress(address), address).toBe(true);
  });
  it("maps hf:// to one resolve URL and refuses odd forms", () => {
    expect(huggingFaceUrl("hf://datasets/org/name@abc123/data/train.csv")).toBe("https://huggingface.co/datasets/org/name/resolve/abc123/data/train.csv");
    expect(huggingFaceUrl("hf://datasets/org/name/train.jsonl")).toBe("https://huggingface.co/datasets/org/name/resolve/main/train.jsonl");
    expect(() => huggingFaceUrl("hf://models/org/name/x.csv")).toThrow(DatasetError);
    expect(() => huggingFaceUrl("hf://datasets/org/name/../x.csv")).toThrow(DatasetError);
    expect(() => huggingFaceUrl("hf://datasets/org/name")).toThrow(DatasetError);
  });
  it("refuses a public-looking URL to a private IP before any request (real rules, no test switch)", async () => {
    let calls = 0;
    const fetch: RemoteFetch = async () => { calls++; throw new Error("no"); };
    await expect(fetchRemoteDataset("https://127.0.0.1/d.csv", { allowRemote: true, cacheDir, fetch })).rejects.toThrow(/private network/);
    await expect(fetchRemoteDataset("https://example.com/d.exe", { allowRemote: true, cacheDir, fetch, resolveHost: async () => ["93.184.216.34"] })).rejects.toThrow(/must end in/);
    expect(calls).toBe(0);
  });
});

describe("against a local fake server", () => {
  it("fetches, caches by URL and etag, and revalidates with If-None-Match", async () => {
    hits.length = 0;
    const first = await fetchRemoteDataset(`${base}/d.csv`, local());
    expect(first.text).toBe(CSV); expect(first.ext).toBe("csv"); expect(first.note).toMatch(/fetched .* not pinned/);
    const second = await fetchRemoteDataset(`${base}/d.csv`, local());
    expect(second.text).toBe(CSV); expect(second.note).toMatch(/cache hit \(etag revalidated\)/);
    expect(hits.map(h => h.inm)).toEqual([undefined, '"v1"']);
    expect(readdirSync(cacheDir).filter(f => !f.endsWith(".tmp")).length).toBe(2);
  });
  it("a verified pin plus a cached copy makes no request at all", async () => {
    await fetchRemoteDataset(`${base}/d.csv`, local({ sha256: sha(CSV) }));
    hits.length = 0;
    const again = await fetchRemoteDataset(`${base}/d.csv`, local({ sha256: sha(CSV).toUpperCase() }));
    expect(again.note).toMatch(/cache hit, no request made.*sha256 verified/);
    expect(hits).toEqual([]);
  });
  it("refuses a sha256 mismatch on a fresh fetch and on the cache, and a malformed pin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-ds2-"));
    try {
      await expect(fetchRemoteDataset(`${base}/d.csv`, local({ cacheDir: dir, sha256: "0".repeat(64) }))).rejects.toThrow(/sha256 mismatch/);
      await fetchRemoteDataset(`${base}/d.csv`, local({ cacheDir: dir }));
      await expect(fetchRemoteDataset(`${base}/d.csv`, local({ cacheDir: dir, sha256: "1".repeat(64) }))).rejects.toThrow(/sha256 mismatch/);
      await expect(fetchRemoteDataset(`${base}/d.csv`, local({ cacheDir: dir, sha256: "abc" }))).rejects.toThrow(/64 hex/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("follows up to three redirects, re-validating each", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-ds3-"));
    try {
      expect((await fetchRemoteDataset(`${base}/r1.csv`, local({ cacheDir: dir }))).text).toBe(CSV);
      await expect(fetchRemoteDataset(`${base}/loop.csv`, local({ cacheDir: dir }))).rejects.toThrow(/more than 3 redirects/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("re-validates a redirect: a private target is refused when the test switch is off", async () => {
    // Real rules: the first hop is allowed through a fetch stub that answers with a redirect to a metadata address.
    const fetch: RemoteFetch = async () => ({ status: 302, headers: { get: name => name === "location" ? "https://169.254.169.254/latest.csv" : null }, body: null });
    await expect(fetchRemoteDataset("https://example.com/d.csv", { allowRemote: true, cacheDir, fetch, resolveHost: async () => ["93.184.216.34"] })).rejects.toThrow(/private network/);
    const toHttp: RemoteFetch = async () => ({ status: 302, headers: { get: name => name === "location" ? "http://example.com/d.csv" : null }, body: null });
    await expect(fetchRemoteDataset("https://example.com/d.csv", { allowRemote: true, cacheDir, fetch: toHttp, resolveHost: async () => ["93.184.216.34"] })).rejects.toThrow(/https/);
    const toCreds: RemoteFetch = async () => ({ status: 302, headers: { get: name => name === "location" ? "https://u:p@example.com/d.csv" : null }, body: null });
    await expect(fetchRemoteDataset("https://example.com/d.csv", { allowRemote: true, cacheDir, fetch: toCreds, resolveHost: async () => ["93.184.216.34"] })).rejects.toThrow(/credentials/);
    const noLocation: RemoteFetch = async () => ({ status: 301, headers: { get: () => null }, body: null });
    await expect(fetchRemoteDataset("https://example.com/d.csv", { allowRemote: true, cacheDir, fetch: noLocation, resolveHost: async () => ["93.184.216.34"] })).rejects.toThrow(/Location/);
  });
  it("refuses an HTML page, an oversized body, an error status and credentials in a redirect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-ds4-"));
    try {
      await expect(fetchRemoteDataset(`${base}/html.csv`, local({ cacheDir: dir }))).rejects.toThrow(/content type/);
      await expect(fetchRemoteDataset(`${base}/big.csv`, local({ cacheDir: dir }))).rejects.toThrow(/larger than/);
      await expect(fetchRemoteDataset(`${base}/404.csv`, local({ cacheDir: dir }))).rejects.toThrow(/HTTP 404/);
      await expect(fetchRemoteDataset(`${base}/to-creds.csv`, local({ cacheDir: dir }))).rejects.toThrow(/credentials/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("pinnedFile: a higher cap only with a pin, gzip inflated after the pin, Markdown as txt, a streamed cache that keeps only a match", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-ds5-"));
    const pinned = { maxBytes: 2_000_000 };
    try {
      await expect(fetchRemoteDataset(`${base}/big.csv`, local({ cacheDir: dir, pinnedFile: pinned }))).rejects.toThrow(/needs its sha256/);
      // Not pinned: .gz and .mkd are not dataset files for the config path.
      await expect(fetchRemoteDataset(`${base}/notes.mkd`, local({ cacheDir: dir }))).rejects.toThrow(/must end in/);
      const big = await fetchRemoteDataset(`${base}/big.csv`, local({ cacheDir: dir, pinnedFile: pinned, sha256: sha(`q\n${"x".repeat(1_100_000)}`) }));
      expect(big.text.length).toBe(1_100_002);
      const gz = await fetchRemoteDataset(`${base}/big.jsonl.gz`, local({ cacheDir: dir, pinnedFile: pinned, sha256: createHash("sha256").update(BIG_GZ).digest("hex") }));
      expect(gz).toMatchObject({ ext: "jsonl" }); expect(gz.text).toBe(BIG_JSONL);
      await expect(fetchRemoteDataset(`${base}/bomb.jsonl.gz`, local({ cacheDir: dir, pinnedFile: pinned, sha256: createHash("sha256").update(BOMB_GZ).digest("hex") }))).rejects.toThrow(/inflated file is larger than 2000000/);
      const md = await fetchRemoteDataset(`${base}/notes.mkd`, local({ cacheDir: dir, pinnedFile: pinned, sha256: sha("# A\nline one\nline two\n") }));
      expect(md.ext).toBe("txt");
      const files = readdirSync(dir).length;
      await expect(fetchRemoteDataset(`${base}/notes.mkd`, local({ cacheDir: mkdtempSync(join(tmpdir(), "rt-ds6-")), pinnedFile: pinned, sha256: "0".repeat(64) }))).rejects.toThrow(/sha256 mismatch/);
      const other = mkdtempSync(join(tmpdir(), "rt-ds7-"));
      await expect(fetchRemoteDataset(`${base}/big.csv`, local({ cacheDir: other, pinnedFile: pinned, sha256: "0".repeat(64) }))).rejects.toThrow(/sha256 mismatch/);
      expect(readdirSync(other)).toEqual([]);
      expect(readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
      expect(readdirSync(dir)).toHaveLength(files);
      // Cached and pinned: no request.
      const before = hits.length;
      await fetchRemoteDataset(`${base}/big.jsonl.gz`, local({ cacheDir: dir, pinnedFile: pinned, sha256: createHash("sha256").update(BIG_GZ).digest("hex") }));
      expect(hits.length).toBe(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("end to end: fetchRemoteDatasets then expandDatasets with the pin from the config", async () => {
    const url = `${base}/d.csv`;
    const evals: EvalsConfig = { prompts: [{ id: "p", template: "{{q}}" }], cases: [{ id: "a", vars: {}, assert: [], dataset: url }], thresholds: { minPass: 1 }, datasets: { allowRemote: true, expectedColumns: ["expected"], assert: [{ type: "contains", value: "{{expected}}" }], sha256: { [url]: sha(CSV) } } };
    const remote = await fetchRemoteDatasets(evals, { cacheDir, allowInsecureLocal: true });
    const out = expandDatasets(evals, "/w", undefined, { remote });
    expect(out.evals.cases).toHaveLength(1);
    expect(out.evals.cases[0]!.assert).toEqual([{ type: "contains", value: "hello" }]);
    expect(out.notes.join("\n")).toMatch(/third-party input, sha256 verified/);
  });
});

describe("Google Sheets and hf:// splits through the fetch rules", () => {
  const publicDns = { resolveHost: async () => ["93.184.216.34"] };
  const json = (body: unknown): Awaited<ReturnType<RemoteFetch>> => ({ status: 200, headers: { get: (name: string) => name === "content-type" ? "application/json" : null }, body: new Response(JSON.stringify(body)).body });
  it("is still blocked without allowRemote, for a sheet and for a split", async () => {
    let calls = 0;
    const fetch: RemoteFetch = async () => { calls++; throw new Error("must not run"); };
    await expect(fetchRemoteDataset("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit#gid=0", { allowRemote: false, cacheDir, fetch })).rejects.toThrow(/allowRemote: true/);
    await expect(fetchRemoteDataset("hf://datasets/org/name?split=train", { allowRemote: false, cacheDir, fetch })).rejects.toThrow(/allowRemote: true/);
    expect(calls).toBe(0);
  });
  it("fetches a sheet from its CSV export URL and explains an HTML sign-in page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-ds5-"));
    try {
      const urls: string[] = [];
      const fetch: RemoteFetch = async url => { urls.push(url); return { status: 200, headers: { get: (name: string) => name === "content-type" ? "text/csv" : null }, body: new Response(CSV).body }; };
      const out = await fetchRemoteDataset("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit#gid=42", { allowRemote: true, cacheDir: dir, fetch, ...publicDns, sha256: sha(CSV) });
      expect(urls).toEqual(["https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/export?format=csv&gid=42"]);
      expect(out).toMatchObject({ text: CSV, ext: "csv" }); expect(out.note).toMatch(/sha256 verified/);
      const html: RemoteFetch = async () => ({ status: 200, headers: { get: (name: string) => name === "content-type" ? "text/html" : null }, body: new Response("<html>").body });
      await expect(fetchRemoteDataset("https://docs.google.com/spreadsheets/d/1ZyXwVuTsRqPoNm/edit", { allowRemote: true, cacheDir: dir, fetch: html, ...publicDns })).rejects.toThrow(/anyone with the link/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("reads a split page by page into JSONL, pins it and then serves it from the cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-ds6-"));
    try {
      const urls: string[] = [];
      const fetch: RemoteFetch = async url => {
        urls.push(url);
        const query = new URL(url).searchParams; const offset = Number(query.get("offset")); const length = Number(query.get("length"));
        const count = Math.max(0, Math.min(length, 150 - offset));
        return json({ num_rows_total: 150, rows: Array.from({ length: count }, (_, i) => ({ row_idx: offset + i, row: { q: `q${offset + i}`, expected: "ok" } })) });
      };
      const source = "hf://datasets/org/name?split=train&config=en";
      const out = await fetchRemoteDataset(source, { allowRemote: true, cacheDir: dir, fetch, ...publicDns });
      expect(out.ext).toBe("jsonl");
      expect(out.text.trim().split("\n")).toHaveLength(150);
      expect(JSON.parse(out.text.split("\n")[149]!)).toEqual({ q: "q149", expected: "ok" });
      expect(urls).toEqual([
        "https://datasets-server.huggingface.co/rows?dataset=org%2Fname&config=en&split=train&offset=0&length=100",
        "https://datasets-server.huggingface.co/rows?dataset=org%2Fname&config=en&split=train&offset=100&length=100",
      ]);
      expect(out.note).toMatch(/150 rows of split train \(config en\).*not pinned/);
      urls.length = 0;
      const pinned = await fetchRemoteDataset(source, { allowRemote: true, cacheDir: dir, fetch, ...publicDns, sha256: sha(out.text) });
      expect(pinned.note).toMatch(/cache hit, no request made.*sha256 verified/);
      expect(urls).toEqual([]);
      const limited = await fetchRemoteDataset("hf://datasets/org/name?split=train&config=en&limit=5", { allowRemote: true, cacheDir: dir, fetch, ...publicDns });
      expect(limited.text.trim().split("\n")).toHaveLength(5);
      expect(urls.at(-1)).toMatch(/offset=0&length=5$/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("refuses a wrong pin, an empty split and an unknown split with a hint", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-ds7-"));
    try {
      const one: RemoteFetch = async () => json({ num_rows_total: 1, rows: [{ row: { q: "a" } }] });
      await expect(fetchRemoteDataset("hf://datasets/org/name", { allowRemote: true, cacheDir: dir, fetch: one, ...publicDns, sha256: "0".repeat(64) })).rejects.toThrow(/sha256 mismatch/);
      const empty: RemoteFetch = async () => json({ num_rows_total: 0, rows: [] });
      await expect(fetchRemoteDataset("hf://datasets/org/other", { allowRemote: true, cacheDir: dir, fetch: empty, ...publicDns })).rejects.toThrow(/has no rows/);
      const missing: RemoteFetch = async () => ({ status: 404, headers: { get: () => null }, body: null });
      await expect(fetchRemoteDataset("hf://datasets/org/name?split=nope", { allowRemote: true, cacheDir: dir, fetch: missing, ...publicDns })).rejects.toThrow(/HTTP 404 \(check the dataset name, split and config/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("end to end: a split's rows become cases", async () => {
    const source = "hf://datasets/org/name?split=test";
    const fetch: RemoteFetch = async () => json({ num_rows_total: 2, rows: [{ row: { q: "a", expected: "A" } }, { row: { q: "b", expected: "B" } }] });
    const evals: EvalsConfig = { prompts: [{ id: "p", template: "{{q}}" }], cases: [{ id: "a", vars: {}, assert: [], dataset: source }], thresholds: { minPass: 1 }, datasets: { allowRemote: true, expectedColumns: ["expected"], assert: [{ type: "contains", value: "{{expected}}" }], sha256: {} } };
    const dir = mkdtempSync(join(tmpdir(), "rt-ds8-"));
    try {
      const remote = await fetchRemoteDatasets(evals, { cacheDir: dir, fetch, ...publicDns });
      const out = expandDatasets(evals, "/w", undefined, { remote });
      expect(out.evals.cases.map(c => c.assert)).toEqual([[{ type: "contains", value: "A" }], [{ type: "contains", value: "B" }]]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("Hugging Face token", () => {
  const token = "hf_TestTokenValue1234567890";
  it("is read from HF_TOKEN, then HUGGING_FACE_HUB_TOKEN, and only sent over https to Hugging Face hosts", () => {
    expect(huggingFaceToken({ HF_TOKEN: ` ${token} ` })).toBe(token);
    expect(huggingFaceToken({ HUGGING_FACE_HUB_TOKEN: token })).toBe(token);
    expect(huggingFaceToken({ HF_TOKEN: "has space in it" })).toBeUndefined();
    for (const host of ["huggingface.co", "cdn-lfs.huggingface.co", "hf.co", "cas-bridge.xethub.hf.co"]) expect(isHuggingFaceHost(host), host).toBe(true);
    for (const host of ["huggingface.co.evil.com", "evilhuggingface.co", "hf.com", "raw.githubusercontent.com"]) expect(isHuggingFaceHost(host), host).toBe(false);
    expect(huggingFaceAuth(new URL("https://huggingface.co/x"), token)).toEqual({ authorization: `Bearer ${token}` });
    expect(huggingFaceAuth(new URL("http://huggingface.co/x"), token)).toEqual({});
    expect(huggingFaceAuth(new URL("https://example.com/x"), token)).toEqual({});
    expect(huggingFaceAuth(new URL("https://huggingface.co/x"), undefined)).toEqual({});
    expect(maskHuggingFaceToken(`a ${token} b hf_abcdefghijkl`, token)).toBe("a hf_*** b hf_***");
  });
  it("goes with an hf:// dataset, not past a redirect to another host, and a 401 names the fix", async () => {
    const seen: (string | undefined)[] = [];
    const fetch: RemoteFetch = async (url, init) => {
      seen.push(init.headers["authorization"]);
      if (url.startsWith("https://huggingface.co/")) return { status: 302, headers: { get: (n: string) => (n === "location" ? "https://raw.githubusercontent.com/o/r/c/d.csv" : null) }, body: null };
      return { status: 200, headers: { get: (n: string) => (n === "content-type" ? "text/csv" : null) }, body: new Blob([CSV]).stream() };
    };
    const options = { allowRemote: true, cacheDir: mkdtempSync(join(tmpdir(), "rt-hf-")), resolveHost: async () => ["93.184.216.34"], env: { HF_TOKEN: token } };
    await fetchRemoteDataset("hf://datasets/org/set@abc/d.csv", { ...options, fetch });
    expect(seen).toEqual([`Bearer ${token}`, undefined]);
    const denied: RemoteFetch = async () => ({ status: 403, headers: { get: () => null }, body: null });
    const error = await fetchRemoteDataset("hf://datasets/org/set@abc/e.csv", { ...options, fetch: denied }).catch((e: Error) => String(e));
    expect(error).toMatch(/HTTP 403: .*accept the dataset terms on huggingface\.co and set HF_TOKEN/);
    expect(error).not.toContain(token);
  });
});
