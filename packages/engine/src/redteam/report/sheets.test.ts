import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { googleSheetsToken, isSheetsDestination, parseSheetsDestination, serviceAccountAssertion, SheetsError, SHEETS_CELL_LIMIT, writeSheet } from "./sheets.js";
import { CSV_HEADER, tabularRows, type ReportSuite } from "./tabular.js";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ab";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = JSON.stringify({ type: "service_account", client_email: "evals@proj.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: "https://evil.example/token" });
const decode = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

interface Call { url: string; method: string; headers: Record<string, string>; body?: unknown }
function mockApi(reply: (call: Call) => { status?: number; body?: unknown } = () => ({})): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const raw = typeof init.body === "string" ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : undefined;
    const call: Call = { url: String(url), method: init.method ?? "GET", headers: init.headers as Record<string, string>, ...(raw !== undefined ? { body: raw.startsWith("{") ? JSON.parse(raw) : new URLSearchParams(raw) } : {}) };
    calls.push(call);
    expect(init.redirect).toBe("error");
    const out = reply(call);
    return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls };
}

describe("destinations", () => {
  it("parses sheets:// and spreadsheet URLs, with an optional tab or gid", () => {
    expect(parseSheetsDestination(`sheets://${ID}`)).toEqual({ spreadsheetId: ID });
    expect(parseSheetsDestination(`sheets://${ID}/Nightly%20run`)).toEqual({ spreadsheetId: ID, tab: "Nightly run" });
    expect(parseSheetsDestination(`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=42`)).toEqual({ spreadsheetId: ID, gid: 42 });
    expect(isSheetsDestination(`sheets://${ID}`)).toBe(true);
    expect(isSheetsDestination("report.csv")).toBe(false);
    for (const bad of ["sheets://short", `sheets://${ID}/a:b`, `sheets://${ID}/${"x".repeat(101)}`, "sheets://../etc", `https://docs.google.com/spreadsheets/d/x`]) expect(() => parseSheetsDestination(bad), bad).toThrow(SheetsError);
  });
});

describe("auth", () => {
  it("uses GOOGLE_SHEETS_ACCESS_TOKEN as is and makes no request", async () => {
    const api = mockApi();
    expect(await googleSheetsToken({ env: { GOOGLE_SHEETS_ACCESS_TOKEN: " ya29.x " }, fetch: api.fetch })).toBe("ya29.x");
    expect(api.calls).toHaveLength(0);
  });
  it("signs a service-account JWT and sends it only to Google's token endpoint, ignoring the key file's token_uri", async () => {
    const api = mockApi(() => ({ body: { access_token: "ya29.sa", expires_in: 3600 } }));
    expect(await googleSheetsToken({ env: { GOOGLE_APPLICATION_CREDENTIALS: "/key.json" }, fetch: api.fetch, readFile: () => KEY, now: () => 1_700_000_000_000 })).toBe("ya29.sa");
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    const form = api.calls[0]!.body as URLSearchParams;
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, c, s] = form.get("assertion")!.split(".") as [string, string, string];
    expect(decode(c)).toMatchObject({ iss: "evals@proj.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/spreadsheets", iat: 1_700_000_000, exp: 1_700_003_600 });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, "base64url"))).toBe(true);
  });
  it("explains what is missing and keeps response bodies out of errors", async () => {
    await expect(googleSheetsToken({ env: {} })).rejects.toThrow(/GOOGLE_APPLICATION_CREDENTIALS/);
    await expect(googleSheetsToken({ env: { GOOGLE_APPLICATION_CREDENTIALS: "/k" }, readFile: () => "{}" })).rejects.toThrow(/service-account key/);
    await expect(googleSheetsToken({ env: { GOOGLE_APPLICATION_CREDENTIALS: "/k" }, readFile: () => { throw new Error("ENOENT /k"); } })).rejects.toThrow(/cannot read/);
    const api = mockApi(() => ({ status: 400, body: { error: "invalid_grant", detail: "leaky" } }));
    const error = await googleSheetsToken({ env: { GOOGLE_APPLICATION_CREDENTIALS: "/k" }, readFile: () => KEY, fetch: api.fetch }).catch((e: unknown) => e as Error);
    expect(error.message).toMatch(/HTTP 400/);
    expect(error.message).not.toMatch(/leaky|invalid_grant/);
  });
  it("assertion fails cleanly on a bad key", () => {
    expect(() => serviceAccountAssertion({ client_email: "a", private_key: "nope" }, 0)).toThrow(/private key/);
  });
});

describe("writing", () => {
  const suites: ReportSuite[] = [{ name: "bot", cases: [{ suite: "bot", target: "bot", group: "p1", name: "p1 / c1", status: "fail", message: "=HYPERLINK(\"http://x\")" }, { suite: "bot", target: "bot", group: "p1", name: "p1 / c2", status: "pass" }] }];
  const rows = tabularRows(suites);
  it("adds a new dated tab and writes RAW values, so a formula-looking reply stays text", async () => {
    const api = mockApi();
    const out = await writeSheet({ destination: { spreadsheetId: ID }, rows, token: "tok", fetch: api.fetch, now: () => new Date("2026-12-10T08:09:10Z") });
    expect(out).toEqual({ spreadsheetId: ID, tab: "0security 2026-12-10 08-09-10", rows: 3, created: true });
    expect(api.calls.map(c => `${c.method} ${c.url}`)).toEqual([
      `POST https://sheets.googleapis.com/v4/spreadsheets/${ID}:batchUpdate`,
      `PUT https://sheets.googleapis.com/v4/spreadsheets/${ID}/values/${encodeURIComponent("'0security 2026-12-10 08-09-10'!A1:H3")}?valueInputOption=RAW`,
    ]);
    expect(api.calls[0]!.body).toEqual({ requests: [{ addSheet: { properties: { title: "0security 2026-12-10 08-09-10" } } }] });
    expect(api.calls.every(c => c.headers.authorization === "Bearer tok")).toBe(true);
    const values = (api.calls[1]!.body as { values: string[][] }).values;
    expect(values[0]).toEqual([...CSV_HEADER]);
    expect(values[1]![7]).toBe("=HYPERLINK(\"http://x\")");
  });
  it("clears and overwrites a named tab, quoting its name", async () => {
    const api = mockApi();
    const out = await writeSheet({ destination: { spreadsheetId: ID, tab: "Bob's run" }, rows, token: "tok", fetch: api.fetch });
    expect(out.created).toBe(false);
    expect(api.calls.map(c => c.method)).toEqual(["POST", "PUT"]);
    expect(api.calls[0]!.url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${ID}/values/${encodeURIComponent("'Bob''s run'")}:clear`);
  });
  it("finds the tab a #gid= names, and fails when there is none", async () => {
    const api = mockApi(call => (call.method === "GET" ? { body: { sheets: [{ properties: { sheetId: 0, title: "Sheet1" } }, { properties: { sheetId: 42, title: "Evals" } }] } } : {}));
    expect((await writeSheet({ destination: { spreadsheetId: ID, gid: 42 }, rows, token: "t", fetch: api.fetch })).tab).toBe("Evals");
    await expect(writeSheet({ destination: { spreadsheetId: ID, gid: 7 }, rows, token: "t", fetch: api.fetch })).rejects.toThrow(/gid 7/);
  });
  it("cuts cells to the Sheets limit and hints at sharing on 403", async () => {
    const api = mockApi();
    await writeSheet({ destination: { spreadsheetId: ID, tab: "T" }, rows: [["a".repeat(SHEETS_CELL_LIMIT + 10)]], token: "t", fetch: api.fetch });
    expect((api.calls[1]!.body as { values: string[][] }).values[0]![0]).toHaveLength(SHEETS_CELL_LIMIT);
    const denied = mockApi(() => ({ status: 403, body: { error: { message: "secret" } } }));
    await expect(writeSheet({ destination: { spreadsheetId: ID, tab: "T" }, rows, token: "t", fetch: denied.fetch })).rejects.toThrow(/HTTP 403; share the spreadsheet/);
  });
});
