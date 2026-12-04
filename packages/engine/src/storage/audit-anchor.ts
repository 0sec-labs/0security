/**
 * External timestamp anchoring for the audit chain head, with an offline-checkable receipt.
 *
 * The head hash is sent (as a SHA-256 digest of `0.audit.anchor.v1\n<headHash>`) to an RFC 3161 time-stamp authority the
 * operator names. The TSA's answer is stored whole in a receipt file. Verifying a receipt needs no network and no license.
 *
 * What verification proves here: the receipt is a well-formed RFC 3161 granted response, its time-stamp token (TSTInfo)
 * carries a SHA-256 message imprint equal to the digest of the receipt's head hash, the nonce we sent came back, and the
 * live log (when given) has that same hash at that row id. The CMS SignedData signature is then checked with the signer
 * certificate embedded in the token (messageDigest over the TSTInfo, signature over the signed attributes, RSA or ECDSA via
 * node:crypto), the signer certificate must carry the id-kp-timeStamping extended key usage and be valid at genTime.
 *
 * Trust: when the operator supplies trust anchors (PEM), the signer certificate must chain to one of them (every
 * certificate valid at genTime, issuers marked CA, signatures checked); only then is the chain "trusted". Without
 * anchors the signature is proven against the embedded certificate only, which anyone could have made, so the chain is
 * reported "untrusted" and the receipt shows nothing about who the TSA is.
 *
 * What it does NOT verify: revocation (no CRL/OCSP, offline), path length and name constraints, certificate policies, the
 * TSA policy OID, the optional signingCertificate attribute, or timestamps with a hash other than SHA-256 for the imprint.
 * Nothing here has been run against a real public TSA unless a test says so.
 */
import { X509Certificate, createHash, randomBytes, verify as cryptoVerify } from "node:crypto";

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

/** Walks a DER TimeStampResp down to the granted token's SignedData and the raw TSTInfo bytes. */
function locateToken(der: Buffer): { status: number; signedData: Tlv; tstInfo: Buffer } {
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
  return { status: statusValue, signedData, tstInfo: octets.value };
}

/** Reads a DER TimeStampResp and returns the granted token's TSTInfo fields. Throws a plain Error when it is not a granted, well-formed response. */
export function parseTimestampResponse(der: Buffer): TimestampInfo {
  const { status: statusValue, tstInfo } = locateToken(der);
  const info = readTlv(tstInfo);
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

// ---- CMS signature and certificate chain ---------------------------------------------------------------------------------
const hx = (h: string): Buffer => Buffer.from(h, "hex");
const OID_MESSAGE_DIGEST = hx("2a864886f70d010904");
const OID_CONTENT_TYPE = hx("2a864886f70d010903");
const EKU_TIME_STAMPING = "1.3.6.1.5.5.7.3.8";
const DIGESTS: Array<[Buffer, string]> = [[hx("608648016503040201"), "sha256"], [hx("608648016503040202"), "sha384"], [hx("608648016503040203"), "sha512"]];
/** Signature algorithm OID to the hash it fixes, or null when the hash comes from the SignerInfo digestAlgorithm. */
const SIGNATURES: Array<[Buffer, string | null, "rsa" | "ec"]> = [
  [hx("2a864886f70d010101"), null, "rsa"], [hx("2a864886f70d01010b"), "sha256", "rsa"], [hx("2a864886f70d01010c"), "sha384", "rsa"], [hx("2a864886f70d01010d"), "sha512", "rsa"],
  [hx("2a8648ce3d0201"), null, "ec"], [hx("2a8648ce3d040302"), "sha256", "ec"], [hx("2a8648ce3d040303"), "sha384", "ec"], [hx("2a8648ce3d040304"), "sha512", "ec"],
];
const lookup = <V>(table: Array<[Buffer, ...V[]]>, oid: Buffer): V[] | undefined => table.find(([o]) => o.equals(oid))?.slice(1) as V[] | undefined;

export interface TsaSigner { subject: string; issuer: string; serial: string; notBefore: string; notAfter: string }
export interface TokenTrust {
  /** "trusted": the signer chains to a supplied trust anchor. "untrusted": no anchor supplied, the signature only proves the embedded certificate signed it. */
  chain: "trusted" | "untrusted";
  signer: TsaSigner;
}

const certsIn = (pem: string): X509Certificate[] => {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) throw new Error("the trust anchor file holds no PEM certificate");
  return blocks.map(b => { try { return new X509Certificate(b); } catch { throw new Error("the trust anchor file holds an unreadable certificate"); } });
};
const validAt = (cert: X509Certificate, at: Date): boolean => new Date(cert.validFrom).getTime() <= at.getTime() && at.getTime() <= new Date(cert.validTo).getTime();
const describeCert = (c: X509Certificate): string => c.subject.replace(/\n/g, ", ") || "(no subject)";

/** Issuer name and serial of a certificate as raw DER, for matching a SignerInfo's issuerAndSerialNumber. */
function issuerAndSerial(cert: X509Certificate): { issuer: Buffer; serial: string } {
  const tbs = children(readTlv(cert.raw))[0]!;
  const f = children(tbs);
  const at = f[0]?.tag === T.ctx0 ? 1 : 0;
  return { issuer: f[at + 2]!.raw, serial: bigHex(f[at]!.value) };
}
function keyIdentifier(cert: X509Certificate): Buffer {
  const spki = readTlv(cert.publicKey.export({ type: "spki", format: "der" }));
  return createHash("sha1").update(children(spki)[1]!.value.subarray(1)).digest();
}

/**
 * Verifies the CMS SignedData of an RFC 3161 token: messageDigest equals the digest of the TSTInfo, the signature over
 * the signed attributes verifies with the signer certificate carried in the token, that certificate has the
 * id-kp-timeStamping extended key usage and was valid at genTime. With `trustAnchors` (PEM text) the signer must also chain
 * to one of them. Throws a plain Error with the reason on any failure.
 */
export function verifyTokenSignature(der: Buffer, genTime: Date, trustAnchors?: string): TokenTrust {
  const { signedData, tstInfo } = locateToken(der);
  const parts = children(signedData);
  const certSet = parts.slice(3).find(t => t.tag === T.ctx0);
  const infoSet = parts.slice(3).find(t => t.tag === 0x31);
  if (!infoSet || children(infoSet).length !== 1) throw new Error("the token must hold exactly one signature");
  const embedded: X509Certificate[] = [];
  for (const c of certSet ? children(certSet) : []) { if (c.tag === T.seq) { try { embedded.push(new X509Certificate(c.raw)); } catch { /* not an X.509 certificate: ignored */ } } }
  if (embedded.length === 0) throw new Error("the token carries no certificate, so its signature cannot be checked");

  const signerInfo = children(infoSet)[0];
  if (!signerInfo || signerInfo.tag !== T.seq) throw new Error("malformed SignerInfo");
  const si = children(signerInfo);
  const [, sid, digestAlg] = si;
  const attrsAt = si.findIndex(t => t.tag === T.ctx0);
  const attrs = si[attrsAt];
  const sigAlg = si[attrsAt + 1];
  const signature = si[attrsAt + 2];
  if (!sid || !digestAlg || !attrs || !sigAlg || !signature || signature.tag !== T.octets) throw new Error("malformed SignerInfo");
  const digestName = lookup<string>(DIGESTS, children(digestAlg)[0]?.value ?? Buffer.alloc(0))?.[0];
  if (!digestName) throw new Error("the signer uses an unsupported digest algorithm (SHA-256, SHA-384 and SHA-512 are supported)");

  // Signed attributes: contentType must be TSTInfo, messageDigest must match the TSTInfo bytes.
  const attrList = children(attrs).map(a => ({ oid: children(a)[0]?.value ?? Buffer.alloc(0), value: children(children(a)[1] ?? ({ value: Buffer.alloc(0) } as Tlv))[0] }));
  const digests = attrList.filter(a => a.oid.equals(OID_MESSAGE_DIGEST));
  const types = attrList.filter(a => a.oid.equals(OID_CONTENT_TYPE));
  if (digests.length !== 1 || types.length !== 1 || !types[0]!.value?.value.equals(TST_INFO_OID)) throw new Error("the signed attributes lack a valid contentType and messageDigest");
  const claimed = digests[0]!.value;
  if (!claimed || claimed.tag !== T.octets || !claimed.value.equals(createHash(digestName).update(tstInfo).digest())) throw new Error("the signed messageDigest does not match the time-stamp info: the token was altered");

  // Signer certificate.
  let signer: X509Certificate | undefined;
  if (sid.tag === T.seq) {
    const [issuer, serial] = children(sid);
    signer = embedded.find(c => { const ids = issuerAndSerial(c); return !!issuer && !!serial && ids.issuer.equals(issuer.raw) && ids.serial === bigHex(serial.value); });
  } else if (sid.tag === 0x80) signer = embedded.find(c => keyIdentifier(c).equals(sid.value));
  if (!signer) throw new Error("the token does not carry the certificate that signed it");

  // Signature over DER(signedAttrs) with the SET OF tag.
  const alg = lookup<string | null | "rsa" | "ec">(SIGNATURES, children(sigAlg)[0]?.value ?? Buffer.alloc(0));
  if (!alg) throw new Error("the signature algorithm is not supported (RSA PKCS#1 v1.5 and ECDSA)");
  const [fixedHash, family] = alg as [string | null, "rsa" | "ec"];
  const keyType = signer.publicKey.asymmetricKeyType;
  if ((family === "rsa" && keyType !== "rsa") || (family === "ec" && keyType !== "ec")) throw new Error("the signature algorithm does not fit the signer's key");
  const signedBytes = Buffer.concat([Buffer.from([0x31]), attrs.raw.subarray(1)]);
  let signatureOk = false;
  try { signatureOk = cryptoVerify(fixedHash ?? digestName, signedBytes, signer.publicKey, signature.value); } catch { signatureOk = false; }
  if (!signatureOk) throw new Error("the time-stamp signature does not verify with the signer certificate");

  // Signer certificate: purpose and validity at the time the TSA states.
  if (!signer.keyUsage?.includes(EKU_TIME_STAMPING)) throw new Error("the signer certificate is not allowed to time-stamp (missing id-kp-timeStamping extended key usage)");
  if (!validAt(signer, genTime)) throw new Error("the signer certificate was not valid at the time the token states");
  const trust: TokenTrust = { chain: "untrusted", signer: { subject: describeCert(signer), issuer: signer.issuer.replace(/\n/g, ", "), serial: signer.serialNumber.toLowerCase(), notBefore: new Date(signer.validFrom).toISOString(), notAfter: new Date(signer.validTo).toISOString() } };
  if (trustAnchors === undefined) return trust;

  // Chain to a supplied anchor: signature of each link, issuers marked CA, every certificate valid at genTime.
  const anchors = certsIn(trustAnchors);
  const pool = embedded.filter(c => c.fingerprint256 !== signer.fingerprint256);
  const path = new Set<string>([signer.fingerprint256]);
  let current = signer;
  for (let depth = 0; depth < 8; depth++) {
    if (anchors.some(a => a.fingerprint256 === current.fingerprint256)) return { ...trust, chain: "trusted" };
    const issuedBy = (c: X509Certificate) => c.ca && current.checkIssued(c) && current.verify(c.publicKey);
    const anchor = anchors.find(issuedBy);
    if (anchor) {
      if (!validAt(anchor, genTime)) throw new Error("the trust anchor was not valid at the time the token states");
      return { ...trust, chain: "trusted" };
    }
    const next = pool.find(c => !path.has(c.fingerprint256) && issuedBy(c));
    if (!next) break;
    if (!validAt(next, genTime)) throw new Error("a certificate in the chain was not valid at the time the token states");
    path.add(next.fingerprint256);
    current = next;
  }
  throw new Error("the signer certificate does not chain to the supplied trust anchor");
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
  /** True when the CMS signature verified with the certificate embedded in the token (and that certificate may time-stamp and was valid at genTime). */
  signatureVerified: boolean;
  /** "trusted" only when the signer chains to a trust anchor you supplied; otherwise "untrusted" (also on every failure). */
  chain: "trusted" | "untrusted";
  signer: TsaSigner | null;
  /** Whether the live log has the receipt's head hash at its row id: match, mismatch, or unknown (not given, or that row is gone). */
  liveLog: "match" | "mismatch" | "unknown";
}

/** Checks a receipt file offline. `liveHashAt` (optional) returns the live log's hash for a row id. `trustAnchors` is PEM text of the CA certificates you trust for time-stamping. */
export function verifyAnchorReceipt(text: string, liveHashAt?: (id: number) => string | null, options: { trustAnchors?: string } = {}): AnchorCheck {
  const bad = (reason: string, extra: Partial<AnchorCheck> = {}): AnchorCheck => ({ ok: false, reason, headHash: null, lastId: null, tsaUrl: null, genTime: null, policy: null, serial: null, signatureVerified: false, chain: "untrusted", signer: null, liveLog: "unknown", ...extra });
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
  let trust: TokenTrust;
  try { trust = verifyTokenSignature(Buffer.from(response, "base64"), new Date(info.genTime), options.trustAnchors); } catch (error) { return bad(error instanceof Error ? error.message : "the signature could not be checked", detail); }
  let liveLog: AnchorCheck["liveLog"] = "unknown";
  if (liveHashAt) { const live = liveHashAt(lastId); if (live !== null) liveLog = live === headHash ? "match" : "mismatch"; }
  if (liveLog === "mismatch") return bad("the live log has a different hash at that row: the log was rewritten after the anchor, or this is another log", { ...detail, signatureVerified: true, chain: trust.chain, signer: trust.signer, liveLog });
  return { ok: true, reason: null, ...detail, signatureVerified: true, chain: trust.chain, signer: trust.signer, liveLog };
}

export interface RequestAnchorOptions {
  tsaUrl: string;
  headHash: string;
  lastId: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  nonce?: Buffer;
  /** PEM of trusted CA certificates; the response must chain to one of them when given. */
  trustAnchors?: string;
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
  const check = verifyAnchorReceipt(JSON.stringify(receipt), undefined, options.trustAnchors === undefined ? {} : { trustAnchors: options.trustAnchors });
  if (!check.ok) throw new Error(`The TSA response was refused: ${check.reason}.`);
  return receipt;
}
