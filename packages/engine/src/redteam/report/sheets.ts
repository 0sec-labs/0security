/**
 * Opt-in Google Sheets export of a result table: `-o sheets://<spreadsheet id>[/<tab name>]` (or the spreadsheet's
 * https://docs.google.com/spreadsheets/d/<id>/... URL) writes the same rows as the CSV report into one tab. Nothing here runs unless the
 * operator names such a destination on the command line; there is no default spreadsheet and no other Google call.
 *
 * Credentials come from the environment: `GOOGLE_SHEETS_ACCESS_TOKEN` (a token you already have, for example from
 * `gcloud auth print-access-token`), or `GOOGLE_APPLICATION_CREDENTIALS`, the path of a service-account JSON key. The key signs one JWT
 * that is exchanged at oauth2.googleapis.com for a token with the `spreadsheets` scope; then sheets.googleapis.com gets at most three
 * requests (look up the tab named by a #gid=, add or clear the tab, write the values). Share the spreadsheet with the service account's
 * e-mail address. Values are written with valueInputOption=RAW, so a reply that starts with `=` stays text and never becomes a formula.
 * No redirect is followed; errors never include response bodies, tokens or key material.
 */
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const TIMEOUT_MS = 30_000;
const KEY_LIMIT = 64 * 1024;
/** Google Sheets holds at most 50,000 characters in a cell. */
export const SHEETS_CELL_LIMIT = 50_000;
export const SHEETS_ROW_LIMIT = 100_000;

export class SheetsError extends Error {}
const fail = (message: string): never => { throw new SheetsError(message); };

export interface SheetsDestination { spreadsheetId: string; tab?: string; gid?: number }

/** True for a `sheets://` destination or a docs.google.com spreadsheet URL. */
export const isSheetsDestination = (raw: string): boolean => /^sheets:\/\//i.test(raw) || /^https:\/\/docs\.google\.com\/spreadsheets\/d\//i.test(raw);

/** A tab title Sheets accepts: 1 to 100 characters, none of [ ] * ? / \ : and no control characters. */
function checkTab(tab: string): string {
  // eslint-disable-next-line no-control-regex
  if (!tab || tab.length > 100 || /[[\]*?/\\:\u0000-\u001f\u007f]/.test(tab)) return fail("sheets: the tab name must be 1 to 100 characters without [ ] * ? / \\ : or control characters");
  return tab;
}

/** sheets://<id>[/<tab>] or https://docs.google.com/spreadsheets/d/<id>/edit#gid=<n>. */
export function parseSheetsDestination(raw: string): SheetsDestination {
  const scheme = /^sheets:\/\/([A-Za-z0-9_-]+)(?:\/(.+))?$/i.exec(raw);
  const web = scheme ? undefined : /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/i.exec(raw);
  const id = scheme?.[1] ?? web?.[1];
  if (!id || id.length < 20 || id.length > 100) return fail("sheets: use sheets://<spreadsheet id>[/<tab name>] or the spreadsheet's https://docs.google.com/spreadsheets/d/<id> URL");
  if (scheme?.[2] !== undefined) {
    let tab: string;
    try { tab = decodeURIComponent(scheme[2]); } catch { return fail("sheets: the tab name is not valid percent-encoding"); }
    return { spreadsheetId: id, tab: checkTab(tab) };
  }
  const gid = web ? /[#&?]gid=(\d{1,12})\b/.exec(raw)?.[1] : undefined;
  return { spreadsheetId: id, ...(gid !== undefined ? { gid: Number(gid) } : {}) };
}

export interface SheetsAuthOptions {
  env: Readonly<NodeJS.ProcessEnv>;
  fetch?: typeof fetch;
  readFile?: (path: string) => string;
  now?: () => number;
}

const b64url = (data: Buffer | string): string => Buffer.from(data).toString("base64url");

/** The signed JWT a service account exchanges for an access token (RFC 7523). */
export function serviceAccountAssertion(key: { client_email: string; private_key: string }, nowMs: number): string {
  let privateKey: ReturnType<typeof createPrivateKey>;
  try { privateKey = createPrivateKey(key.private_key); } catch { return fail("sheets: the service-account key file has no readable private key"); }
  const now = Math.floor(nowMs / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: key.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))}`;
  return `${unsigned}.${b64url(sign("RSA-SHA256", Buffer.from(unsigned), privateKey))}`;
}

/** Returns an access token with the spreadsheets scope, from GOOGLE_SHEETS_ACCESS_TOKEN or a service-account key. */
export async function googleSheetsToken(options: SheetsAuthOptions): Promise<string> {
  const direct = options.env.GOOGLE_SHEETS_ACCESS_TOKEN?.trim();
  if (direct) return direct;
  const path = options.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (!path) return fail("sheets: writing to Google Sheets needs GOOGLE_SHEETS_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS (the path of a service-account JSON key)");
  let key: { type?: unknown; client_email?: unknown; private_key?: unknown };
  try {
    const text = (options.readFile ?? ((file: string) => readFileSync(file, "utf8")))(path);
    if (text.length > KEY_LIMIT) return fail(`sheets: GOOGLE_APPLICATION_CREDENTIALS is larger than ${KEY_LIMIT} bytes`);
    key = JSON.parse(text) as typeof key;
  } catch (error) {
    if (error instanceof SheetsError) throw error;
    return fail("sheets: cannot read GOOGLE_APPLICATION_CREDENTIALS as a JSON key file");
  }
  if (key.type !== "service_account" || typeof key.client_email !== "string" || typeof key.private_key !== "string") return fail("sheets: GOOGLE_APPLICATION_CREDENTIALS must be a service-account key (type service_account with client_email and private_key)");
  // The key file's own token_uri is ignored: the signed assertion only ever goes to Google's token endpoint.
  const assertion = serviceAccountAssertion({ client_email: key.client_email, private_key: key.private_key }, (options.now ?? Date.now)());
  const body = await call(options.fetch, TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }) }, "the token request") as { access_token?: unknown };
  if (typeof body.access_token !== "string" || !body.access_token) return fail("sheets: the token response had no access token");
  return body.access_token;
}

async function call(fetchImpl: typeof fetch | undefined, url: string, init: RequestInit, what: string): Promise<unknown> {
  let response: Response;
  try { response = await (fetchImpl ?? fetch)(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) }); }
  catch { return fail(`sheets: ${what} failed (network error or timeout)`); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const hint = response.status === 403 || response.status === 404 ? "; share the spreadsheet with the service account's e-mail address as an editor and check the id" : "";
    return fail(`sheets: ${what} failed with HTTP ${response.status}${hint}`);
  }
  try { return await response.json(); } catch { return {}; }
}

const columnLetter = (n: number): string => { let out = ""; for (let c = n; c > 0; c = Math.floor((c - 1) / 26)) out = String.fromCharCode(65 + ((c - 1) % 26)) + out; return out; };
// eslint-disable-next-line no-control-regex
const cell = (value: string): string => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, SHEETS_CELL_LIMIT);

export interface WriteSheetOptions { destination: SheetsDestination; rows: readonly (readonly string[])[]; token: string; fetch?: typeof fetch; now?: () => Date }
export interface WriteSheetResult { spreadsheetId: string; tab: string; rows: number; created: boolean }

/**
 * Writes the rows into one tab. A named tab (or the one a #gid= picks) is cleared and overwritten; without one, a new tab
 * `0security <date time>` is added, so earlier exports are kept.
 */
export async function writeSheet(options: WriteSheetOptions): Promise<WriteSheetResult> {
  const { destination, token } = options;
  if (options.rows.length > SHEETS_ROW_LIMIT) return fail(`sheets: more than ${SHEETS_ROW_LIMIT} rows`);
  const base = `${SHEETS_API}/${encodeURIComponent(destination.spreadsheetId)}`;
  const auth = { authorization: `Bearer ${token}` };
  const json = { ...auth, "content-type": "application/json" };
  let tab = destination.tab; let created = false;
  if (tab === undefined && destination.gid !== undefined) {
    const meta = await call(options.fetch, `${base}?fields=sheets.properties(sheetId,title)`, { method: "GET", headers: auth }, "reading the spreadsheet") as { sheets?: { properties?: { sheetId?: unknown; title?: unknown } }[] };
    const title = meta.sheets?.find(s => s.properties?.sheetId === destination.gid)?.properties?.title;
    if (typeof title !== "string") return fail(`sheets: the spreadsheet has no tab with gid ${destination.gid}`);
    tab = title;
  }
  if (tab === undefined) {
    tab = `0security ${(options.now ?? (() => new Date()))().toISOString().slice(0, 19).replace("T", " ").replace(/:/g, "-")}`;
    await call(options.fetch, `${base}:batchUpdate`, { method: "POST", headers: json, body: JSON.stringify({ requests: [{ addSheet: { properties: { title: tab } } }] }) }, "adding a tab");
    created = true;
  }
  const quoted = `'${tab.replace(/'/g, "''")}'`;
  if (!created) await call(options.fetch, `${base}/values/${encodeURIComponent(quoted)}:clear`, { method: "POST", headers: json, body: "{}" }, "clearing the tab");
  const width = Math.max(1, ...options.rows.map(row => row.length));
  const range = `${quoted}!A1:${columnLetter(width)}${Math.max(1, options.rows.length)}`;
  await call(options.fetch, `${base}/values/${encodeURIComponent(range)}?valueInputOption=RAW`, { method: "PUT", headers: json, body: JSON.stringify({ range, majorDimension: "ROWS", values: options.rows.map(row => row.map(cell)) }) }, "writing the values");
  return { spreadsheetId: destination.spreadsheetId, tab, rows: options.rows.length, created };
}
