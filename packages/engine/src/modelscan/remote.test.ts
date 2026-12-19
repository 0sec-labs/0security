import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DownloadSession, downloadRemoteModel, dvcObjectPath, ociLayerName, parseBearerChallenge, parseBucketListing, parseDvcConfig, parseRemoteSource, RemoteSizeLimitError, RemoteSourceError, resolveDvcPointer, safeRelativePath, scanModelPath } from "./index.js";

const evilPickle = Buffer.from("cos\nsystem\n(S'echo x'\ntR.", "latin1");
const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const md5 = (data: Buffer | string): string => createHash("md5").update(data).digest("hex");

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-remote-test-")); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void;
interface Mock { base: string; host: string; requests: Array<{ method: string; url: string; headers: IncomingMessage["headers"] }>; server: Server }
async function serve(handler: Handler): Promise<Mock> {
  const requests: Mock["requests"] = [];
  const server: Server = createServer((req, res) => {
    requests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers });
    handler(req, res, new URL(req.url ?? "/", "http://localhost"));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base: `http://${host}`, host, requests, server };
}
const send = (res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string> = {}): void => { res.writeHead(status, headers); res.end(body); };

describe("parseRemoteSource", () => {
  it("reads each scheme and leaves local paths alone", () => {
    expect(parseRemoteSource("./models/x.pkl")).toBeUndefined();
    expect(parseRemoteSource("hf://org/model")).toEqual({ kind: "hf", repoType: "model", repo: "org/model", revision: "main" });
    expect(parseRemoteSource("hf://datasets/org/data@refs/pr/1")).toEqual({ kind: "hf", repoType: "dataset", repo: "org/data", revision: "refs/pr/1" });
    expect(parseRemoteSource("s3://my-bucket/path/to/model.pt")).toEqual({ kind: "s3", bucket: "my-bucket", key: "path/to/model.pt" });
    expect(parseRemoteSource("gs://bucket-1")).toEqual({ kind: "gs", bucket: "bucket-1", key: "" });
    expect(parseRemoteSource("oci://ghcr.io/org/model:v1")).toEqual({ kind: "oci", registry: "ghcr.io", repository: "org/model", reference: "v1" });
    expect(parseRemoteSource("oci://docker.io/alpine")).toEqual({ kind: "oci", registry: "registry-1.docker.io", repository: "library/alpine", reference: "latest" });
    expect(parseRemoteSource(`oci://localhost:5000/m@sha256:${"a".repeat(64)}`)?.kind).toBe("oci");
  });
  it("rejects malformed remote specs", () => {
    expect(() => parseRemoteSource("hf://justone")).toThrow(RemoteSourceError);
    expect(() => parseRemoteSource("hf://org/model@../x")).toThrow(RemoteSourceError);
    expect(() => parseRemoteSource("s3://A_B/x")).toThrow(RemoteSourceError);
    expect(() => parseRemoteSource("oci://org/model:v1")).toThrow("registry");
  });
  it("only accepts plain relative names", () => {
    expect(safeRelativePath("a/b/model.pkl")).toBe("a/b/model.pkl");
    for (const bad of ["../x", "a/../../x", "/etc/passwd", "C:/x", "a\\b", "", "./", "a/\0"]) expect(safeRelativePath(bad)).toBeUndefined();
  });
});

describe("helpers", () => {
  it("parses bucket listings with entities and continuation", () => {
    const xml = `<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a&amp;b/m.pkl</Key><Size>12</Size></Contents><NextContinuationToken>t&lt;1</NextContinuationToken></ListBucketResult>`;
    expect(parseBucketListing(xml)).toEqual({ objects: [{ key: "a&b/m.pkl", size: 12 }], next: "t<1" });
  });
  it("names OCI layers by title or digest", () => {
    expect(ociLayerName({ mediaType: "application/octet-stream", digest: "sha256:abc", annotations: { "org.opencontainers.image.title": "model.pkl" } })).toBe("model.pkl");
    expect(ociLayerName({ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: `sha256:${"b".repeat(64)}` })).toBe(`layers/${"b".repeat(16)}.tar.gz`);
    expect(ociLayerName({ mediaType: "application/vnd.oci.image.layer.v1.tar+zstd", digest: "sha256:c" })).toBeUndefined();
    expect(ociLayerName({ mediaType: "x", digest: "sha256:d", annotations: { "org.opencontainers.image.title": "../evil.pkl" } })).toBe("layers/d.bin");
    expect(parseBearerChallenge('Bearer realm="https://auth.example.com/token",service="reg",scope="repository:a:pull"')).toEqual({ realm: "https://auth.example.com/token", service: "reg", scope: "repository:a:pull" });
  });
  it("reads DVC config sections", () => {
    const config = parseDvcConfig("[core]\n    remote = store\n['remote \"store\"']\n    url = s3://b/p\n");
    expect(config.get("core")?.get("remote")).toBe("store");
    expect(config.get("remote store")?.get("url")).toBe("s3://b/p");
    expect(dvcObjectPath("0123456789abcdef0123456789abcdef", true)).toBe("files/md5/01/23456789abcdef0123456789abcdef");
  });
});

describe("Hugging Face", () => {
  it("lists with pagination, downloads only scannable files with the token, and the scan finds the payload", async () => {
    const mock = await serve((req, res, url) => {
      if (url.pathname === "/api/models/org/model/tree/main" && !url.searchParams.has("cursor")) return send(res, 200, JSON.stringify([{ type: "file", path: "evil.pkl", size: evilPickle.length }, { type: "directory", path: "sub" }]), { link: `<${"/api/models/org/model/tree/main?recursive=true&cursor=2"}>; rel="next"` });
      if (url.pathname === "/api/models/org/model/tree/main") return send(res, 200, JSON.stringify([{ type: "file", path: "README.md", size: 5 }, { type: "file", path: "sub/notes.txt", size: 3 }]));
      if (url.pathname === "/org/model/resolve/main/evil.pkl") return send(res, 200, evilPickle);
      if (url.pathname === "/org/model/resolve/main/README.md") return send(res, 200, "hello");
      send(res, 404, "");
    });
    const root = tmp();
    const download = await downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch, env: { HF_ENDPOINT: mock.base, HF_TOKEN: "hf_secret" }, tempRoot: root });
    expect(download.label).toBe("hf://org/model@main");
    expect(download.files.map(file => file.path).sort()).toEqual(["README.md", "evil.pkl"]);
    expect(download.skipped).toBe(1);
    expect(mock.requests.every(request => request.headers.authorization === "Bearer hf_secret")).toBe(true);
    expect(mock.requests.some(request => request.url.includes("notes.txt"))).toBe(false);
    const report = scanModelPath(download.dir);
    expect(report.files.find(file => file.path === "evil.pkl")?.verdict).toBe("dangerous");
    download.cleanup();
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a listed name that would leave the download folder, and removes the folder", async () => {
    const mock = await serve((req, res) => send(res, 200, JSON.stringify([{ type: "file", path: "../../escape.pkl", size: 3 }])));
    const root = tmp();
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch, env: { HF_ENDPOINT: mock.base }, tempRoot: root })).rejects.toThrow("safe relative path");
    expect(readdirSync(root)).toEqual([]);
    expect(existsSync(join(root, "..", "escape.pkl"))).toBe(false);
  });
});

describe("size caps", () => {
  it("aborts before downloading when the listed sizes pass the cap", async () => {
    const mock = await serve((req, res) => send(res, 200, JSON.stringify([{ type: "file", path: "big.safetensors", size: 10_000, lfs: { size: 10_000 } }])));
    const root = tmp();
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch, env: { HF_ENDPOINT: mock.base }, tempRoot: root, maxBytes: 1000 })).rejects.toBeInstanceOf(RemoteSizeLimitError);
    expect(mock.requests).toHaveLength(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it("stops a stream that grows past the cap even when the listing understated it", async () => {
    let served = 0;
    const mock = await serve((req, res, url) => {
      if (url.pathname.startsWith("/api/")) return send(res, 200, JSON.stringify([{ type: "file", path: "model.bin", size: 10 }]));
      res.writeHead(200); // chunked, no content-length
      const chunk = Buffer.alloc(64 * 1024, 1);
      const push = (): void => { if (served > 4 * 1024 * 1024 || res.destroyed) { res.end(); return; } served += chunk.length; res.write(chunk, () => setImmediate(push)); };
      push();
    });
    const root = tmp();
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch, env: { HF_ENDPOINT: mock.base }, tempRoot: root, maxBytes: 256 * 1024 })).rejects.toThrow("passed the limit");
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a file whose content-length passes the cap and caps the file count", async () => {
    const mock = await serve((req, res, url) => {
      if (url.pathname.startsWith("/api/")) return send(res, 200, JSON.stringify([{ type: "file", path: "a.pkl" }, { type: "file", path: "b.pkl" }]));
      send(res, 200, Buffer.alloc(5000), { "content-length": "5000" });
    });
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch, env: { HF_ENDPOINT: mock.base }, tempRoot: tmp(), maxBytes: 4000 })).rejects.toThrow("passes the download limit");
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch, env: { HF_ENDPOINT: mock.base }, tempRoot: tmp(), maxFiles: 1 })).rejects.toThrow("more than the limit of 1");
  });
});

describe("S3 and GCS", () => {
  const listing = (objects: Array<[string, number]>): string => `<?xml version="1.0"?><ListBucketResult>${objects.map(([key, size]) => `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`;

  it("signs S3 requests with SigV4 from env credentials and downloads a folder", async () => {
    const mock = await serve((req, res, url) => {
      if (url.pathname === "/models/" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix");
        return send(res, 200, prefix === "team/m" ? listing([["team/m/model.pkl", evilPickle.length], ["team/m/data.csv", 3]]) : prefix === "team/m/" ? listing([["team/m/model.pkl", evilPickle.length], ["team/m/data.csv", 3]]) : listing([]));
      }
      if (url.pathname === "/models/team/m/model.pkl") return send(res, 200, evilPickle);
      send(res, 404, "");
    });
    const env = { AWS_ENDPOINT_URL_S3: mock.base, AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "session", AWS_REGION: "eu-west-1" };
    const download = await downloadRemoteModel(parseRemoteSource("s3://models/team/m")!, { fetch, env, tempRoot: tmp() });
    cleanups.push(download.cleanup);
    expect(download.files).toEqual([{ path: "model.pkl", size: evilPickle.length }]);
    for (const request of mock.requests) {
      expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[a-f0-9]{64}$/);
      expect(request.headers["x-amz-security-token"]).toBe("session");
    }
  });

  it("downloads a single object without credentials", async () => {
    const mock = await serve((req, res, url) => {
      if (url.searchParams.get("list-type") === "2") return send(res, 200, listing([["m/model.pkl", evilPickle.length]]));
      if (url.pathname === "/bkt/m/model.pkl") return send(res, 200, evilPickle);
      send(res, 404, "");
    });
    const download = await downloadRemoteModel(parseRemoteSource("s3://bkt/m/model.pkl")!, { fetch, env: { AWS_ENDPOINT_URL: mock.base }, tempRoot: tmp() });
    cleanups.push(download.cleanup);
    expect(download.files.map(file => file.path)).toEqual(["model.pkl"]);
    expect(mock.requests.every(request => request.headers.authorization === undefined)).toBe(true);
  });

  it("retries once in the region S3 names when the bucket lives elsewhere", async () => {
    const seen: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      if (url.includes(".us-east-1.")) return new Response("<Error/>", { status: 301, headers: { "x-amz-bucket-region": "eu-central-1" } });
      if (url.includes("list-type=2")) return new Response(listing([["model.pkl", evilPickle.length]]));
      return new Response(evilPickle);
    }) as typeof fetch;
    const download = await downloadRemoteModel(parseRemoteSource("s3://my-models/model.pkl")!, { fetch: stub, env: {}, tempRoot: tmp() });
    cleanups.push(download.cleanup);
    expect(seen[0]).toBe("https://my-models.s3.us-east-1.amazonaws.com/?list-type=2&prefix=model.pkl");
    expect(seen.slice(1).every(url => url.startsWith("https://my-models.s3.eu-central-1.amazonaws.com/"))).toBe(true);
    expect(download.files).toHaveLength(1);
  });

  it("reads GCS through the emulator host with a bearer token", async () => {
    const mock = await serve((req, res, url) => {
      if (url.pathname === "/bkt" && url.searchParams.get("prefix") === "dir/") return send(res, 200, listing([["dir/x/model.pkl", evilPickle.length]]));
      if (url.pathname === "/bkt/dir/x/model.pkl") return send(res, 200, evilPickle);
      send(res, 404, "");
    });
    const download = await downloadRemoteModel(parseRemoteSource("gs://bkt/dir/")!, { fetch, env: { STORAGE_EMULATOR_HOST: mock.host, GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.token" }, tempRoot: tmp() });
    cleanups.push(download.cleanup);
    expect(readFileSync(join(download.dir, "x", "model.pkl"))).toEqual(evilPickle);
    expect(mock.requests.every(request => request.headers.authorization === "Bearer ya29.token")).toBe(true);
  });

  it("reports a missing object plainly", async () => {
    const mock = await serve((req, res) => send(res, 200, listing([])));
    await expect(downloadRemoteModel(parseRemoteSource("gs://bkt/none")!, { fetch, env: { STORAGE_EMULATOR_HOST: mock.base }, tempRoot: tmp() })).rejects.toThrow("Nothing found");
  });
});

describe("OCI", () => {
  async function registry(options: { tamper?: boolean } = {}): Promise<Mock & { digest: string }> {
    const blob = evilPickle;
    const digest = `sha256:${sha256(blob)}`;
    const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers: [
      { mediaType: "application/vnd.oci.image.layer.v1.tar", digest, size: blob.length, annotations: { "org.opencontainers.image.title": "model.pkl" } },
      { mediaType: "text/plain", digest: `sha256:${sha256("notes")}`, size: 5, annotations: { "org.opencontainers.image.title": "notes.txt" } },
    ] });
    const manifestDigest = `sha256:${sha256(manifest)}`;
    const index = JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: manifestDigest, platform: { os: "linux", architecture: "amd64" } }] });
    const mock = await serve((req, res, url) => {
      if (url.pathname === "/token") return send(res, 200, JSON.stringify({ token: "pull-token" }));
      if (req.headers.authorization !== "Bearer pull-token") return send(res, 401, "", { "www-authenticate": `Bearer realm="http://${req.headers.host}/token",service="mock",scope="repository:org/model:pull"` });
      if (url.pathname === "/v2/org/model/manifests/v1") return send(res, 200, index, { "content-type": "application/vnd.oci.image.index.v1+json" });
      if (url.pathname === `/v2/org/model/manifests/${manifestDigest}`) return send(res, 200, manifest);
      if (url.pathname === `/v2/org/model/blobs/${digest}`) return send(res, 200, options.tamper ? Buffer.from("cbuiltins\neval\n.") : blob);
      send(res, 404, "");
    });
    return { ...mock, digest };
  }

  it("follows the token challenge and the index, verifies digests and skips layers a scan would not read", async () => {
    const mock = await registry();
    const download = await downloadRemoteModel(parseRemoteSource(`oci://${mock.host}/org/model:v1`)!, { fetch, env: {}, tempRoot: tmp() });
    cleanups.push(download.cleanup);
    expect(download.files.map(file => file.path)).toEqual(["model.pkl"]);
    expect(download.skipped).toBe(1);
    const token = mock.requests.find(request => request.url.startsWith("/token"));
    expect(token?.url).toContain("scope=repository%3Aorg%2Fmodel%3Apull");
    expect(scanModelPath(download.dir).files[0]?.verdict).toBe("dangerous");
  });

  it("rejects a blob that does not match its digest", async () => {
    const mock = await registry({ tamper: true });
    const root = tmp();
    await expect(downloadRemoteModel(parseRemoteSource(`oci://${mock.host}/org/model:v1`)!, { fetch, env: {}, tempRoot: root })).rejects.toThrow("sha256 digest");
    expect(readdirSync(root)).toEqual([]);
  });

  it("disambiguates OCI layers that share identical title annotations instead of throwing EEXIST", async () => {
    const blob1 = evilPickle;
    const blob2 = Buffer.from("cbuiltins\neval\n.");
    const d1 = `sha256:${sha256(blob1)}`;
    const d2 = `sha256:${sha256(blob2)}`;
    const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers: [
      { mediaType: "application/octet-stream", digest: d1, size: blob1.length, annotations: { "org.opencontainers.image.title": "model.pkl" } },
      { mediaType: "application/octet-stream", digest: d2, size: blob2.length, annotations: { "org.opencontainers.image.title": "model.pkl" } },
    ] });
    const mock = await serve((req, res, url) => {
      if (url.pathname === "/v2/org/model/manifests/v1") return send(res, 200, manifest);
      if (url.pathname === `/v2/org/model/blobs/${d1}`) return send(res, 200, blob1);
      if (url.pathname === `/v2/org/model/blobs/${d2}`) return send(res, 200, blob2);
      send(res, 404, "");
    });
    const download = await downloadRemoteModel(parseRemoteSource(`oci://${mock.host}/org/model:v1`)!, { fetch, env: {}, tempRoot: tmp() });
    cleanups.push(download.cleanup);
    expect(download.files).toHaveLength(2);
    expect(download.files[0]!.path).toBe("model.pkl");
    expect(download.files[1]!.path).toBe(`${d2.slice(7, 19)}-model.pkl`);
    expect(scanModelPath(download.dir).files).toHaveLength(2);
  });

  it("keeps the extension when the digest-prefixed name is taken too", async () => {
    const blobs = [evilPickle, Buffer.from("cbuiltins\neval\n."), Buffer.from("cos\nsystem\n.")];
    const digests = blobs.map(blob => `sha256:${sha256(blob)}`);
    const short = digests[1]!.slice(7, 19);
    // The third layer collides with the first, and its digest-prefixed name is already the second layer's title.
    const layers = [[0, "model.pkl"], [2, `${short}-model.pkl`], [1, "Model.pkl"]] as const;
    const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers: layers.map(([i, title]) => ({
      mediaType: "application/octet-stream", digest: digests[i], size: blobs[i]!.length, annotations: { "org.opencontainers.image.title": title },
    })) });
    const mock = await serve((req, res, url) => {
      if (url.pathname === "/v2/org/model/manifests/v1") return send(res, 200, manifest);
      const at = digests.findIndex(digest => url.pathname === `/v2/org/model/blobs/${digest}`);
      if (at >= 0) return send(res, 200, blobs[at]!);
      send(res, 404, "");
    });
    const download = await downloadRemoteModel(parseRemoteSource(`oci://${mock.host}/org/model:v1`)!, { fetch, env: {}, tempRoot: tmp() });
    cleanups.push(download.cleanup);
    expect(download.files.map(item => item.path)).toEqual(["model.pkl", `${short}-model.pkl`, `${short}-2-Model.pkl`]);
    expect(scanModelPath(download.dir).files).toHaveLength(3);
  });

  it("sends OCI credentials only to the registry's own token service and refuses unsafe realms", async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const registry = (realm: string) => (async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      seen.push({ url, ...(auth ? { auth } : {}) });
      return new Response("", { status: 401, headers: { "www-authenticate": `Bearer realm="${realm}",service="svc"` } });
    }) as typeof fetch;
    const env = { OCI_USERNAME: "alice", OCI_PASSWORD: "secret" };
    const basic = `Basic ${Buffer.from("alice:secret").toString("base64")}`;

    await expect(downloadRemoteModel(parseRemoteSource("oci://untrusted.example/model:v1")!, { fetch: registry("https://attacker.example/collect"), env, tempRoot: tmp() })).rejects.toThrow("were not sent");
    const toAttacker = seen.filter(request => request.url.startsWith("https://attacker.example/"));
    expect(toAttacker).toHaveLength(1);
    expect(toAttacker[0]!.auth).toBeUndefined();

    seen.length = 0;
    await expect(downloadRemoteModel(parseRemoteSource("oci://registry.gitlab.example.com/model:v1")!, { fetch: registry("https://gitlab.example.com/jwt/auth"), env, tempRoot: tmp() })).rejects.toThrow("Getting a registry token");
    expect(seen.find(request => request.url.startsWith("https://gitlab.example.com/"))?.auth).toBe(basic);

    seen.length = 0;
    await expect(downloadRemoteModel(parseRemoteSource("oci://10.0.0.5/model:v1")!, { fetch: registry("https://10.0.0.5/token"), env, tempRoot: tmp() })).rejects.toThrow("Getting a registry token");
    expect(seen.find(request => request.url.startsWith("https://10.0.0.5/token"))?.auth).toBe(basic);

    for (const realm of ["https://169.254.169.254/latest", "https://metadata.google.internal/token", "https://10.0.0.5/token", "http://untrusted.example/token"]) {
      seen.length = 0;
      await expect(downloadRemoteModel(parseRemoteSource("oci://untrusted.example/model:v1")!, { fetch: registry(realm), env, tempRoot: tmp() })).rejects.toThrow("unsafe destination");
      expect(seen).toHaveLength(1);
    }
  });

  it("follows redirects manually, dropping credentials across origins and refusing internal targets", async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const redirectTo = (target: string) => (async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      seen.push({ url, ...(auth ? { auth } : {}) });
      if (url.startsWith("https://hf.example/")) return new Response("", { status: 302, headers: { location: target } });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    const env = { HF_ENDPOINT: "https://hf.example", HF_TOKEN: "hf_secret" };
    await downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch: redirectTo("https://cdn.other.example/tree"), env, tempRoot: tmp() });
    expect(seen).toEqual([
      { url: "https://hf.example/api/models/org/model/tree/main?recursive=true", auth: "Bearer hf_secret" },
      { url: "https://cdn.other.example/tree" },
    ]);
    for (const target of ["http://169.254.169.254/latest/meta-data/", "https://169.254.169.254/", "https://127.0.0.1/", "https://10.1.2.3/", "http://cdn.other.example/tree"]) {
      seen.length = 0;
      await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { fetch: redirectTo(target), env, tempRoot: tmp() })).rejects.toThrow("Refused redirect");
      expect(seen).toHaveLength(1);
    }
  });
});

describe("DVC pointers", () => {
  function project(remoteUrl: string, pointer: string): string {
    const dir = tmp();
    mkdirSync(join(dir, ".dvc"));
    writeFileSync(join(dir, ".dvc", "config"), `[core]\n    remote = store\n['remote "store"']\n    url = ${remoteUrl}\n`);
    writeFileSync(join(dir, "model.dvc"), pointer);
    return dir;
  }
  const put = (root: string, objectPath: string, data: Buffer | string): void => { const path = join(root, ...objectPath.split("/")); mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, data); };

  it("scans data in the working copy in place", async () => {
    const dir = project("/nowhere", `outs:\n- md5: ${md5(evilPickle)}\n  size: ${evilPickle.length}\n  hash: md5\n  path: model.pkl\n`);
    writeFileSync(join(dir, "model.pkl"), evilPickle);
    const result = await resolveDvcPointer(join(dir, "model.dvc"));
    expect(result).toMatchObject({ kind: "local", path: join(dir, "model.pkl") });
  });

  it("reads a file and a directory output from a local remote without the network, verifying md5", async () => {
    const store = tmp();
    const card = "# card";
    const listing = JSON.stringify([{ md5: md5(evilPickle), relpath: "inner/evil.pkl" }, { md5: md5(card), relpath: "README.md" }, { md5: md5("x"), relpath: "data.csv" }]);
    const dirMd5 = `${md5(listing)}.dir`;
    put(store, dvcObjectPath(md5(evilPickle), true), evilPickle);
    put(store, dvcObjectPath(md5(card), true), card);
    put(store, dvcObjectPath(dirMd5, true), listing);
    const dir = project(store, `outs:\n- md5: ${md5(evilPickle)}\n  hash: md5\n  path: model.pkl\n- md5: ${dirMd5}\n  hash: md5\n  path: weights\n`);
    const result = await resolveDvcPointer(join(dir, "model.dvc"), { tempRoot: tmp() });
    if (result.kind !== "download") throw new Error("expected a download");
    cleanups.push(result.download.cleanup);
    expect(result.download.files.map(file => file.path).sort()).toEqual(["model.pkl", "weights/README.md", "weights/inner/evil.pkl"]);
    expect(scanModelPath(result.download.dir).files.filter(file => file.verdict === "dangerous")).toHaveLength(2);
  });

  it("rejects an object whose md5 does not match the pointer", async () => {
    const store = tmp();
    const claimed = md5("something else");
    put(store, dvcObjectPath(claimed, true), evilPickle);
    const dir = project(store, `outs:\n- md5: ${claimed}\n  hash: md5\n  path: model.pkl\n`);
    await expect(resolveDvcPointer(join(dir, "model.dvc"), { tempRoot: tmp() })).rejects.toThrow("md5 digest");
  });

  it("needs --remote for a network remote, then reads the legacy layout over http", async () => {
    const hash = md5(evilPickle);
    const mock = await serve((req, res, url) => url.pathname === `/cache/${dvcObjectPath(hash, false)}` ? send(res, 200, evilPickle) : send(res, 404, ""));
    const dir = project(`${mock.base}/cache`, `outs:\n- md5: ${hash}\n  path: model.pkl\n`);
    await expect(resolveDvcPointer(join(dir, "model.dvc"), { tempRoot: tmp() })).rejects.toThrow("--remote");
    expect(mock.requests).toHaveLength(0);
    const result = await resolveDvcPointer(join(dir, "model.dvc"), { tempRoot: tmp(), allowNetwork: true, fetch });
    if (result.kind !== "download") throw new Error("expected a download");
    cleanups.push(result.download.cleanup);
    expect(result.download.files).toEqual([{ path: "model.pkl", size: evilPickle.length }]);
  });

  it("rejects pointers with unsafe paths or no outs", async () => {
    const dir = project("/x", `outs:\n- md5: ${md5("a")}\n  path: ../../etc/passwd\n`);
    await expect(resolveDvcPointer(join(dir, "model.dvc"))).rejects.toThrow("plain relative path");
    writeFileSync(join(dir, "model.dvc"), "deps: []\n");
    await expect(resolveDvcPointer(join(dir, "model.dvc"))).rejects.toThrow("lists no outs");
  });

  it("refuses unsafe http(s) DVC remotes and invalid or negative out sizes before fetching", async () => {
    const seen: string[] = [];
    const spyingFetch = (async (url: string) => { seen.push(url); return new Response("meta", { status: 200 }); }) as typeof fetch;
    for (const badUrl of ["http://169.254.169.254/latest", "https://169.254.169.254/latest", "http://2852039166/latest", "http://[::ffff:169.254.169.254]/latest", "https://168.63.129.16/machine", "https://metadata.google.internal/", "http://metadata.google.internal./x", "http://0.0.0.0:8080/dvc"]) {
      const dir = project(badUrl, `outs:\n- md5: ${md5("a")}\n  path: model.pkl\n`);
      await expect(resolveDvcPointer(join(dir, "model.dvc"), { allowNetwork: true, tempRoot: tmp(), fetch: spyingFetch })).rejects.toThrow(/Refused/);
      expect(seen).toEqual([]);
    }
    const negDir = project("https://cdn.example.com/dvc", `outs:\n- md5: ${md5("a")}\n  size: -100\n  path: model.pkl\n`);
    await expect(resolveDvcPointer(join(negDir, "model.dvc"), { allowNetwork: true, tempRoot: tmp(), fetch: spyingFetch })).rejects.toThrow("invalid size");
    expect(seen).toEqual([]);
    const overDir = project("https://cdn.example.com/dvc", `outs:\n- md5: ${md5("a")}.dir\n  hash: md5\n  size: 500\n  path: weights\n`);
    await expect(resolveDvcPointer(join(overDir, "model.dvc"), { allowNetwork: true, maxBytes: 100, tempRoot: tmp(), fetch: spyingFetch })).rejects.toThrow("download limit");
    expect(seen).toEqual([]);
  });

  it("still fetches from DVC remotes on an internal server over plain http", async () => {
    const seen: string[] = [];
    const serving = (async (url: string) => { seen.push(url); return new Response(evilPickle, { status: 200, headers: { "content-length": String(evilPickle.length) } }); }) as typeof fetch;
    for (const remote of ["http://10.0.0.5:8080/dvc", "http://dvc-cache/store", "https://dvc.corp.internal/store", "http://dvc.example.com/store"]) {
      const dir = project(remote, `outs:\n- md5: ${md5(evilPickle)}\n  size: ${evilPickle.length}\n  hash: md5\n  path: model.pkl\n`);
      const result = await resolveDvcPointer(join(dir, "model.dvc"), { allowNetwork: true, tempRoot: tmp(), fetch: serving });
      if (result.kind === "download") result.download.cleanup();
      expect(result.kind).toBe("download");
    }
    expect(seen).toHaveLength(4);
    expect(seen[0]).toBe(`http://10.0.0.5:8080/dvc/files/md5/${md5(evilPickle).slice(0, 2)}/${md5(evilPickle).slice(2)}`);
  });

  it("treats an empty size as absent and refuses fractional sizes", async () => {
    const empty = project("/nowhere", `outs:\n- md5: ${md5("a")}\n  size:\n  path: model.pkl\n`);
    writeFileSync(join(empty, "model.pkl"), "a");
    expect((await resolveDvcPointer(join(empty, "model.dvc"))).kind).toBe("local");
    const fractional = project("/nowhere", `outs:\n- md5: ${md5("a")}\n  size: 1.5\n  path: model.pkl\n`);
    await expect(resolveDvcPointer(join(fractional, "model.dvc"))).rejects.toThrow("invalid size");
  });
});

describe("DNS answers on the default transport", () => {
  type Answer = Array<{ address: string; family: number }>;
  const v4 = (address: string): Answer => [{ address, family: 4 }];
  /** DNS stub: a fixed answer per name, or a function for answers that change between calls. */
  function dns(table: Record<string, Answer | (() => Answer)>) {
    const calls: string[] = [];
    const lookup = async (hostname: string): Promise<Answer> => {
      calls.push(hostname);
      const entry = table[hostname];
      if (!entry) throw new Error(`ENOTFOUND ${hostname}`);
      return typeof entry === "function" ? entry() : entry;
    };
    return { lookup, calls };
  }
  const pointer = `outs:\n- md5: ${md5(evilPickle)}\n  size: ${evilPickle.length}\n  hash: md5\n  path: model.pkl\n`;
  function project(remoteUrl: string): string {
    const dir = tmp();
    mkdirSync(join(dir, ".dvc"));
    writeFileSync(join(dir, ".dvc", "config"), `[core]\n    remote = store\n['remote "store"']\n    url = ${remoteUrl}\n`);
    writeFileSync(join(dir, "model.dvc"), pointer);
    return dir;
  }
  const objectPath = `/store/${dvcObjectPath(md5(evilPickle), true)}`;

  it("refuses a hostname that resolves to the metadata address, without connecting", async () => {
    const { lookup, calls } = dns({ "models.example.test": v4("169.254.169.254"), "dvc.example.test": [{ address: "fd00:ec2::254", family: 6 }] });
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { lookup, env: { HF_ENDPOINT: "https://models.example.test" }, tempRoot: tmp() }))
      .rejects.toThrow("resolves to 169.254.169.254, a metadata or link-local address");
    await expect(resolveDvcPointer(join(project("http://dvc.example.test/store"), "model.dvc"), { lookup, allowNetwork: true, tempRoot: tmp() }))
      .rejects.toThrow(/Refused dvc\.example\.test: it resolves to fd00:ec2::254/);
    expect(calls).toEqual(["models.example.test", "dvc.example.test"]);
  });

  it("still reads an internal DVC remote the user named, connecting to the address it checked", async () => {
    const mock = await serve((req, res, url) => url.pathname === objectPath ? send(res, 200, evilPickle) : send(res, 404, ""));
    const port = mock.host.split(":")[1]!;
    const { lookup } = dns({ "dvc.corp.example": v4("127.0.0.1") });
    const result = await resolveDvcPointer(join(project(`http://dvc.corp.example:${port}/store`), "model.dvc"), { lookup, allowNetwork: true, tempRoot: tmp() });
    if (result.kind !== "download") throw new Error("expected a download");
    cleanups.push(result.download.cleanup);
    expect(result.download.files).toEqual([{ path: "model.pkl", size: evilPickle.length }]);
    expect(mock.requests[0]?.headers.host).toBe(`dvc.corp.example:${port}`);
  });

  it("is not fooled by a DNS answer that changes between the check and the connection", async () => {
    const mock = await serve((req, res, url) => url.pathname === objectPath ? send(res, 200, evilPickle) : send(res, 404, ""));
    const port = mock.host.split(":")[1]!;
    let answers = 0;
    // First answer passes the check; every later answer is the metadata address a rebinding attacker swaps in.
    const { lookup, calls } = dns({ "dvc.rebind.example": () => (answers++ === 0 ? v4("127.0.0.1") : v4("169.254.169.254")) });
    const result = await resolveDvcPointer(join(project(`http://dvc.rebind.example:${port}/store`), "model.dvc"), { lookup, allowNetwork: true, tempRoot: tmp() });
    if (result.kind !== "download") throw new Error("expected a download");
    cleanups.push(result.download.cleanup);
    // One resolution for the request: the connection went to the checked address, never to a second answer.
    expect(calls).toEqual(["dvc.rebind.example"]);
    expect(mock.requests).toHaveLength(1);
    // The next request resolves again and gets the swapped answer: refused before connecting.
    await expect(resolveDvcPointer(join(project(`http://dvc.rebind.example:${port}/store`), "model.dvc"), { lookup, allowNetwork: true, tempRoot: tmp() }))
      .rejects.toThrow("metadata or link-local");
    expect(mock.requests).toHaveLength(1);
  });

  it("checks the DNS answer of a redirect target too", async () => {
    const mock = await serve((_req, res) => send(res, 302, "", { location: "https://cdn.example.test/tree" }));
    const { lookup, calls } = dns({ "cdn.example.test": v4("169.254.169.254") });
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { lookup, env: { HF_ENDPOINT: mock.base }, tempRoot: tmp() }))
      .rejects.toThrow("Refused cdn.example.test: it resolves to 169.254.169.254");
    expect(calls).toEqual(["cdn.example.test"]);
    expect(mock.requests).toHaveLength(1);
  });

  it("reaches an internal address from a server-chosen URL only when the host the user named is internal", async () => {
    const mock = await serve((_req, res) => send(res, 200, "{}"));
    const port = mock.host.split(":")[1]!;
    const { lookup } = dns({ "token.example.test": v4("127.0.0.1"), "registry.corp.example": v4("127.0.0.1") });
    const session = new DownloadSession({ lookup, tempRoot: tmp() });
    cleanups.push(() => session.cleanup());
    await expect(session.request(`http://token.example.test:${port}/token`, {}, false, new URL("https://registry.example.com")))
      .rejects.toThrow("resolves to the internal address 127.0.0.1");
    expect(mock.requests).toHaveLength(0);
    // The user named registry.corp.example and it answered from the internal network: its token service may be internal too.
    await (await session.request(`http://registry.corp.example:${port}/v2/`)).body?.cancel();
    expect(session.isInternalSource(new URL(`http://registry.corp.example:${port}`))).toBe(true);
    expect((await session.request(`http://token.example.test:${port}/token`, {}, false, new URL(`http://registry.corp.example:${port}`))).status).toBe(200);
  });
});

describe("through the operator's proxy", () => {
  /** A forward proxy: absolute-URI (plain http) requests go to `handler`; CONNECT tunnels are recorded and refused with 403. */
  async function fakeProxy(handler: Handler = (_req, res) => send(res, 404, "")) {
    const mock = await serve(handler);
    const connects: Array<{ target: string; auth: string | undefined }> = [];
    mock.server.on("connect", (req: IncomingMessage, socket: import("node:net").Socket) => {
      connects.push({ target: req.url ?? "", auth: req.headers["proxy-authorization"] });
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
    return { ...mock, connects };
  }
  type Answer = Array<{ address: string; family: number }>;
  const dnsCalls: string[] = [];
  const noDns = async (hostname: string): Promise<Answer> => { dnsCalls.push(hostname); throw new Error(`unexpected DNS lookup of ${hostname}`); };
  afterEach(() => { dnsCalls.length = 0; });
  const pointer = `outs:\n- md5: ${md5(evilPickle)}\n  size: ${evilPickle.length}\n  hash: md5\n  path: model.pkl\n`;
  function project(remoteUrl: string): string {
    const dir = tmp();
    mkdirSync(join(dir, ".dvc"));
    writeFileSync(join(dir, ".dvc", "config"), `[core]\n    remote = store\n['remote "store"']\n    url = ${remoteUrl}\n`);
    writeFileSync(join(dir, "model.dvc"), pointer);
    return dir;
  }
  const objectPath = `/store/${dvcObjectPath(md5(evilPickle), true)}`;

  it("sends plain http as an absolute-URI request to the proxy, without resolving the host, and notes it once", async () => {
    const proxy = await fakeProxy((_req, res, url) => url.href === `http://dvc.example.test${objectPath}` ? send(res, 200, evilPickle) : send(res, 404, ""));
    const notes: string[] = [];
    const result = await resolveDvcPointer(join(project("http://dvc.example.test/store"), "model.dvc"), {
      lookup: noDns, allowNetwork: true, tempRoot: tmp(), onNote: text => notes.push(text),
      env: { HTTP_PROXY: `http://user:secret@${proxy.host}` },
    });
    if (result.kind !== "download") throw new Error("expected a download");
    cleanups.push(result.download.cleanup);
    expect(result.download.files).toEqual([{ path: "model.pkl", size: evilPickle.length }]);
    expect(proxy.requests).toHaveLength(1);
    expect(proxy.requests[0]).toMatchObject({ url: `http://dvc.example.test${objectPath}`, headers: { host: "dvc.example.test", "proxy-authorization": `Basic ${Buffer.from("user:secret").toString("base64")}` } });
    expect(dnsCalls).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`the proxy http://${proxy.host}`);
    expect(notes[0]).not.toContain("secret");
  });

  it("opens a CONNECT tunnel for https and reports a refused tunnel", async () => {
    const proxy = await fakeProxy();
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, {
      lookup: noDns, tempRoot: tmp(), onNote: () => undefined,
      env: { HTTPS_PROXY: `http://u:p%40ss@${proxy.host}`, HF_ENDPOINT: "https://models.example.test" },
    })).rejects.toThrow("The proxy refused the tunnel to models.example.test:443 (HTTP 403)");
    expect(proxy.connects).toEqual([{ target: "models.example.test:443", auth: `Basic ${Buffer.from("u:p@ss").toString("base64")}` }]);
    expect(proxy.requests).toHaveLength(0);
    expect(dnsCalls).toEqual([]);
  });

  it("still refuses metadata and link-local literals in any spelling, and metadata names, before reaching the proxy", async () => {
    const proxy = await fakeProxy();
    const env = { HTTP_PROXY: proxy.base, HTTPS_PROXY: proxy.base };
    for (const endpoint of ["http://169.254.169.254", "https://2852039166", "https://[::ffff:169.254.169.254]", "https://[::ffff:a9fe:a9fe]", "https://[64:ff9b::a9fe:a9fe]", "https://[fd00:ec2::254]", "https://168.63.129.16", "https://metadata.google.internal", "https://metadata.google.internal."]) {
      await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { lookup: noDns, tempRoot: tmp(), onNote: () => undefined, env: { ...env, HF_ENDPOINT: endpoint } }))
        .rejects.toThrow(/Refused|metadata or link-local/);
    }
    expect(proxy.requests).toHaveLength(0);
    expect(proxy.connects).toHaveLength(0);
  });

  it("applies the redirect and token-realm rules to hops through the proxy", async () => {
    const proxy = await fakeProxy((_req, res, url) => url.hostname === "models.example.test" ? send(res, 302, "", { location: "http://169.254.169.254/latest" }) : send(res, 404, ""));
    const env = { HTTP_PROXY: proxy.base, HF_ENDPOINT: "http://models.example.test" };
    await expect(downloadRemoteModel(parseRemoteSource("hf://org/model")!, { lookup: noDns, tempRoot: tmp(), onNote: () => undefined, env }))
      .rejects.toThrow("Refused redirect to unsafe target http://169.254.169.254");
    expect(proxy.requests.map(request => new URL(request.url).hostname)).toEqual(["models.example.test"]);
    // A server-chosen URL (a token realm) on an internal name or literal is refused when the host the user named is public.
    const session = new DownloadSession({ lookup: noDns, tempRoot: tmp(), onNote: () => undefined, env: { HTTP_PROXY: proxy.base, HTTPS_PROXY: proxy.base } });
    cleanups.push(() => session.cleanup());
    const registry = new URL("https://registry.example.com");
    await expect(session.request("https://token.corp.internal/token", {}, false, registry)).rejects.toThrow("Refused token.corp.internal: it is an internal host");
    await expect(session.request("http://10.0.0.5/token", {}, false, registry)).rejects.toThrow("resolves to the internal address 10.0.0.5");
    await expect(session.request("https://[::ffff:169.254.169.254]/token", {}, false, registry)).rejects.toThrow("metadata or link-local");
    expect(proxy.requests).toHaveLength(1);
    expect(proxy.connects).toHaveLength(0);
    // The user named an internal registry: its internal realm is allowed, and goes through the proxy.
    await expect(session.request("https://token.corp.internal/token", {}, false, new URL("https://registry.corp.internal"))).rejects.toThrow("The proxy refused the tunnel to token.corp.internal:443");
    expect(proxy.connects.map(connect => connect.target)).toEqual(["token.corp.internal:443"]);
  });

  it("honours NO_PROXY: an exempt host is resolved, checked and reached directly", async () => {
    const proxy = await fakeProxy();
    const mock = await serve((_req, res, url) => url.pathname === objectPath ? send(res, 200, evilPickle) : send(res, 404, ""));
    const port = mock.host.split(":")[1]!;
    const lookups: string[] = [];
    const lookup = async (hostname: string): Promise<Answer> => { lookups.push(hostname); return [{ address: "127.0.0.1", family: 4 }]; };
    const notes: string[] = [];
    for (const noProxy of ["dvc.corp.example", ".corp.example", `localhost, *.corp.example:${port}`, "*"]) {
      const result = await resolveDvcPointer(join(project(`http://dvc.corp.example:${port}/store`), "model.dvc"), {
        lookup, allowNetwork: true, tempRoot: tmp(), onNote: text => notes.push(text), env: { HTTP_PROXY: proxy.base, no_proxy: noProxy },
      });
      if (result.kind !== "download") throw new Error("expected a download");
      result.download.cleanup();
    }
    expect(lookups).toEqual(Array(4).fill("dvc.corp.example"));
    expect(mock.requests).toHaveLength(4);
    expect(proxy.requests).toHaveLength(0);
    expect(notes).toEqual([]);
    // A NO_PROXY entry for another port does not exempt the host.
    await expect(resolveDvcPointer(join(project(`http://dvc.corp.example:${port}/store`), "model.dvc"), {
      lookup, allowNetwork: true, tempRoot: tmp(), onNote: () => undefined, env: { HTTP_PROXY: proxy.base, NO_PROXY: "dvc.corp.example:1" },
    })).rejects.toThrow("not in the DVC remote");
    expect(proxy.requests).toHaveLength(1);
  });

  it("keeps the pinned direct path when no proxy is set", async () => {
    const proxy = await fakeProxy();
    const mock = await serve((_req, res, url) => url.pathname === objectPath ? send(res, 200, evilPickle) : send(res, 404, ""));
    const port = mock.host.split(":")[1]!;
    const lookups: string[] = [];
    const lookup = async (hostname: string): Promise<Answer> => { lookups.push(hostname); return [{ address: "127.0.0.1", family: 4 }]; };
    const notes: string[] = [];
    // NO_PROXY alone, or a proxy for the other scheme, changes nothing.
    for (const env of [{}, { NO_PROXY: "*" }, { HTTPS_PROXY: proxy.base }]) {
      const result = await resolveDvcPointer(join(project(`http://dvc.corp.example:${port}/store`), "model.dvc"), { lookup, allowNetwork: true, tempRoot: tmp(), onNote: text => notes.push(text), env });
      if (result.kind !== "download") throw new Error("expected a download");
      result.download.cleanup();
    }
    expect(lookups).toHaveLength(3);
    expect(mock.requests.map(request => request.headers.host)).toEqual(Array(3).fill(`dvc.corp.example:${port}`));
    expect(proxy.requests).toHaveLength(0);
    expect(proxy.connects).toHaveLength(0);
    expect(notes).toEqual([]);
  });
});
