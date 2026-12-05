/**
 * Test-only RFC 3161 time-stamp authority. Certificates come from the openssl CLI (a real CA, optional intermediate and TSA
 * certificates with real extensions); tokens are real CMS SignedData signed with node:crypto, so the verifier is exercised
 * against genuine signatures, not placeholders. Not shipped: tests import it directly.
 */
import { X509Certificate, createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const hasOpenssl = (): boolean => { try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; } };

const len = (n: number) => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
export const tlv = (t: number, ...parts: Buffer[]) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([t]), len(body.length), body]); };
export const int = (hex: string) => tlv(2, Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex"));
export const oid = (hex: string) => tlv(6, Buffer.from(hex, "hex"));
const SHA256 = "608648016503040201";
const TST_OID = "2a864886f70d0109100104";

export interface TestCert { certPem: string; keyPem: string; key: KeyObject; cert: X509Certificate }
export type KeyKind = "rsa" | "ec";

function openssl(args: string[], cwd: string): void { execFileSync("openssl", args, { cwd, stdio: "pipe" }); }
const newKey = (kind: KeyKind): string[] => kind === "rsa" ? ["-newkey", "rsa:2048"] : ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];
const load = (dir: string, name: string): TestCert => {
  const certPem = readFileSync(join(dir, `${name}.pem`), "utf8"); const keyPem = readFileSync(join(dir, `${name}.key`), "utf8");
  return { certPem, keyPem, key: createPrivateKey(keyPem), cert: new X509Certificate(certPem) };
};

/** A self-signed CA. */
export function makeCa(dir: string, name: string, kind: KeyKind = "ec"): TestCert {
  mkdirSync(dir, { recursive: true });
  openssl(["req", "-x509", ...newKey(kind), "-nodes", "-keyout", `${name}.key`, "-out", `${name}.pem`, "-subj", `/CN=${name}`, "-days", "3650", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"], dir);
  return load(dir, name);
}

/** A certificate issued by `issuer`: a TSA (timeStamping EKU unless `eku` says otherwise) or an intermediate CA. */
export function issue(dir: string, name: string, issuer: TestCert & { name: string }, o: { kind?: KeyKind; days?: number; eku?: string; ca?: boolean } = {}): TestCert {
  openssl(["req", "-new", ...newKey(o.kind ?? "rsa"), "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`], dir);
  const ext = o.ca ? "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign" : `basicConstraints=CA:FALSE\nextendedKeyUsage=critical,${o.eku ?? "timeStamping"}`;
  writeFileSync(join(dir, `${name}.ext`), `${ext}\n`);
  openssl(["x509", "-req", "-in", `${name}.csr`, "-CA", `${issuer.name}.pem`, "-CAkey", `${issuer.name}.key`, "-CAcreateserial", "-out", `${name}.pem`, "-days", String(o.days ?? 365), "-extfile", `${name}.ext`], dir);
  return load(dir, name);
}

export const genTimeNow = (): string => new Date().toISOString().replace(/[-:T]/g, "").replace(/\.\d+Z$/, "Z");

// Minimal DER walk to take issuer and serial out of a certificate.
function issuerAndSerial(cert: X509Certificate): Buffer {
  const rd = (b: Buffer, at: number) => { let l = b[at + 1]!; let h = 2; if (l & 0x80) { const n = l & 0x7f; l = 0; for (let i = 0; i < n; i++) l = l * 256 + b[at + 2 + i]!; h += n; } return { h, l }; };
  const outer = rd(cert.raw, 0); const tbsAt = outer.h; const tbs = rd(cert.raw, tbsAt);
  const items: Buffer[] = []; let at = tbsAt + tbs.h; const end = at + tbs.l;
  while (at < end) { const r = rd(cert.raw, at); items.push(cert.raw.subarray(at, at + r.h + r.l)); at += r.h + r.l; }
  const i = items[0]![0] === 0xa0 ? 1 : 0;
  return tlv(0x30, items[i + 2]!, items[i]!);
}

export interface TokenOptions {
  digest: Buffer;
  nonceHex?: string | null;
  genTime?: string;
  /** Signer: key and certificate. Omit for an unsigned placeholder token. */
  signer?: TestCert;
  /** Certificates to embed in the token (certReq). Defaults to the signer only. */
  embed?: TestCert[];
  kind?: KeyKind;
}

/** A TimeStampResp (granted). With a signer, the token holds a real CMS signature over the signed attributes. */
export function makeResponse(o: TokenOptions): Buffer {
  const imprint = tlv(0x30, tlv(0x30, oid(SHA256), Buffer.from([5, 0])), tlv(4, o.digest));
  const tst = tlv(0x30, int("01"), oid("2a0304010101"), imprint, int("0a0b"), tlv(0x18, Buffer.from(o.genTime ?? genTimeNow())), ...(o.nonceHex === null ? [] : [int(o.nonceHex ?? "0102030405060708")]));
  const encap = tlv(0x30, oid(TST_OID), tlv(0xa0, tlv(4, tst)));
  const parts: Buffer[] = [int("03"), tlv(0x31, tlv(0x30, oid(SHA256))), encap];
  if (o.signer) {
    const embed = o.embed ?? [o.signer];
    parts.push(tlv(0xa0, ...embed.map(c => c.cert.raw)));
    const attrs = [tlv(0x30, oid("2a864886f70d010903"), tlv(0x31, oid(TST_OID))), tlv(0x30, oid("2a864886f70d010904"), tlv(0x31, tlv(4, createHash("sha256").update(tst).digest())))];
    const signedAttrs = tlv(0x31, ...attrs);
    const sig = sign("sha256", signedAttrs, o.signer.key);
    const ec = o.signer.cert.publicKey.asymmetricKeyType === "ec";
    const sigAlg = ec ? tlv(0x30, oid("2a8648ce3d040302")) : tlv(0x30, oid("2a864886f70d01010b"), Buffer.from([5, 0]));
    const signerInfo = tlv(0x30, int("01"), issuerAndSerial(o.signer.cert), tlv(0x30, oid(SHA256), Buffer.from([5, 0])), Buffer.concat([Buffer.from([0xa0]), signedAttrs.subarray(1)]), sigAlg, tlv(4, sig));
    parts.push(tlv(0x31, signerInfo));
  } else parts.push(tlv(0x31));
  const token = tlv(0x30, oid("2a864886f70d010702"), tlv(0xa0, tlv(0x30, ...parts)));
  return tlv(0x30, tlv(0x30, int("00")), token);
}
