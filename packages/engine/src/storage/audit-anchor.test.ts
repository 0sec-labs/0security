import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUDIT_ANCHOR_SCHEMA, anchorDigest, buildTimestampQuery, checkTsaUrl, parseTimestampResponse, requestAnchor, verifyAnchorReceipt, type AnchorReceipt } from "./audit-anchor.js";

// A test TSA: builds a TimeStampResp with the same ASN.1 shape as a real one (the CMS signature is a placeholder).
const len = (n: number) => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
const tlv = (t: number, ...parts: Buffer[]) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([t]), len(body.length), body]); };
const int = (hex: string) => tlv(2, Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex"));
const oid = (hex: string) => tlv(6, Buffer.from(hex, "hex"));
const SHA256 = "608648016503040201";
function response(opts: { digest: Buffer; nonceHex?: string | null; status?: number; genTime?: string }): Buffer {
  const imprint = tlv(0x30, tlv(0x30, oid(SHA256), Buffer.from([5, 0])), tlv(4, opts.digest));
  const tst = tlv(0x30, int("01"), oid("2a0304010101"), imprint, int("0a0b"), tlv(0x18, Buffer.from(opts.genTime ?? "20261203101112Z")),
    ...(opts.nonceHex === null ? [] : [int(opts.nonceHex ?? "0102030405060708")]));
  const signedData = tlv(0x30, int("03"), tlv(0x31, tlv(0x30, oid(SHA256))), tlv(0x30, oid("2a864886f70d0109100104"), tlv(0xa0, tlv(4, tst))), tlv(0x31));
  const token = tlv(0x30, oid("2a864886f70d010702"), tlv(0xa0, signedData));
  return tlv(0x30, tlv(0x30, int(`0${opts.status ?? 0}`)), ...(opts.status && opts.status > 1 ? [] : [token]));
}
const HEAD = createHash("sha256").update("head").digest("hex");
const receiptFor = (over: Partial<AnchorReceipt> & { resp?: Buffer } = {}): AnchorReceipt => ({
  schema: AUDIT_ANCHOR_SCHEMA, headHash: HEAD, lastId: 7, tsaUrl: "https://tsa.example/ts", requestedAt: "2026-12-03T10:11:12.000Z", nonce: "0102030405060708",
  response: (over.resp ?? response({ digest: anchorDigest(HEAD) })).toString("base64"), ...over,
});
const check = (r: AnchorReceipt, live?: (id: number) => string | null) => verifyAnchorReceipt(JSON.stringify(r), live);

describe("timestamp query", () => {
  it("is a DER TimeStampReq carrying the SHA-256 digest of the anchor data and the nonce", () => {
    const q = buildTimestampQuery(HEAD, Buffer.from("0102030405060708", "hex"));
    expect(q[0]).toBe(0x30);
    expect(q.includes(anchorDigest(HEAD))).toBe(true);
    expect(q.includes(Buffer.from("0102030405060708", "hex"))).toBe(true);
    expect(q.subarray(2, 5)).toEqual(Buffer.from([2, 1, 1]));
  });
});

describe("parseTimestampResponse", () => {
  it("reads TSTInfo fields", () => {
    const info = parseTimestampResponse(response({ digest: anchorDigest(HEAD) }));
    expect(info).toMatchObject({ status: 0, policy: "1.2.3.4.1.1.1", serial: "0a0b", genTime: "2026-12-03T10:11:12.000Z", imprint: anchorDigest(HEAD).toString("hex"), nonce: "0102030405060708" });
  });
  it("refuses a rejected response, truncation and trailing bytes", () => {
    expect(() => parseTimestampResponse(response({ digest: anchorDigest(HEAD), status: 2 }))).toThrow(/did not grant/);
    expect(() => parseTimestampResponse(response({ digest: anchorDigest(HEAD) }).subarray(0, 40))).toThrow();
    expect(() => parseTimestampResponse(Buffer.concat([response({ digest: anchorDigest(HEAD) }), Buffer.from([0])]))).toThrow();
  });
});

describe("verifyAnchorReceipt", () => {
  it("accepts a receipt bound to the head hash and says the signature was not checked", () => {
    const result = check(receiptFor());
    expect(result).toMatchObject({ ok: true, headHash: HEAD, lastId: 7, genTime: "2026-12-03T10:11:12.000Z", signatureVerified: false, liveLog: "unknown" });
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

describe("requestAnchor", () => {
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
