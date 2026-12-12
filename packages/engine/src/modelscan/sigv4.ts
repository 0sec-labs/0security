/**
 * AWS Signature Version 4 for plain GET requests, built on node:crypto so remote model sources need no AWS SDK.
 * Only what `scan-models s3://...` uses: header-based signing of a GET with an unsigned payload.
 */
import { createHash, createHmac } from "node:crypto";

export interface SigV4Credentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
export interface SigV4Request {
  method: string;
  url: URL;
  /** Headers to send and sign, lower-case names. `host`, `x-amz-date` and the session token are added. */
  headers?: Record<string, string>;
  region: string;
  service: string;
  /** SHA-256 of the body in hex, or UNSIGNED-PAYLOAD. Default: the hash of an empty body. */
  payloadHash?: string;
  /** Signing time. Default: now. */
  date?: Date;
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const hmac = (key: Buffer | string, text: string): Buffer => createHmac("sha256", key).update(text, "utf8").digest();
/** RFC 3986 encoding, as SigV4 wants it (encodeURIComponent leaves !'()* alone). */
export const uriEncode = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** Signed headers for the request: the input headers plus host, x-amz-date, x-amz-security-token and authorization. */
export function signV4(request: SigV4Request, credentials: SigV4Credentials): Record<string, string> {
  const stamp = (request.date ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = stamp.slice(0, 8);
  const headers: Record<string, string> = { ...Object.fromEntries(Object.entries(request.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])), host: request.url.host, "x-amz-date": stamp };
  if (credentials.sessionToken) headers["x-amz-security-token"] = credentials.sessionToken;
  const payloadHash = request.payloadHash ?? EMPTY_SHA256;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map(name => `${name}:${headers[name]!.trim().replace(/\s+/g, " ")}\n`).join("");
  // The path is already percent-encoded by URL; S3 signs it as sent (no second encoding).
  const query = [...request.url.searchParams.entries()].map(([key, value]) => [uriEncode(key), uriEncode(value)] as const)
    .sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0).map(([key, value]) => `${key}=${value}`).join("&");
  const canonical = [request.method.toUpperCase(), request.url.pathname || "/", query, canonicalHeaders, names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${request.region}/${request.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), request.region), request.service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}
