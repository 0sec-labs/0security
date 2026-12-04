import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hasOpenssl, int, issue, tlv, makeCa, makeResponse, genTimeNow, type TestCert } from "./__fixtures__/test-tsa.js";
import { AUDIT_ANCHOR_SCHEMA, anchorDigest, buildTimestampQuery, checkTsaUrl, parseTimestampResponse, requestAnchor, verifyAnchorReceipt, verifyTokenSignature, type AnchorReceipt } from "./audit-anchor.js";

// A test TSA: real CA and TSA certificates (openssl) and tokens signed for real (node:crypto); see __fixtures__/test-tsa.ts.
const PKI = mkdtempSync(join(tmpdir(), "zero-tsa-pki-"));
const withSsl = hasOpenssl();
const root = withSsl ? { name: "root", ...makeCa(PKI, "root") } : undefined!;
const otherRoot = withSsl ? makeCa(PKI, "other") : undefined!;
const inter = withSsl ? { name: "inter", ...issue(PKI, "inter", root, { kind: "ec", ca: true }) } : undefined!;
const tsaRsa = withSsl ? issue(PKI, "tsa-rsa", inter, { kind: "rsa" }) : undefined!;
const tsaEc = withSsl ? issue(PKI, "tsa-ec", root, { kind: "ec" }) : undefined!;
const tsaBadEku = withSsl ? issue(PKI, "tsa-eku", root, { kind: "ec", eku: "serverAuth" }) : undefined!;
const tsaShort = withSsl ? issue(PKI, "tsa-short", root, { kind: "ec", days: 1 }) : undefined!;
afterAll(() => rmSync(PKI, { recursive: true, force: true }));
const response = (opts: { digest: Buffer; nonceHex?: string | null; genTime?: string; signer?: TestCert; embed?: TestCert[] }): Buffer => makeResponse({ signer: tsaRsa, embed: [tsaRsa, inter], ...opts });
const sslIt = it.skipIf(!withSsl);
const sslDescribe = describe.skipIf(!withSsl);
const GEN = genTimeNow();
const HEAD = createHash("sha256").update("head").digest("hex");
const receiptFor = (over: Partial<AnchorReceipt> & { resp?: Buffer } = {}): AnchorReceipt => ({
  schema: AUDIT_ANCHOR_SCHEMA, headHash: HEAD, lastId: 7, tsaUrl: "https://tsa.example/ts", requestedAt: new Date().toISOString(), nonce: "0102030405060708",
  response: (over.resp ?? response({ digest: anchorDigest(HEAD) })).toString("base64"), ...over,
});
const check = (r: AnchorReceipt, live?: (id: number) => string | null, trustAnchors?: string) => verifyAnchorReceipt(JSON.stringify(r), live, trustAnchors === undefined ? {} : { trustAnchors });

describe("timestamp query", () => {
  it("is a DER TimeStampReq carrying the SHA-256 digest of the anchor data and the nonce", () => {
    const q = buildTimestampQuery(HEAD, Buffer.from("0102030405060708", "hex"));
    expect(q[0]).toBe(0x30);
    expect(q.includes(anchorDigest(HEAD))).toBe(true);
    expect(q.includes(Buffer.from("0102030405060708", "hex"))).toBe(true);
    expect(q.subarray(2, 5)).toEqual(Buffer.from([2, 1, 1]));
  });
});

sslDescribe("parseTimestampResponse", () => {
  it("reads TSTInfo fields", () => {
    const info = parseTimestampResponse(response({ digest: anchorDigest(HEAD), genTime: GEN }));
    expect(info).toMatchObject({ status: 0, policy: "1.2.3.4.1.1.1", serial: "0a0b", genTime: new Date(Date.UTC(+GEN.slice(0,4), +GEN.slice(4,6)-1, +GEN.slice(6,8), +GEN.slice(8,10), +GEN.slice(10,12), +GEN.slice(12,14))).toISOString(), imprint: anchorDigest(HEAD).toString("hex"), nonce: "0102030405060708" });
  });
  it("refuses a rejected response, truncation and trailing bytes", () => {
    expect(() => parseTimestampResponse(tlv(0x30, tlv(0x30, int("02"))))).toThrow(/did not grant/);
    expect(() => parseTimestampResponse(response({ digest: anchorDigest(HEAD) }).subarray(0, 40))).toThrow();
    expect(() => parseTimestampResponse(Buffer.concat([response({ digest: anchorDigest(HEAD) }), Buffer.from([0])]))).toThrow();
  });
});

sslDescribe("verifyAnchorReceipt", () => {
  it("accepts a receipt, verifies the signature against the embedded certificate and reports the chain untrusted without an anchor", () => {
    const result = check(receiptFor());
    expect(result).toMatchObject({ ok: true, headHash: HEAD, lastId: 7, signatureVerified: true, chain: "untrusted", liveLog: "unknown", signer: { subject: expect.stringContaining("tsa-rsa") } });
  });
  it("reports the chain trusted when the signer chains (through an intermediate) to a supplied anchor", () => {
    expect(check(receiptFor(), undefined, root.certPem)).toMatchObject({ ok: true, signatureVerified: true, chain: "trusted" });
  });
  it("verifies an ECDSA signer and accepts the signer certificate itself as the anchor", () => {
    const resp = response({ digest: anchorDigest(HEAD), signer: tsaEc, embed: [tsaEc] });
    expect(check(receiptFor({ resp }), undefined, root.certPem)).toMatchObject({ ok: true, chain: "trusted" });
    expect(check(receiptFor({ resp }), undefined, tsaEc.certPem)).toMatchObject({ ok: true, chain: "trusted" });
    expect(check(receiptFor({ resp })).chain).toBe("untrusted");
  });
  it("refuses a token whose signed content was altered", () => {
    const resp = response({ digest: anchorDigest(HEAD), genTime: GEN });
    const at = resp.indexOf(Buffer.from(GEN)); resp[at + 7] = resp[at + 7] === 0x31 ? 0x32 : 0x31;
    expect(check(receiptFor({ resp })).reason).toMatch(/altered/);
  });
  it("refuses a token whose signature bytes were changed", () => {
    const resp = response({ digest: anchorDigest(HEAD) });
    resp[resp.length - 3] = resp[resp.length - 3]! ^ 0xff;
    const result = check(receiptFor({ resp }));
    expect(result).toMatchObject({ ok: false, signatureVerified: false });
    expect(result.reason).toMatch(/signature does not verify/);
  });
  it("refuses a token signed by a key that is not the embedded certificate's", () => {
    const resp = makeResponse({ digest: anchorDigest(HEAD), signer: { ...tsaEc, cert: tsaRsa.cert }, embed: [tsaRsa] });
    expect(check(receiptFor({ resp })).reason).toMatch(/signature (does not verify|algorithm does not fit)/);
  });
  it("refuses a token with no certificate", () => {
    expect(check(receiptFor({ resp: response({ digest: anchorDigest(HEAD), embed: [] }) })).reason).toMatch(/no certificate/);
    expect(check(receiptFor({ resp: makeResponse({ digest: anchorDigest(HEAD) }) })).reason).toMatch(/exactly one signature/);
  });
  it("refuses a signer certificate that was expired (or not yet valid) at genTime", () => {
    const late = makeResponse({ digest: anchorDigest(HEAD), signer: tsaShort, genTime: "20400101000000Z" });
    expect(check(receiptFor({ resp: late }), undefined, root.certPem).reason).toMatch(/not valid at the time/);
    const early = makeResponse({ digest: anchorDigest(HEAD), signer: tsaShort, genTime: "20000101000000Z" });
    expect(check(receiptFor({ resp: early })).reason).toMatch(/not valid at the time/);
  });
  it("refuses a signer certificate without the time-stamping extended key usage", () => {
    const resp = makeResponse({ digest: anchorDigest(HEAD), signer: tsaBadEku });
    expect(check(receiptFor({ resp }), undefined, root.certPem).reason).toMatch(/id-kp-timeStamping/);
  });
  it("refuses a chain that does not reach the supplied anchor, and an unreadable anchor file", () => {
    expect(check(receiptFor(), undefined, otherRoot.certPem)).toMatchObject({ ok: false, chain: "untrusted", reason: expect.stringMatching(/does not chain/) });
    expect(check(receiptFor(), undefined, "not a certificate").reason).toMatch(/no PEM certificate/);
    // Without the intermediate embedded, the leaf cannot reach the root.
    const resp = response({ digest: anchorDigest(HEAD), embed: [tsaRsa] });
    expect(check(receiptFor({ resp }), undefined, root.certPem).reason).toMatch(/does not chain/);
  });
  it("does not accept an intermediate that is not a CA", () => {
    const leafAsIssuer = response({ digest: anchorDigest(HEAD), embed: [tsaRsa, tsaEc] });
    expect(check(receiptFor({ resp: leafAsIssuer }), undefined, otherRoot.certPem).ok).toBe(false);
    expect(() => verifyTokenSignature(Buffer.alloc(3), new Date())).toThrow();
  });
  it("rejects a token for another digest, a wrong nonce and a changed head hash", () => {
    expect(check(receiptFor({ resp: response({ digest: createHash("sha256").update("other").digest() }) })).reason).toMatch(/different digest/);
    expect(check(receiptFor({ nonce: "ffffffffffffffff" })).reason).toMatch(/nonce/);
    expect(check(receiptFor({ resp: response({ digest: anchorDigest(HEAD), nonceHex: null }) })).reason).toMatch(/nonce/);
    expect(check(receiptFor({ headHash: createHash("sha256").update("x").digest("hex") })).ok).toBe(false);
  });
  it("compares with the live log when given", () => {
    expect(check(receiptFor(), () => HEAD).liveLog).toBe("match");
    expect(check(receiptFor(), () => "0".repeat(64))).toMatchObject({ ok: false, liveLog: "mismatch" });
    expect(check(receiptFor(), () => null)).toMatchObject({ ok: true, liveLog: "unknown" });
  });
  it("rejects malformed receipts", () => {
    expect(verifyAnchorReceipt("{").ok).toBe(false);
    expect(verifyAnchorReceipt(JSON.stringify({ schema: "x" })).ok).toBe(false);
    expect(check(receiptFor({ response: "AAAA" })).ok).toBe(false);
  });
});

sslDescribe("a token made by openssl ts -reply (independent signer)", () => {
  it("verifies, trusted with the root and untrusted without it", () => {
    writeFileSync(join(PKI, "ts.cnf"), "[tsa]\ndefault_tsa = c\n[c]\nserial = ./ts-serial\nsigner_cert = ./tsa-ec.pem\ncerts = ./tsa-ec.pem\nsigner_key = ./tsa-ec.key\nsigner_digest = sha256\ndefault_policy = 1.2.3.4.1\ndigests = sha256\nordering = no\ntsa_name = no\nother_policies = 1.2.3.4.1\ness_cert_id_alg = sha256\ness_cert_id_chain = no\n");
    writeFileSync(join(PKI, "ts-serial"), "01\n"); writeFileSync(join(PKI, "ts-data"), "x");
    execFileSync("openssl", ["ts", "-query", "-data", "ts-data", "-sha256", "-cert", "-out", "q.tsq"], { cwd: PKI, stdio: "pipe" });
    execFileSync("openssl", ["ts", "-reply", "-config", "ts.cnf", "-section", "c", "-queryfile", "q.tsq", "-out", "r.tsr"], { cwd: PKI, stdio: "pipe" });
    const der = readFileSync(join(PKI, "r.tsr"));
    const genTime = new Date(parseTimestampResponse(der).genTime);
    expect(verifyTokenSignature(der, genTime, root.certPem).chain).toBe("trusted");
    expect(verifyTokenSignature(der, genTime).chain).toBe("untrusted");
    expect(() => verifyTokenSignature(der, genTime, otherRoot.certPem)).toThrow(/does not chain/);
    const bad = Buffer.from(der); bad[bad.length - 5] = bad[bad.length - 5]! ^ 1;
    expect(() => verifyTokenSignature(bad, genTime)).toThrow();
  });
});

sslDescribe("requestAnchor", () => {
  it("posts a timestamp query and returns a verified receipt", async () => {
    let seen: { url: string; type: string; body: Buffer } | undefined;
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), type: (init.headers as Record<string, string>)["content-type"]!, body: Buffer.from(init.body as Uint8Array) };
      return new Response(new Uint8Array(response({ digest: anchorDigest(HEAD) })), { status: 200 });
    }) as unknown as typeof fetch;
    const receipt = await requestAnchor({ tsaUrl: "https://tsa.example/ts", headHash: HEAD, lastId: 7, fetchImpl, nonce: Buffer.from("0102030405060708", "hex"), now: () => new Date("2026-12-03T10:11:12Z") });
    expect(seen).toMatchObject({ url: "https://tsa.example/ts", type: "application/timestamp-query" });
    expect(seen!.body.includes(anchorDigest(HEAD))).toBe(true);
    expect(check(receipt).ok).toBe(true);
  });
  it("refuses a response for another digest, an HTTP error and an insecure URL", async () => {
    const wrong = (async () => new Response(new Uint8Array(response({ digest: Buffer.alloc(32) })), { status: 200 })) as unknown as typeof fetch;
    await expect(requestAnchor({ tsaUrl: "https://tsa.example/ts", headHash: HEAD, lastId: 1, fetchImpl: wrong, nonce: Buffer.from("0102030405060708", "hex") })).rejects.toThrow(/refused/);
    const down = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    await expect(requestAnchor({ tsaUrl: "https://tsa.example/ts", headHash: HEAD, lastId: 1, fetchImpl: down })).rejects.toThrow(/503/);
    expect(() => checkTsaUrl("http://tsa.example/ts")).toThrow(/https/);
    expect(() => checkTsaUrl("http://localhost:3000/ts")).not.toThrow();
    expect(() => checkTsaUrl("https://u:p@tsa.example/")).toThrow(/credentials/);
  });
});
