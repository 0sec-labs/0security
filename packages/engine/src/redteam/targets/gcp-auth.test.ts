import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GcpAuthError, gcpAuthFor, gcpTokenSource, loadGcpCredentials, parseGcpCredentials, signServiceAccountJwt, tokenUriProblem, wellKnownCredentialsPath, type GcpCredentials } from "./gcp-auth.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SA = { type: "service_account", project_id: "my-project", client_email: "bot@my-project.iam.gserviceaccount.com", private_key: PEM, token_uri: "https://oauth2.googleapis.com/token" };
const USER = { type: "authorized_user", client_id: "cid.apps.googleusercontent.com", client_secret: "user-secret-xyz", refresh_token: "1//refresh-secret-abc" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
interface Seen { url: string; init: RequestInit }
const tokenServer = (seen: Seen[], answer: (n: number) => Response) => (async (url: string, init: RequestInit) => { seen.push({ url, init }); return answer(seen.length); }) as unknown as typeof fetch;
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

describe("credentials files", () => {
  it("reads service_account and authorized_user files", () => {
    expect(parseGcpCredentials(JSON.stringify(SA), "f")).toMatchObject({ type: "service_account", clientEmail: SA.client_email, tokenUri: SA.token_uri, projectId: "my-project" });
    expect(parseGcpCredentials(JSON.stringify(USER), "f")).toMatchObject({ type: "authorized_user", clientId: USER.client_id, refreshToken: USER.refresh_token });
  });
  it("refuses other kinds, broken files and a token_uri off googleapis.com, without echoing the content", () => {
    expect(() => parseGcpCredentials(JSON.stringify({ type: "external_account" }), "f")).toThrow(/not supported here.*tokenEnv/);
    expect(() => parseGcpCredentials("{nope", "f")).toThrow(/not JSON/);
    expect(() => parseGcpCredentials(JSON.stringify({ ...SA, private_key: undefined }), "f")).toThrow(/client_email and private_key/);
    let message = "";
    try { parseGcpCredentials(JSON.stringify({ ...SA, token_uri: "https://evil.test/collect" }), "f"); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/googleapis\.com/);
    expect(message).not.toContain("PRIVATE KEY");
    expect(tokenUriProblem("http://oauth2.googleapis.com/token")).toMatch(/https/);
    expect(tokenUriProblem("http://127.0.0.1:9999/token")).toBeUndefined();
  });
  it("finds the file in the named variable, GOOGLE_APPLICATION_CREDENTIALS, or the gcloud ADC file", () => {
    const dir = mkdtempSync(join(tmpdir(), "gcp-auth-"));
    const file = join(dir, "sa.json"); writeFileSync(file, JSON.stringify(SA));
    expect(loadGcpCredentials({ MY_CREDS: file }, { credentialsEnv: "MY_CREDS" }).type).toBe("service_account");
    expect(() => loadGcpCredentials({ GOOGLE_APPLICATION_CREDENTIALS: file }, { credentialsEnv: "MY_CREDS" })).toThrow(/MY_CREDS is not set/);
    expect(loadGcpCredentials({ GOOGLE_APPLICATION_CREDENTIALS: file }).type).toBe("service_account");
    mkdirSync(join(dir, ".config", "gcloud"), { recursive: true });
    expect(() => loadGcpCredentials({ HOME: dir })).toThrow(/gcloud auth application-default login/);
    writeFileSync(join(dir, ".config", "gcloud", "application_default_credentials.json"), JSON.stringify(USER));
    expect(loadGcpCredentials({ HOME: dir }).type).toBe("authorized_user");
    expect(wellKnownCredentialsPath({ CLOUDSDK_CONFIG: "/cfg" })).toBe(join("/cfg", "application_default_credentials.json"));
    expect(wellKnownCredentialsPath({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32")).toContain("gcloud");
    writeFileSync(join(dir, "big.json"), "x".repeat(70 * 1024));
    expect(() => loadGcpCredentials({ GOOGLE_APPLICATION_CREDENTIALS: join(dir, "big.json") })).toThrow(/larger than/);
  });
});

describe("service-account JWT", () => {
  it("signs an RS256 assertion for the cloud-platform scope that verifies with the public key", () => {
    const credentials = parseGcpCredentials(JSON.stringify(SA), "f") as Extract<GcpCredentials, { type: "service_account" }>;
    const jwt = signServiceAccountJwt(credentials, 1_700_000_000);
    const [header, claims, signature] = jwt.split(".");
    expect(decode(header!)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(claims!)).toEqual({ iss: SA.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: SA.token_uri, iat: 1_700_000_000, exp: 1_700_003_600 });
    expect(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
  });
  it("reports a key that cannot sign without printing it", () => {
    const credentials = { type: "service_account", clientEmail: "a@b", privateKey: "-----BEGIN PRIVATE KEY-----\nbroken\n-----END PRIVATE KEY-----", tokenUri: SA.token_uri } as const;
    expect(() => signServiceAccountJwt(credentials, 0)).toThrow(GcpAuthError);
    expect(() => signServiceAccountJwt(credentials, 0)).not.toThrow(/broken/);
  });
});

describe("token source", () => {
  it("trades the JWT at the token endpoint, caches the token, and refreshes it near expiry", async () => {
    let clock = 1_700_000_000_000;
    const seen: Seen[] = [];
    const source = gcpTokenSource(parseGcpCredentials(JSON.stringify(SA), "f"), { fetch: tokenServer(seen, n => json({ access_token: `ya29.token-${n}`, expires_in: 3600, token_type: "Bearer" })), now: () => clock });
    const [a, b] = await Promise.all([source.token(), source.token()]);
    expect([a, b]).toEqual(["ya29.token-1", "ya29.token-1"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(SA.token_uri);
    expect(seen[0]!.init.redirect).toBe("manual");
    const form = new URLSearchParams(String(seen[0]!.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(form.get("assertion")?.split(".")).toHaveLength(3);
    clock += 50 * 60_000;
    expect(await source.token()).toBe("ya29.token-1");
    clock += 6 * 60_000; // inside the five-minute margin
    expect(await source.token()).toBe("ya29.token-2");
    source.invalidate();
    expect(await source.token()).toBe("ya29.token-3");
  });
  it("uses the refresh token for an authorized_user file", async () => {
    const seen: Seen[] = [];
    const source = gcpTokenSource(parseGcpCredentials(JSON.stringify(USER), "f"), { fetch: tokenServer(seen, () => json({ access_token: "ya29.user", expires_in: 3599 })) });
    expect(await source.token()).toBe("ya29.user");
    expect(seen[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(new URLSearchParams(String(seen[0]!.init.body)))).toEqual({ grant_type: "refresh_token", client_id: USER.client_id, client_secret: USER.client_secret, refresh_token: USER.refresh_token });
  });
  it("never puts a secret in an error", async () => {
    const credentials = parseGcpCredentials(JSON.stringify(USER), "f");
    const failing = async (answer: Response | Error) => {
      const fetchImpl = (async () => { if (answer instanceof Error) throw answer; return answer; }) as unknown as typeof fetch;
      try { await gcpTokenSource(credentials, { fetch: fetchImpl }).token(); return ""; } catch (error) { return (error as Error).message; }
    };
    const errors = [
      await failing(json({ error: "invalid_grant", error_description: `bad ${USER.refresh_token} ${USER.client_secret}` }, 400)),
      await failing(new Error(`socket closed ${USER.refresh_token}`)),
      await failing(json({ token_type: "Bearer" })),
      await failing(new Response("", { status: 302, headers: { location: "https://evil.test" } })),
    ];
    expect(errors[0]).toBe("the Google token endpoint answered HTTP 400 (invalid_grant)");
    expect(errors[1]).toMatch(/cannot be reached/);
    expect(errors[2]).toMatch(/without an access token/);
    expect(errors[3]).toMatch(/redirect/);
    for (const message of errors) { expect(message).not.toContain(USER.refresh_token); expect(message).not.toContain(USER.client_secret); }
  });
  it("prefers a ready token from tokenEnv and never refreshes it", async () => {
    const source = gcpAuthFor({ tokenEnv: "VTOKEN" }, { VTOKEN: "ya29.ready" }, { fetch: (async () => { throw new Error("no network"); }) as unknown as typeof fetch });
    expect(await source.token()).toBe("ya29.ready");
    expect(() => gcpAuthFor({ tokenEnv: "VTOKEN" }, {}, { fetch: fetch })).toThrow(/VTOKEN is not set/);
  });
});
