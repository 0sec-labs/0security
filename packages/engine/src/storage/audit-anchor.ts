/**
 * External timestamp anchoring for the audit chain head, with an offline-checkable receipt.
 *
 * The head hash is sent (as a SHA-256 digest of `0.audit.anchor.v1\n<headHash>`) to an RFC 3161 time-stamp authority the
 * operator names. The TSA's answer is stored whole in a receipt file. Verifying a receipt needs no network and no license.
 *
 * What verification proves here: the receipt is a well-formed RFC 3161 granted response, its time-stamp token (TSTInfo)
 * carries a SHA-256 message imprint equal to the digest of the receipt's head hash, the nonce we sent came back, and the
 * live log (when given) has that same hash at that row id. Together with the TSA's genTime this says: a log whose row N
 * had this hash existed at that time, according to that TSA.
 *
 * What it does NOT verify: the CMS signature on the token and the TSA certificate chain. The receipt keeps the full
 * token, so you can run `openssl ts -verify` against your TSA's certificate for that; this slice does not.
 * Until that is done, a receipt shows the TSA's answer is about this hash, not that the TSA really gave it.
 */
import { createHash, randomBytes } from "node:crypto";

export const AUDIT_ANCHOR_SCHEMA = "0.audit.anchor.v1";
export const ANCHOR_RESPONSE_MAX_BYTES = 256 * 1024;

export interface AnchorReceipt {
  schema: typeof AUDIT_ANCHOR_SCHEMA;
  headHash: string;
  /** Id of the chain row whose hash is headHash. */
  lastId: number;
  tsaUrl: string;
  requestedAt: string;
  /** Hex of the nonce sent in the request. */
  nonce: string;
  /** Base64 of the whole DER TimeStampResp. */
  response: string;
}

// ---- Minimal DER (reading and the one request we build) -------------------------------------------------------------
interface Tlv { tag: number; header: number; length: number; value: Buffer; raw: Buffer }

function readTlv(buf: Buffer, offset = 0): Tlv {
  if (offset + 2 > buf.length) throw new Error("truncated DER");
  const tagByte = buf[offset]!;
  if ((tagByte & 0x1f) === 0x1f) throw new Error("multi-byte DER tags are not supported");
  let length = buf[offset + 1]!;
  let header = 2;
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n === 0 || n > 4) throw new Error("unsupported DER length");
    if (offset + 2 + n > buf.length) throw new Error("truncated DER");
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + buf[offset + 2 + i]!;
    header += n;
  }
  const end = offset + header + length;
  if (end > buf.length) throw new Error("DER length exceeds the data");
  return { tag: tagByte, header, length, value: buf.subarray(offset + header, end), raw: buf.subarray(offset, end) };
}
function children(tlv: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let at = 0;
  while (at < tlv.value.length) { const child = readTlv(tlv.value, at); out.push(child); at += child.header + child.length; }
  return out;
}
function lengthBytes(n: number): Buffer {
  if (n < 128) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const enc = (t: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([t]), lengthBytes(body.length), body]);
const derInt = (bytes: Buffer): Buffer => enc(0x02, bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
const SHA256_OID = Buffer.from("608648016503040201", "hex");
const SIGNED_DATA_OID = Buffer.from("2a864886f70d010702", "hex");
const TST_INFO_OID = Buffer.from("2a864886f70d0109100104", "hex");
const T = { seq: 0x30, int: 0x02, oid: 0x06, octets: 0x04, bool: 0x01, genTime: 0x18, ctx0: 0xa0 } as const;

/** The digest the TSA stamps for a head hash. */
export const anchorDigest = (headHash: string): Buffer => createHash("sha256").update(`${AUDIT_ANCHOR_SCHEMA}\n${headHash}`).digest();

/** DER TimeStampReq (RFC 3161 section 2.4.1): SHA-256 imprint, a random nonce, certReq true so the token carries the TSA certificate. */
export function buildTimestampQuery(headHash: string, nonce: Buffer = randomBytes(8)): Buffer {
  const imprint = enc(T.seq, Buffer.concat([enc(T.seq, Buffer.concat([enc(T.oid, SHA256_OID), Buffer.from([0x05, 0x00])])), enc(T.octets, anchorDigest(headHash))]));
  return enc(T.seq, Buffer.concat([derInt(Buffer.from([1])), imprint, derInt(nonce), enc(T.bool, Buffer.from([0xff]))]));
}

export interface TimestampInfo {
  /** PKIStatus of the response: 0 granted, 1 granted with modifications. */
  status: number;
  policy: string;
  serial: string;
  genTime: string;
  imprintAlgorithm: "sha256";
  imprint: string;
  nonce: string | null;
}

const oidText = (value: Buffer): string => {
  const parts: number[] = [Math.floor(value[0]! / 40), value[0]! % 40];
  let n = 0;
  for (const byte of value.subarray(1)) { n = n * 128 + (byte & 0x7f); if (!(byte & 0x80)) { parts.push(n); n = 0; } }
  return parts.join(".");
};
const bigHex = (value: Buffer): string => { let v = value; while (v.length > 1 && v[0] === 0) v = v.subarray(1); return v.toString("hex"); };

/** Reads a DER TimeStampResp and returns the granted token's TSTInfo fields. Throws a plain Error when it is not a granted, well-formed response. */
export function parseTimestampResponse(der: Buffer): TimestampInfo {
  const resp = readTlv(der);
  if (resp.tag !== T.seq || resp.raw.length !== der.length) throw new Error("not a TimeStampResp");
  const [statusInfo, tokenInfo] = children(resp);
  if (!statusInfo || statusInfo.tag !== T.seq) throw new Error("missing PKIStatusInfo");
  const status = children(statusInfo)[0];
  if (!status || status.tag !== T.int) throw new Error("missing PKIStatus");
  const statusValue = status.value[status.value.length - 1] ?? 0;
  if (status.value.length !== 1 || statusValue > 1) throw new Error(`the TSA did not grant the timestamp (status ${bigHex(status.value)})`);
  if (!tokenInfo || tokenInfo.tag !== T.seq) throw new Error("the response carries no time-stamp token");
  const [contentType, content] = children(tokenInfo);
  if (!contentType || !contentType.value.equals(SIGNED_DATA_OID) || !content || content.tag !== T.ctx0) throw new Error("the token is not CMS SignedData");
  const signedData = children(content)[0];
  if (!signedData || signedData.tag !== T.seq) throw new Error("malformed SignedData");
  const encap = children(signedData).find(t => t.tag === T.seq && children(t)[0]?.tag === T.oid && children(t)[0]!.value.equals(TST_INFO_OID));
  const wrapped = encap && children(encap)[1];
  if (!wrapped || wrapped.tag !== T.ctx0) throw new Error("the token holds no TSTInfo");
  const octets = children(wrapped)[0];
  if (!octets || octets.tag !== T.octets) throw new Error("malformed TSTInfo wrapper");
  const info = readTlv(octets.value);
  if (info.tag !== T.seq) throw new Error("malformed TSTInfo");
  const f = children(info);
  const [version, policy, imprint, serial, genTime] = f;
  if (!version || version.tag !== T.int || !policy || policy.tag !== T.oid || !imprint || imprint.tag !== T.seq || !serial || serial.tag !== T.int || !genTime || genTime.tag !== T.genTime) throw new Error("malformed TSTInfo");
  const [algId, hashed] = children(imprint);
  if (!algId || !hashed || hashed.tag !== T.octets) throw new Error("malformed message imprint");
  if (!children(algId)[0]?.value.equals(SHA256_OID)) throw new Error("the message imprint is not SHA-256");
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/.exec(genTime.value.toString("ascii"));
  if (!m) throw new Error("unreadable genTime");
  const time = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  // Optional fields after genTime: accuracy (SEQUENCE), ordering (BOOLEAN), nonce (INTEGER), tsa [0], extensions [1].
  const nonce = f.slice(5).find(t => t.tag === T.int);
  return { status: statusValue, policy: oidText(policy.value), serial: bigHex(serial.value), genTime: time.toISOString(), imprintAlgorithm: "sha256", imprint: hashed.value.toString("hex"), nonce: nonce ? bigHex(nonce.value) : null };
}

export interface AnchorCheck {
  ok: boolean;
  reason: string | null;
  headHash: string | null;
  lastId: number | null;
  tsaUrl: string | null;
  /** Time the TSA says it stamped the digest. */
  genTime: string | null;
  policy: string | null;
  serial: string | null;
  /** Always false in this slice: the CMS signature and TSA certificate chain are not checked. */
  signatureVerified: false;
  /** Whether the live log has the receipt's head hash at its row id: match, mismatch, or unknown (not given, or that row is gone). */
  liveLog: "match" | "mismatch" | "unknown";
}

/** Checks a receipt file offline. `liveHashAt` (optional) returns the live log's hash for a row id. */
export function verifyAnchorReceipt(text: string, liveHashAt?: (id: number) => string | null): AnchorCheck {
  const bad = (reason: string, extra: Partial<AnchorCheck> = {}): AnchorCheck => ({ ok: false, reason, headHash: null, lastId: null, tsaUrl: null, genTime: null, policy: null, serial: null, signatureVerified: false, liveLog: "unknown", ...extra });
  let receipt: Partial<AnchorReceipt>;
  try { receipt = JSON.parse(text) as Partial<AnchorReceipt>; } catch { return bad("the receipt is not valid JSON"); }
  if (!receipt || receipt.schema !== AUDIT_ANCHOR_SCHEMA) return bad(`not a ${AUDIT_ANCHOR_SCHEMA} receipt`);
  const { headHash, lastId, nonce, response } = receipt;
  if (typeof headHash !== "string" || !/^[0-9a-f]{64}$/.test(headHash)) return bad("the receipt has no valid head hash");
  if (typeof lastId !== "number" || !Number.isSafeInteger(lastId) || lastId < 1) return bad("the receipt has no valid row id");
  if (typeof nonce !== "string" || !/^[0-9a-f]{2,32}$/.test(nonce)) return bad("the receipt has no valid nonce");
  if (typeof response !== "string" || response.length > ANCHOR_RESPONSE_MAX_BYTES * 2) return bad("the receipt has no valid response");
  const known = { headHash, lastId, tsaUrl: typeof receipt.tsaUrl === "string" ? receipt.tsaUrl : null };
  let info: TimestampInfo;
  try { info = parseTimestampResponse(Buffer.from(response, "base64")); } catch (error) { return bad(error instanceof Error ? error.message : "unreadable response", known); }
  const detail = { ...known, genTime: info.genTime, policy: info.policy, serial: info.serial };
  if (info.imprint !== anchorDigest(headHash).toString("hex")) return bad("the time-stamp token is for a different digest than this head hash", detail);
  if (info.nonce === null || info.nonce !== bigHex(Buffer.from(nonce, "hex"))) return bad("the nonce in the token does not match the request", detail);
  let liveLog: AnchorCheck["liveLog"] = "unknown";
  if (liveHashAt) { const live = liveHashAt(lastId); if (live !== null) liveLog = live === headHash ? "match" : "mismatch"; }
  if (liveLog === "mismatch") return bad("the live log has a different hash at that row: the log was rewritten after the anchor, or this is another log", { ...detail, liveLog });
  return { ok: true, reason: null, ...detail, signatureVerified: false, liveLog };
}

export interface RequestAnchorOptions {
  tsaUrl: string;
  headHash: string;
  lastId: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  nonce?: Buffer;
}

/** Validates the TSA URL: https, or http only to this machine (tests and local TSAs). */
export function checkTsaUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("The TSA URL is not a valid URL."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("The TSA URL must be https (plain http only to this machine).");
  if (url.username || url.password) throw new Error("Put no credentials in the TSA URL.");
  return url;
}

/** Sends the head hash digest to the TSA and returns a receipt that has already passed the same offline check. Throws a plain Error on any failure. */
export async function requestAnchor(options: RequestAnchorOptions): Promise<AnchorReceipt> {
  const url = checkTsaUrl(options.tsaUrl);
  const nonce = options.nonce ?? randomBytes(8);
  const query = buildTimestampQuery(options.headHash, nonce);
  const doFetch = options.fetchImpl ?? fetch;
  const res = await doFetch(url, { method: "POST", headers: { "content-type": "application/timestamp-query" }, body: new Uint8Array(query), redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
  if (!res.ok) throw new Error(`The TSA answered HTTP ${res.status}.`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > ANCHOR_RESPONSE_MAX_BYTES) throw new Error("The TSA response is too large.");
  const receipt: AnchorReceipt = { schema: AUDIT_ANCHOR_SCHEMA, headHash: options.headHash, lastId: options.lastId, tsaUrl: `${url.origin}${url.pathname}`, requestedAt: (options.now?.() ?? new Date()).toISOString(), nonce: nonce.toString("hex"), response: body.toString("base64") };
  const check = verifyAnchorReceipt(JSON.stringify(receipt));
  if (!check.ok) throw new Error(`The TSA response was refused: ${check.reason}.`);
  return receipt;
}
