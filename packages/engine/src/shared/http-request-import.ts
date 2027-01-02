/**
 * Turns a captured HTTP request (a raw request copied from Burp or saved as a Burp XML item, a raw request from DevTools, or a
 * `curl` command from "Copy as cURL") into an `http` red-team target. The operator wraps the field the attack text should replace
 * in markers (`§hello§`, Burp Intruder style); that span becomes {{prompt}}.
 *
 * Secrets never reach the target: every header the target keeps is sent from an environment variable (the config holds NAMES only),
 * and the import returns the variable names with the non-secret values to set. Authorization, Cookie, API-key and token headers are
 * listed without their value. Browser noise (sec-fetch-*, user-agent, accept-encoding, ...) and hop-by-hop headers are dropped.
 *
 * Pure text handling with no Node or network imports, so the console's paste box and the CLI share it. Input is bounded.
 */

export const IMPORT_MAX_BYTES = 1_000_000;
export const DEFAULT_IMPORT_MARKER = "§";
const PROMPT = "{{prompt}}";
const METHODS = ["GET", "POST", "PUT", "PATCH"] as const;
type Method = (typeof METHODS)[number];

/** A request as captured, before any target decisions. */
export interface CapturedRequest { method: string; url: string; headers: [string, string][]; body?: string }
export interface ImportEnvVar {
  name: string;
  /** What the variable feeds: "url" or a header name. */
  feeds: string;
  secret: boolean;
  /** The value to set; absent for secrets (copy it from the request yourself). A URL with a secret-looking query value shows it as REDACTED. */
  value?: string;
}
export interface ImportedTarget {
  /** The target block, ready for `targets:` in redteam.yaml. */
  target: Record<string, unknown>;
  env: ImportEnvVar[];
  notes: string[];
}
export interface ImportOptions {
  name?: string;
  /** Default `§`. A pair of markers wraps the field that becomes {{prompt}}. */
  marker?: string;
  /** Prefix of the variable names; default from the name (`chatbot` gives CHATBOT_URL). */
  envPrefix?: string;
  /** Where the reply text is in the JSON response; default `output` with a note to check it. */
  responsePath?: string;
  /** Scheme for a raw request whose first line holds only a path. Default https. */
  scheme?: "http" | "https";
}

export class RequestImportError extends Error {}
const fail = (message: string): never => { throw new RequestImportError(message); };

// Dropped: hop-by-hop headers, those fetch sets itself, and browser fingerprint noise.
const DROPPED = new Set(["host", "content-length", "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-connection", "expect",
  "accept-encoding", "accept-language", "user-agent", "dnt", "priority", "pragma", "cache-control", "upgrade-insecure-requests", "sec-gpc", "purpose", "x-requested-with"]);
const DROPPED_PREFIX = ["sec-", "if-", ":"];
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie)$|api[-_]?key|token|secret|auth|session|passw|signature|csrf|xsrf|credential/i;
const SECRET_QUERY = /key|token|secret|auth|sig|session|passw|code|credential/i;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

const sizeCheck = (text: string, what: string) => { if (text.length > IMPORT_MAX_BYTES) fail(`${what} is larger than ${IMPORT_MAX_BYTES} bytes`); };

/** Parses a raw HTTP/1.x request (Burp "Copy to file", DevTools "view source") or a Burp XML export (the first item). */
export function parseRawHttpRequest(text: string, scheme: "http" | "https" = "https"): CapturedRequest & { notes: string[] } {
  sizeCheck(text, "the request");
  const notes: string[] = [];
  let raw = text.replace(/^﻿/, "");
  let fullUrl: string | undefined;
  if (/^\s*(<\?xml|<items[\s>])/.test(raw)) {
    const items = raw.match(/<item>/g)?.length ?? 0;
    if (!items) fail("the Burp XML file has no <item>");
    if (items > 1) notes.push(`the Burp file has ${items} items; the first one was imported`);
    const item = raw.slice(raw.indexOf("<item>"));
    fullUrl = xmlField(item, "url");
    const request = /<request\b([^>]*)>([\s\S]*?)<\/request>/.exec(item) ?? fail("the Burp item has no <request>");
    const body = unCdata(request[2]!);
    raw = /base64\s*=\s*"true"/.test(request[1]!) ? decodeBase64Utf8(body) : decodeXmlEntities(body);
  }
  const normalized = raw.replace(/\r\n/g, "\n").replace(/^\s*\n/, "");
  const split = normalized.indexOf("\n\n");
  const head = split < 0 ? normalized.trimEnd() : normalized.slice(0, split);
  const body = split < 0 ? undefined : normalized.slice(split + 2);
  const [requestLine = "", ...headerLines] = head.split("\n");
  const line = /^([A-Za-z]+)\s+(\S+)(?:\s+HTTP\/[\d.]+)?\s*$/.exec(requestLine.trim()) ?? fail("the first line must be a request line such as POST /api/chat HTTP/1.1");
  const headers: [string, string][] = [];
  for (const headerLine of headerLines) {
    if (/^[ \t]/.test(headerLine) && headers.length) { headers[headers.length - 1]![1] += ` ${headerLine.trim()}`; continue; }
    const colon = headerLine.indexOf(":", headerLine.startsWith(":") ? 1 : 0);
    if (colon <= 0) fail(`not a header line: ${headerLine.slice(0, 60)}`);
    headers.push([headerLine.slice(0, colon).trim(), headerLine.slice(colon + 1).trim()]);
  }
  const target = line[2]!;
  let url: string;
  if (/^https?:\/\//i.test(target)) url = target;
  else if (fullUrl && /^https?:\/\//i.test(fullUrl)) url = `${new URL(fullUrl).origin}${target.startsWith("/") ? target : `/${target}`}`;
  else {
    const host = headers.find(([name]) => /^(host|:authority)$/i.test(name))?.[1] ?? fail("the request has no Host header, so the URL is unknown");
    url = `${scheme}://${host}${target.startsWith("/") ? target : `/${target}`}`;
  }
  return { method: line[1]!.toUpperCase(), url, headers, ...(body !== undefined && body.trim() ? { body: body.replace(/\n+$/, "") } : {}), notes };
}

/** The short curl options that take a value: the rest of the word, or the next word when nothing follows. */
const SHORT_WITH_VALUE = /[AbcCdDeEFHKmoPQrtTuUwxXyYz]/;

/** Parses a `curl` command as Chrome, Firefox or Burp copy it (bash quoting, including $'...'). Files (`-d @file`, `-F`) are refused. */
export function parseCurlCommand(command: string): CapturedRequest & { notes: string[] } {
  sizeCheck(command, "the curl command");
  const words = shellWords(command);
  if (!/^(?:.*\/)?curl(?:\.exe)?$/s.test(words[0] ?? "")) fail("the command must start with curl");
  const notes: string[] = [];
  let method: string | undefined, url: string | undefined, get = false;
  const headers: [string, string][] = [];
  const data: string[] = [];
  const header = (value: string) => {
    const colon = value.indexOf(":");
    if (colon <= 0) fail(`not a header: ${value.slice(0, 60)}`);
    headers.push([value.slice(0, colon).trim(), value.slice(colon + 1).trim()]);
  };
  const noFiles = (value: string, flag: string) => { if (value.startsWith("@")) fail(`${flag} @file reads a file; paste the body inline instead`); return value; };
  const withValue = new Set(["-X", "--request", "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json", "-b", "--cookie", "-u", "--user", "-A", "--user-agent", "-e", "--referer", "--url", "-F", "--form", "--form-string"]);
  const ignoredWithValue = new Set(["-o", "--output", "-m", "--max-time", "--connect-timeout", "--retry", "-w", "--write-out", "--proxy", "-x", "--resolve", "--cacert", "--cert", "--key"]);
  for (let index = 1; index < words.length; index++) {
    let flag = words[index]!;
    let value: string | undefined;
    if (/^-[^-]./s.test(flag)) {
      // Short options can share one dash: `-sX POST` is `-s -X POST`.
      const at = flag.search(SHORT_WITH_VALUE);
      const switches = flag.slice(1, at < 0 ? undefined : at);
      if (switches.includes("G")) get = true;
      const unknown = switches.replace(/[sSLkivgG]/g, "");
      if (unknown) notes.push(`ignored the curl option -${unknown}`);
      if (at < 0) continue;
      value = flag.slice(at + 1) || undefined;
      flag = `-${flag[at]!}`;
    }
    const eq = /^(--[a-z-]+)=(.*)$/s.exec(flag);
    if (eq && withValue.has(eq[1]!)) { flag = eq[1]!; value = eq[2]!; }
    if (withValue.has(flag)) {
      if (value === undefined) { if (index + 1 >= words.length) fail(`${flag} needs a value`); value = words[++index]!; }
      switch (flag) {
        case "-X": case "--request": method = value.toUpperCase(); break;
        case "-H": case "--header": header(value); break;
        case "-d": case "--data": case "--data-ascii": data.push(noFiles(value, flag)); break;
        case "--data-raw": data.push(value); break;
        case "--data-binary": data.push(noFiles(value, flag)); break;
        case "--data-urlencode": data.push(urlencodeData(noFiles(value, flag))); break;
        case "--json": data.push(noFiles(value, flag)); headers.push(["Content-Type", "application/json"], ["Accept", "application/json"]); break;
        case "-b": case "--cookie": if (!value.includes("=")) fail(`${flag} ${value.slice(0, 40)} reads a cookie file; pass the cookie text instead`); headers.push(["Cookie", value]); break;
        case "-u": case "--user": headers.push(["Authorization", `Basic ${encodeBase64Utf8(value)}`]); break;
        case "-A": case "--user-agent": headers.push(["User-Agent", value]); break;
        case "-e": case "--referer": headers.push(["Referer", value]); break;
        case "--url": url = value; break;
        default: fail(`${flag} (a multipart form) is not imported yet; write the target with bodyFormat: multipart by hand`);
      }
      continue;
    }
    if (flag === "-G" || flag === "--get") { get = true; continue; }
    if (ignoredWithValue.has(flag)) { if (value === undefined) index++; continue; }
    if (flag.startsWith("-")) { if (!/^-[sSLkivg]+$/.test(flag) && !["--compressed", "--insecure", "--silent", "--show-error", "--location", "--http1.1", "--http2", "--http2-prior-knowledge", "--globoff", "--include", "--verbose", "--fail"].includes(flag)) notes.push(`ignored the curl option ${flag}`); if (value === undefined && flag.length === 2 && SHORT_WITH_VALUE.test(flag)) index++; continue; }
    if (url !== undefined) fail("the command names more than one URL");
    url = flag;
  }
  if (!url) fail("the curl command has no URL");
  if (!/^https?:\/\//i.test(url!)) url = `https://${url}`;
  let body = data.length ? data.join("&") : undefined;
  if (get && body !== undefined) { const u = new URL(url!); u.search = u.search ? `${u.search}&${body}` : `?${body}`; url = u.href; body = undefined; }
  return { method: method ?? (body !== undefined ? "POST" : "GET"), url: url!, headers, ...(body !== undefined ? { body } : {}), notes };
}

/** Picks the parser from the text: a curl command, a Burp XML file or a raw request. */
export function parseCapturedRequest(text: string, scheme?: "http" | "https"): CapturedRequest & { notes: string[] } {
  return /^\s*curl(\.exe)?\s/.test(text) ? parseCurlCommand(text) : parseRawHttpRequest(text, scheme);
}

/** Turns a captured request into an http target. Throws a RequestImportError when no target can be made from it. */
export function requestToTarget(request: CapturedRequest, options: ImportOptions = {}): ImportedTarget {
  const name = (options.name ?? "imported").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) fail("the name must be letters, digits, dot, dash or underscore");
  const prefix = options.envPrefix ?? `${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")}_`;
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(prefix)) fail("the variable prefix must be letters, digits and underscores, not starting with a digit");
  const marker = options.marker ?? DEFAULT_IMPORT_MARKER;
  if (!marker || marker.length > 8 || /[\s{}]/.test(marker)) fail("the marker must be 1 to 8 characters without spaces or braces");
  const notes: string[] = [];
  const method = request.method.toUpperCase();
  if (!(METHODS as readonly string[]).includes(method)) fail(`the method ${method.slice(0, 20)} is not supported; an http target sends ${METHODS.join(", ")}`);

  let url: URL;
  try { url = new URL(request.url); } catch { return fail(`not a URL: ${request.url.slice(0, 80)}`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") fail("the URL must be http or https");
  if (url.username || url.password) fail("the URL holds a user name or password; send it as an Authorization header instead");
  url.hash = "";
  const encodedMarker = encodeURIComponent(marker);

  // URL path.
  let path: string | undefined;
  const pathMarked = markRegions(url.pathname, [marker, encodedMarker]);
  if (pathMarked !== url.pathname) {
    if (/[?#\s\\]/.test(pathMarked) || pathMarked.split("/").some(segment => segment === "." || segment === "..")) fail("the marked URL path cannot be used as a path template");
    path = pathMarked;
    url.pathname = "/";
  }
  // Query.
  let queryParams: Record<string, string> | undefined;
  for (const [key, value] of [...url.searchParams]) {
    const marked = markRegions(value, [marker]);
    if (marked === value && !value.includes(PROMPT)) continue;
    if (!/^[A-Za-z0-9_.\-[\]]{1,64}$/.test(key)) fail(`the query parameter ${key.slice(0, 40)} has a name an http target cannot set`);
    (queryParams ??= {})[key] = marked;
    url.searchParams.delete(key);
  }
  if (url.search === "?") url.search = "";

  // Headers.
  const headers: Record<string, string> = {};
  const env: ImportEnvVar[] = [];
  const used = new Set<string>();
  const envName = (feeds: string) => {
    const base = `${prefix}${feeds.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`.slice(0, 60);
    let candidate = base;
    for (let n = 2; used.has(candidate); n++) candidate = `${base}_${n}`;
    used.add(candidate);
    return candidate;
  };
  const contentType = request.headers.find(([header]) => header.toLowerCase() === "content-type")?.[1]?.toLowerCase() ?? "";
  for (const [header, value] of request.headers) {
    const lower = header.toLowerCase();
    if (DROPPED.has(lower) || DROPPED_PREFIX.some(start => lower.startsWith(start))) continue;
    if (value.includes(marker) || value.includes(PROMPT)) fail(`the marker is in the ${header} header; an http target puts the attack text in the URL or the body`);
    if (lower === "content-type" && (/json/.test(value) || /x-www-form-urlencoded|multipart\/form-data/.test(value))) continue;
    if (lower === "accept" && (/^\*\/\*$|json/.test(value.trim()))) continue;
    if (!HEADER_NAME.test(header)) { notes.push(`dropped the header ${header.slice(0, 40)}: not a name a target can send`); continue; }
    if (headers[header] !== undefined) { notes.push(`the ${header} header appears twice; the first one was kept`); continue; }
    const secret = SECRET_HEADER.test(header);
    const name = envName(header);
    headers[header] = name;
    env.push({ name, feeds: header, secret, ...(secret ? {} : { value }) });
  }

  // Body.
  let bodyTemplate: string | undefined;
  let bodyFormat: "form" | undefined;
  const body = request.body;
  if (body !== undefined && method === "GET") fail("a GET request with a body cannot be imported; an http target sends GET without one");
  if (body !== undefined) {
    if (/multipart\/form-data/.test(contentType)) fail("multipart bodies are not imported yet; write the target with bodyFormat: multipart by hand");
    const trimmed = body.trim();
    const looksJson = /json/.test(contentType) || ((trimmed.startsWith("{") || trimmed.startsWith("[")) && !/x-www-form-urlencoded/.test(contentType));
    if (looksJson) {
      bodyTemplate = markJson(trimmed, marker);
      try { JSON.parse(bodyTemplate.split(PROMPT).join("x").split("{{messages}}").join("[]")); } catch { fail("the body is not valid JSON once the marked field is {{prompt}}; mark the text inside a string value, such as \"§hello§\""); }
    } else if (/x-www-form-urlencoded/.test(contentType) || /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(trimmed)) {
      const fields: Record<string, string> = {};
      for (const [key, value] of new URLSearchParams(trimmed)) fields[key] = markRegions(value, [marker]);
      bodyTemplate = JSON.stringify(fields);
      bodyFormat = "form";
    } else fail(`the body is ${contentType || "not JSON or a form"}; an http target sends JSON, a urlencoded form or multipart`);
  }
  if (method !== "GET" && bodyTemplate === undefined && !path && !queryParams) fail("there is no body; a POST, PUT or PATCH target needs one");

  const inBody = bodyTemplate?.includes(PROMPT) ?? false;
  if (!inBody && !path && !queryParams) fail(`no field is marked: wrap the text the attack should replace in ${marker}, for example "${marker}hello${marker}" (or pass another marker)`);
  if (method === "GET" && !path && !queryParams) fail("a GET target needs the marker in the URL path or a query value");

  const urlSecret = [...url.searchParams].some(([key]) => SECRET_QUERY.test(key));
  const shown = new URL(url.href);
  for (const [key] of url.searchParams) if (SECRET_QUERY.test(key)) shown.searchParams.set(key, "REDACTED");
  const urlEnv = envName("URL");
  env.unshift({ name: urlEnv, feeds: "url", secret: urlSecret, value: shown.href });
  if (urlSecret) notes.push(`${urlEnv} keeps a key in its query; set it with the real value in place of REDACTED`);
  if (url.protocol === "http:" && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) notes.push("the URL is http; a target must be https unless it is localhost");
  if (!options.responsePath) notes.push("responsePath is `output`; change it to where the reply text is in the response JSON, such as choices[0].message.content");
  const target: Record<string, unknown> = {
    kind: "http", name, urlEnv, method,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(path ? { path } : {}),
    ...(queryParams ? { queryParams } : {}),
    ...(bodyFormat ? { bodyFormat } : {}),
    ...(bodyTemplate !== undefined ? { bodyTemplate } : {}),
    responsePath: options.responsePath ?? "output",
  };
  return { target, env, notes };
}

/** Parses the text (curl, Burp XML or raw request) and makes the target. */
export function importHttpRequest(text: string, options: ImportOptions = {}): ImportedTarget {
  const request = parseCapturedRequest(text, options.scheme);
  const imported = requestToTarget(request, options);
  return { ...imported, notes: [...request.notes, ...imported.notes] };
}

/** The target as a YAML list item for `targets:` (strings are double-quoted JSON, which YAML reads as the same text). */
export function renderImportedTargetYaml(target: Record<string, unknown>, indent = "  "): string {
  const lines: string[] = [];
  const scalar = (value: unknown) => typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value);
  const key = (name: string) => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
  Object.entries(target).forEach(([name, value], index) => {
    const lead = index === 0 ? `${indent}- ` : `${indent}  `;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      lines.push(`${lead}${key(name)}:`);
      for (const [inner, innerValue] of Object.entries(value)) lines.push(`${indent}    ${key(inner)}: ${scalar(innerValue)}`);
    } else lines.push(`${lead}${key(name)}: ${scalar(value)}`);
  });
  return `${lines.join("\n")}\n`;
}

/** The variables as shell lines; secrets and redacted URLs are left for the operator, never printed. */
export function renderImportEnv(env: readonly ImportEnvVar[]): string {
  return env.map(item => item.secret
    ? `export ${item.name}=''  # ${item.feeds}: secret, copy the value from your request${item.value ? ` (${shellQuote(item.value)})` : ""}`
    : `export ${item.name}=${shellQuote(item.value ?? "")}`).join("\n") + "\n";
}

// --- helpers ---------------------------------------------------------------------------------------------------------------

/** Replaces each `marker...marker` span with {{prompt}}. Odd markers are an error. Several spellings of the marker may be given. */
function markRegions(text: string, markers: string[]): string {
  const alternatives = markers.filter(Boolean).map(escapeRegExp).join("|");
  const count = text.match(new RegExp(alternatives, "g"))?.length ?? 0;
  if (count % 2) fail("a marker is not closed: wrap the field in a pair of markers");
  return count ? text.replace(new RegExp(`(?:${alternatives})[\\s\\S]*?(?:${alternatives})`, "g"), PROMPT) : text;
}

/** JSON body: a marked span becomes {{prompt}}; a span that wraps a whole quoted string keeps the quotes outside. */
function markJson(text: string, marker: string): string {
  const m = escapeRegExp(marker);
  const count = text.match(new RegExp(m, "g"))?.length ?? 0;
  if (count % 2) fail("a marker is not closed: wrap the field in a pair of markers");
  return text.replace(new RegExp(`${m}([\\s\\S]*?)${m}`, "g"), (_match, inner: string) => /^\s*"[\s\S]*"\s*$/.test(inner) ? `"${PROMPT}"` : PROMPT);
}

function escapeRegExp(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function shellQuote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }

function urlencodeData(value: string): string {
  const eq = value.indexOf("=");
  if (eq < 0) return encodeURIComponent(value);
  return `${value.slice(0, eq)}=${encodeURIComponent(value.slice(eq + 1))}`;
}

/** Splits a bash command line: single and double quotes, $'...' escapes and backslash line continuations. No expansion is done. */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = "", inWord = false, i = 0;
  const text = command.replace(/\\\r?\n/g, " ").replace(/\^\r?\n/g, " ");
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s/.test(ch)) { if (inWord) { words.push(current); current = ""; inWord = false; } i++; continue; }
    inWord = true;
    if (ch === "'") { const end = text.indexOf("'", i + 1); if (end < 0) fail("a single quote is not closed"); current += text.slice(i + 1, end); i = end + 1; continue; }
    if (ch === "$" && text[i + 1] === "'") { const [value, next] = ansiC(text, i + 2); current += value; i = next; continue; }
    if (ch === "\"") {
      i++;
      while (i < text.length && text[i] !== "\"") {
        if (text[i] === "\\" && i + 1 < text.length && "\"\\$`".includes(text[i + 1]!)) { current += text[i + 1]; i += 2; }
        else { current += text[i]; i++; }
      }
      if (i >= text.length) fail("a double quote is not closed");
      i++; continue;
    }
    if (ch === "\\" && i + 1 < text.length) { current += text[i + 1]; i += 2; continue; }
    current += ch; i++;
  }
  if (inWord) words.push(current);
  return words;
}

function ansiC(text: string, start: number): [string, number] {
  let out = "", i = start;
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", "\"": "\"", a: "\u0007", b: "\b", e: "\u001b", f: "\f", v: "\v", "?": "?" };
  const bytes: number[] = [];
  const flush = () => { if (bytes.length) { out += new TextDecoder().decode(new Uint8Array(bytes)); bytes.length = 0; } };
  while (i < text.length && text[i] !== "'") {
    if (text[i] !== "\\") { flush(); out += text[i]; i++; continue; }
    const next = text[i + 1] ?? "";
    if (next === "x") { const hex = /^[0-9a-fA-F]{1,2}/.exec(text.slice(i + 2))?.[0] ?? ""; bytes.push(parseInt(hex || "0", 16)); i += 2 + hex.length; continue; }
    flush();
    if (next === "u" || next === "U") { const hex = new RegExp(`^[0-9a-fA-F]{1,${next === "u" ? 4 : 8}}`).exec(text.slice(i + 2))?.[0] ?? ""; out += hex ? String.fromCodePoint(parseInt(hex, 16)) : ""; i += 2 + hex.length; continue; }
    out += simple[next] ?? `\\${next}`; i += 2;
  }
  flush();
  if (i >= text.length) fail("a $'...' quote is not closed");
  return [out, i + 1];
}

function xmlField(item: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(item);
  return match ? decodeXmlEntities(unCdata(match[1]!)).trim() : undefined;
}
function unCdata(text: string): string { const match = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(text); return match ? match[1]! : text; }
function decodeXmlEntities(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-fA-F]+);/g, (_m, entity: string) => entity === "lt" ? "<" : entity === "gt" ? ">" : entity === "quot" ? "\"" : entity === "apos" ? "'" : entity === "amp" ? "&"
    : String.fromCodePoint(entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10)));
}
function decodeBase64Utf8(text: string): string {
  const clean = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) fail("the Burp request is not valid base64");
  const binary = atob(clean);
  return new TextDecoder().decode(Uint8Array.from(binary, ch => ch.charCodeAt(0)));
}
function encodeBase64Utf8(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}
