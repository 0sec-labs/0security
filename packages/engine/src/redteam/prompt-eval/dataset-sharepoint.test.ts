import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DatasetError } from "../history/dataset.js";
import { fetchRemoteDataset, isRemoteDataset, type RemoteFetch, type RemoteResponse } from "./dataset-remote.js";
import { certificateAssertion, createSharePointTokenProvider, sharePointCredentialSource, sharePointFile } from "./dataset-sharepoint.js";
import { datasetProblem } from "./schema.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const CERT_DER = Buffer.from("not a real certificate, only hashed for the thumbprint");
const PEM = `${privateKey.export({ type: "pkcs8", format: "pem" }) as string}-----BEGIN CERTIFICATE-----\n${CERT_DER.toString("base64")}\n-----END CERTIFICATE-----\n`;
const decode = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
const cacheDir = mkdtempSync(join(tmpdir(), "rt-sp-"));
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));
const SOURCE = "sharepoint://contoso.sharepoint.com/sites/evals/Shared%20Documents/qa's.csv";
const CSV = "q,expected\nhi,hello\n";

function response(status: number, body: string, headers: Record<string, string> = {}): RemoteResponse {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (name: string) => lower[name.toLowerCase()] ?? null }, body: new Response(body).body };
}
const jsonResponse = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("sharepoint:// names", () => {
  it("turns the source into the REST URL of the file, quoting the OData literal", () => {
    const file = sharePointFile(SOURCE);
    expect(file.host).toBe("contoso.sharepoint.com");
    expect(file.path).toBe("/sites/evals/Shared Documents/qa's.csv");
    expect(file.url).toBe("https://contoso.sharepoint.com/_api/web/GetFileByServerRelativeUrl('/sites/evals/Shared%20Documents/qa''s.csv')/$value");
    expect(isRemoteDataset(SOURCE)).toBe(true);
    expect(datasetProblem(SOURCE)).toBeUndefined();
    expect(datasetProblem("sharepoint://contoso.sharepoint.com/sites/../x.csv")).toMatch(/sharepoint:/);
  });
  it("refuses hosts that are not SharePoint Online and path tricks", () => {
    for (const bad of ["sharepoint://evil.example.com/sites/a/b.csv", "sharepoint://sharepoint.com/a.csv", "sharepoint://contoso.sharepoint.com.evil.io/a.csv", "sharepoint://contoso.sharepoint.com/sites/../a.csv", "sharepoint://contoso.sharepoint.com/sites/%2e%2e/a.csv", "sharepoint://contoso.sharepoint.com/a//b.csv", "sharepoint://contoso.sharepoint.com"]) {
      expect(() => sharePointFile(bad), bad).toThrow(DatasetError);
    }
    expect(sharePointFile("sharepoint://agency.sharepoint.us/sites/a/b.csv").host).toBe("agency.sharepoint.us");
  });
});

describe("credentials", () => {
  it("picks a direct token, then a certificate, then workload identity, else none", () => {
    expect(sharePointCredentialSource({})).toBeUndefined();
    expect(sharePointCredentialSource({ AZURE_FEDERATED_TOKEN_FILE: "/f", AZURE_CLIENT_ID: "c", AZURE_TENANT_ID: "t" })).toBe("workload-identity");
    expect(sharePointCredentialSource({ SHAREPOINT_TENANT_ID: "t", SHAREPOINT_CLIENT_ID: "c", SHAREPOINT_CERT_PATH: "/p", AZURE_FEDERATED_TOKEN_FILE: "/f", AZURE_CLIENT_ID: "c", AZURE_TENANT_ID: "t" })).toBe("certificate");
    expect(sharePointCredentialSource({ SHAREPOINT_ACCESS_TOKEN: "x", SHAREPOINT_TENANT_ID: "t", SHAREPOINT_CLIENT_ID: "c", SHAREPOINT_CERT_PATH: "/p" })).toBe("access-token");
  });
  it("signs an RS256 client assertion with the certificate thumbprint", () => {
    const jwt = certificateAssertion(PEM, "client-1", "https://login.microsoftonline.com/t/oauth2/v2.0/token", 1_700_000_000_000);
    const [h, c, s] = jwt.split(".") as [string, string, string];
    expect(decode(h)).toEqual({ alg: "RS256", typ: "JWT", x5t: createHash("sha1").update(CERT_DER).digest("base64url") });
    expect(decode(c)).toMatchObject({ aud: "https://login.microsoftonline.com/t/oauth2/v2.0/token", iss: "client-1", sub: "client-1", iat: 1_700_000_000, exp: 1_700_000_600 });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(() => certificateAssertion(privateKey.export({ type: "pkcs8", format: "pem" }) as string, "c", "a", 0)).toThrow(/certificate/);
  });
  it("requests a token for the SharePoint host with the certificate, caches it and never leaks the body in errors", async () => {
    const calls: { url: string; form: URLSearchParams }[] = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => { calls.push({ url: String(url), form: new URLSearchParams(String(init.body)) }); return jsonResponse(200, { access_token: "tok-1", expires_in: 3600 }); }) as unknown as typeof fetch;
    const token = createSharePointTokenProvider({ env: { SHAREPOINT_TENANT_ID: "tenant-1", SHAREPOINT_CLIENT_ID: "client-1", SHAREPOINT_CERT_PATH: "/cert.pem" }, fetch: fetchImpl, readFile: () => PEM, now: () => 1_700_000_000_000 });
    expect(await token("contoso.sharepoint.com")).toBe("tok-1");
    expect(await token("contoso.sharepoint.com")).toBe("tok-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token");
    expect(calls[0]!.form.get("scope")).toBe("https://contoso.sharepoint.com/.default");
    expect(calls[0]!.form.get("grant_type")).toBe("client_credentials");
    expect(calls[0]!.form.get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    const failing = createSharePointTokenProvider({ env: { AZURE_FEDERATED_TOKEN_FILE: "/f", AZURE_CLIENT_ID: "c", AZURE_TENANT_ID: "t", AZURE_AUTHORITY_HOST: "https://login.microsoftonline.us" }, fetch: (async () => jsonResponse(401, { error: "secret-detail" })) as unknown as typeof fetch, readFile: () => "federated" });
    const error = await failing("x.sharepoint.us").catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(DatasetError);
    expect(error.message).toMatch(/HTTP 401/);
    expect(error.message).not.toMatch(/secret-detail|federated/);
  });
  it("says which variables to set when there are none", async () => {
    await expect(createSharePointTokenProvider({ env: {} })("contoso.sharepoint.com")).rejects.toThrow(/SHAREPOINT_ACCESS_TOKEN/);
  });
});

describe("fetching a sharepoint:// dataset", () => {
  const resolveHost = async (): Promise<string[]> => ["20.190.1.1"];
  it("is refused without allowRemote and contacts nothing", async () => {
    let calls = 0;
    const fetch: RemoteFetch = async () => { calls++; throw new Error("must not run"); };
    await expect(fetchRemoteDataset(SOURCE, { allowRemote: false, cacheDir, fetch, resolveHost, sharePointToken: async () => { calls++; return "t"; } })).rejects.toThrow(/allowRemote/);
    expect(calls).toBe(0);
  });
  it("is refused where no token provider is wired (for example the dataset generators)", async () => {
    await expect(fetchRemoteDataset(SOURCE, { allowRemote: true, cacheDir, resolveHost, fetch: async () => { throw new Error("no"); } })).rejects.toThrow(/not available/);
  });
  it("sends the bearer token to the SharePoint host only, and drops it on a redirect elsewhere", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetch: RemoteFetch = async (url, init) => {
      seen.push({ url, ...(init.headers.authorization ? { auth: init.headers.authorization } : {}) });
      if (url.includes("sharepoint.com")) return response(302, "", { location: "https://download.example.net/blob/qa.csv" });
      return response(200, CSV, { "content-type": "application/octet-stream" });
    };
    const out = await fetchRemoteDataset(SOURCE, { allowRemote: true, cacheDir, fetch, resolveHost, sharePointToken: async host => `tok-for-${host}` });
    expect(out.ext).toBe("csv");
    expect(out.text).toBe(CSV);
    expect(seen[0]).toEqual({ url: sharePointFile(SOURCE).url, auth: "Bearer tok-for-contoso.sharepoint.com" });
    expect(seen[1]).toEqual({ url: "https://download.example.net/blob/qa.csv" });
  });
  it("a pinned, cached file needs no token and no request", async () => {
    const sha = createHash("sha256").update(CSV).digest("hex");
    let calls = 0;
    const out = await fetchRemoteDataset(SOURCE, { allowRemote: true, sha256: sha, cacheDir, resolveHost, fetch: async () => { calls++; throw new Error("no"); }, sharePointToken: async () => { calls++; return "t"; } });
    expect(out.note).toMatch(/cache hit/);
    expect(calls).toBe(0);
  });
});
