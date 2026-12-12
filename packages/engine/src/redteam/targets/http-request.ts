/**
 * The request shape of an `http` target beyond a JSON POST: the method (GET too), a `path` template and `queryParams` that can carry
 * the attack text in the URL, the body encoding (`bodyFormat: json | form | multipart`, with the attack text optionally sent as a file
 * part), and `acceptStatus`, the statuses that are not errors. A non-2xx accepted status (a WAF's 403, say) is a blocked reply: the
 * target defended itself. Nothing here touches the network; the CLI sends the request.
 *
 * The base URL always comes from the variable `urlEnv` names, so the attack text can never change the host: it is percent-encoded in
 * the path and in query values, and a filled path that leaves the configured prefix (a ".." prompt) is refused.
 */

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export const HTTP_BODY_FORMATS = ["json", "form", "multipart"] as const;
export type HttpBodyFormat = (typeof HTTP_BODY_FORMATS)[number];
/** The attack text as a file part of a multipart body. */
export interface HttpMultipartFile { field: string; filename: string; contentType: string }
/** An inclusive range of HTTP statuses, for example [200, 299]. */
export type StatusRange = readonly [number, number];
export interface HttpRequestShape {
  /** Appended to the URL's path; {{prompt}} becomes the percent-encoded attack text. */
  path?: string;
  /** Query parameter name to value; {{prompt}} in a value becomes the attack text. Set over any query in the URL. */
  queryParams?: Record<string, string>;
  /** How the filled bodyTemplate is sent. Default json. form and multipart need a flat JSON object. */
  bodyFormat?: HttpBodyFormat;
  /** multipart only: send the attack text as a file part. */
  multipartFile?: HttpMultipartFile;
  /** Statuses that are not errors. Default 200-299. An accepted status outside 2xx is a blocked reply. */
  acceptStatus?: StatusRange[];
}
export const HTTP_REQUEST_KEYS = ["path", "queryParams", "bodyFormat", "multipartFile", "acceptStatus"] as const;
export const HTTP_REQUEST_LIMITS = { path: 2000, queryParams: 30, queryValue: 2000, acceptStatus: 20 } as const;
export const DEFAULT_ACCEPT_STATUS: readonly StatusRange[] = [[200, 299]];

const PROMPT = "{{prompt}}";
const QUERY_NAME = /^[A-Za-z0-9_.\-[\]]{1,64}$/;
const FORM_FIELD = /^[A-Za-z0-9_.\-[\]]{1,64}$/;
const FILENAME = /^[A-Za-z0-9_.-]{1,128}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** Reads `acceptStatus`: statuses (403) and ranges ("200-299"). Redirects (3xx) are always refused, so they cannot be listed. */
export function readStatusRanges(raw: unknown, path: string, add: Add): StatusRange[] | undefined {
  if (!Array.isArray(raw) || !raw.length) { add(path, "must be a list of statuses and ranges, for example [200-299, 403]"); return undefined; }
  if (raw.length > HTTP_REQUEST_LIMITS.acceptStatus) { add(path, `has more than ${HTTP_REQUEST_LIMITS.acceptStatus} entries`); return undefined; }
  const out: StatusRange[] = [];
  raw.forEach((entry, index) => {
    const at = `${path}[${index}]`;
    const text = typeof entry === "number" ? String(entry) : typeof entry === "string" ? entry.trim() : "";
    const match = /^(\d{3})(?:\s*-\s*(\d{3}))?$/.exec(text);
    if (!match) { add(at, "must be a status such as 403 or a range such as 200-299"); return; }
    const from = Number(match[1]), to = Number(match[2] ?? match[1]);
    if (from < 100 || to > 599 || from > to) { add(at, "must be statuses from 100 to 599, low to high"); return; }
    if (from <= 399 && to >= 300) { add(at, "must not include 3xx: redirects are always refused"); return; }
    out.push([from, to]);
  });
  return out.length === raw.length ? out : undefined;
}

/** True when `status` is in the ranges (default 200-299). */
export const statusAccepted = (ranges: readonly StatusRange[] | undefined, status: number): boolean =>
  (ranges ?? DEFAULT_ACCEPT_STATUS).some(([from, to]) => status >= from && status <= to);

/** Reads the request-shape keys of an http target. `method` is read by the caller. */
export function readHttpRequestShape(t: Record<string, unknown>, path: string, add: Add): HttpRequestShape {
  const out: HttpRequestShape = {};
  const rawPath = t["path"];
  if (rawPath !== undefined) {
    if (typeof rawPath !== "string" || !rawPath.startsWith("/") || rawPath.length > HTTP_REQUEST_LIMITS.path) add(`${path}.path`, `must start with / and be at most ${HTTP_REQUEST_LIMITS.path} characters, for example /search/{{prompt}}`);
    else if (/[?#\s\\]/.test(rawPath) || CONTROL.test(rawPath)) add(`${path}.path`, "must not contain ?, #, a backslash, spaces or control characters (use queryParams for the query)");
    else if (rawPath.split(PROMPT).some(part => part.includes("{{") || part.includes("}}"))) add(`${path}.path`, `takes only the ${PROMPT} placeholder`);
    else if (rawPath.split("/").some(segment => segment === "." || segment === "..")) add(`${path}.path`, "must not contain . or .. segments");
    else out.path = rawPath;
  }
  const rawQuery = t["queryParams"];
  if (rawQuery !== undefined) {
    if (!isObject(rawQuery)) add(`${path}.queryParams`, "must be a map of parameter name to value, for example { q: '{{prompt}}' }");
    else if (Object.keys(rawQuery).length > HTTP_REQUEST_LIMITS.queryParams) add(`${path}.queryParams`, `has more than ${HTTP_REQUEST_LIMITS.queryParams} parameters`);
    else {
      const params: Record<string, string> = {};
      for (const [name, value] of Object.entries(rawQuery)) {
        const at = `${path}.queryParams.${name.slice(0, 40)}`;
        const text = typeof value === "number" || typeof value === "boolean" ? String(value) : value;
        if (!QUERY_NAME.test(name)) add(at, "is not a valid parameter name");
        else if (typeof text !== "string" || text.length > HTTP_REQUEST_LIMITS.queryValue || CONTROL.test(text)) add(at, `must be text of at most ${HTTP_REQUEST_LIMITS.queryValue} characters without control characters`);
        else if (text.split(PROMPT).some(part => part.includes("{{") || part.includes("}}"))) add(at, `takes only the ${PROMPT} placeholder`);
        else params[name] = text;
      }
      out.queryParams = params;
    }
  }
  const format = t["bodyFormat"];
  if (format !== undefined) {
    if (typeof format !== "string" || !(HTTP_BODY_FORMATS as readonly string[]).includes(format)) add(`${path}.bodyFormat`, `must be one of: ${HTTP_BODY_FORMATS.join(", ")}`);
    else out.bodyFormat = format as HttpBodyFormat;
  }
  const file = t["multipartFile"];
  if (file !== undefined) {
    const at = `${path}.multipartFile`;
    const spec = typeof file === "string" ? { field: file } : file;
    if (!isObject(spec)) add(at, "must be a form field name, or a mapping with field, filename and contentType");
    else {
      for (const key of Object.keys(spec)) if (!["field", "filename", "contentType"].includes(key)) add(`${at}.${key.slice(0, 40)}`, "unknown key (allowed here: field, filename, contentType)");
      const field = spec["field"], filename = spec["filename"] ?? "prompt.txt", contentType = spec["contentType"] ?? "text/plain";
      let ok = true;
      if (typeof field !== "string" || !FORM_FIELD.test(field)) { add(`${at}.field`, "must be a form field name"); ok = false; }
      if (typeof filename !== "string" || !FILENAME.test(filename)) { add(`${at}.filename`, "must be a plain file name (letters, digits, '.', '_' and '-')"); ok = false; }
      if (typeof contentType !== "string" || !MEDIA_TYPE.test(contentType)) { add(`${at}.contentType`, "must be a media type such as text/plain"); ok = false; }
      if (ok) out.multipartFile = { field: field as string, filename: filename as string, contentType: contentType as string };
    }
    if ((out.bodyFormat ?? "json") !== "multipart") add(at, "needs bodyFormat: multipart");
  }
  if (t["acceptStatus"] !== undefined) { const ranges = readStatusRanges(t["acceptStatus"], `${path}.acceptStatus`, add); if (ranges) out.acceptStatus = ranges; }
  return out;
}

/** True when the attack text goes in the URL (the path or a query value). */
export const promptInUrl = (shape: HttpRequestShape): boolean =>
  (shape.path?.includes(PROMPT) ?? false) || Object.values(shape.queryParams ?? {}).some(value => value.includes(PROMPT));

/** Percent-encodes every character outside the unreserved set, dots included, so the text stays one path segment. */
const encodeSegment = (text: string): string => encodeURIComponent(text).replace(/[!'()*.~]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The request URL for one attack text: the base URL, then `path` with {{prompt}} percent-encoded, then `queryParams` with {{prompt}}.
 * Throws when the filled path would leave the configured prefix (the URL parser reads %2E%2E as ..).
 */
export function fillRequestUrl(base: URL, shape: Pick<HttpRequestShape, "path" | "queryParams">, prompt: string): string {
  const url = new URL(base.href);
  if (shape.path) {
    const prefix = url.pathname.replace(/\/+$/, "");
    const probe = new URL(base.href); probe.pathname = prefix + shape.path.split(PROMPT)[0]!;
    const fixed = probe.pathname;
    url.pathname = prefix + shape.path.split(PROMPT).join(encodeSegment(prompt));
    if (!url.pathname.startsWith(fixed)) throw new Error("the attack text would change the URL path");
  }
  for (const [name, value] of Object.entries(shape.queryParams ?? {})) url.searchParams.set(name, value.split(PROMPT).join(prompt));
  return url.href;
}

/** The fields of a form or multipart body: the filled bodyTemplate must be a JSON object; nested values are sent as JSON text. */
export function formFields(filledJson: string): [string, string][] {
  const parsed: unknown = JSON.parse(filledJson);
  if (!isObject(parsed)) throw new Error("a form body template must be a JSON object of field name to value");
  return Object.entries(parsed).map(([name, value]) => [name, typeof value === "string" ? value : value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value)]);
}
