import { createHash, createHmac, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadTlsMaterial, readRequestSignature, readTargetTls, requestSigner, signatureHeaderNames, signingString, TargetTlsError, targetFilePath } from "./tls.js";
import { validateConfig } from "../config/schema.js";

const collect = <T>(fn: (add: (at: string, message: string) => void) => T) => {
  const problems: string[] = [];
  const value = fn((at, message) => problems.push(`${at}: ${message}`));
  return { value, problems };
};

describe("readTargetTls", () => {
  it("reads a CA bundle, a certificate with its key, or a PKCS#12 bundle", () => {
    expect(collect(add => readTargetTls({ caFile: "ca.pem" }, "tls", add)).value).toEqual({ caFile: "ca.pem" });
    expect(collect(add => readTargetTls({ certFile: "c.pem", keyFile: "c.key", passphraseEnv: "PASS" }, "tls", add)).value).toEqual({ certFile: "c.pem", keyFile: "c.key", passphraseEnv: "PASS" });
    expect(collect(add => readTargetTls({ pfxFile: "c.p12", passphraseEnv: "PASS", caFile: "/etc/ca.pem" }, "tls", add)).value).toEqual({ pfxFile: "c.p12", passphraseEnv: "PASS", caFile: "/etc/ca.pem" });
  });

  it("refuses half a client identity, both forms, pasted contents, secret values and unknown keys", () => {
    expect(collect(add => readTargetTls({ certFile: "c.pem" }, "tls", add)).problems[0]).toMatch(/tls\.keyFile: is needed with certFile/);
    expect(collect(add => readTargetTls({ pfxFile: "c.p12", certFile: "c.pem", keyFile: "k" }, "tls", add)).problems[0]).toMatch(/instead of certFile/);
    expect(collect(add => readTargetTls({ keyFile: "-----BEGIN PRIVATE KEY-----\nabc", certFile: "c" }, "tls", add)).problems[0]).toMatch(/never its contents/);
    expect(collect(add => readTargetTls({ caFile: "ca.pem", passphraseEnv: "hunter2 x" }, "tls", add)).problems[0]).toMatch(/NAME of an environment variable/);
    expect(collect(add => readTargetTls({ caFile: "ca.pem", passphraseEnv: "P" }, "tls", add)).problems[0]).toMatch(/needs keyFile or pfxFile/);
    expect(collect(add => readTargetTls({ ca: "x" }, "tls", add)).problems[0]).toMatch(/unknown key/);
    expect(collect(add => readTargetTls({}, "tls", add)).problems[0]).toMatch(/needs caFile/);
  });
});

describe("readRequestSignature", () => {
  it("fills defaults and reads every option", () => {
    expect(collect(add => readRequestSignature({ keyFile: "k.pem" }, "s", add)).value).toEqual({ algorithm: "sha256", signedFields: ["timestamp", "method", "path", "bodySha256"], keyFile: "k.pem" });
    const full = { algorithm: "hmac-sha512", secretEnv: "SIG_SECRET", signedFields: ["nonce", "body"], header: "X-Sig", headerTemplate: "k={{keyId}},n={{nonce}},s={{signature}}", nonceHeader: "X-N", timestampUnit: "s", encoding: "hex", keyId: "key-1" };
    expect(collect(add => readRequestSignature(full, "s", add)).value).toEqual(full);
  });

  it("refuses a missing key, a key with HMAC, unknown fields and a template without {{signature}}", () => {
    expect(collect(add => readRequestSignature({}, "s", add)).problems[0]).toMatch(/s\.keyFile: is needed/);
    expect(collect(add => readRequestSignature({ algorithm: "hmac-sha256" }, "s", add)).problems[0]).toMatch(/secretEnv: is needed/);
    expect(collect(add => readRequestSignature({ algorithm: "hmac-sha256", secretEnv: "S", keyFile: "k" }, "s", add)).problems[0]).toMatch(/not used with hmac/);
    expect(collect(add => readRequestSignature({ keyFile: "k", algorithm: "md5" }, "s", add)).problems[0]).toMatch(/must be one of/);
    expect(collect(add => readRequestSignature({ keyFile: "k", signedFields: ["headers"] }, "s", add)).problems[0]).toMatch(/signedFields/);
    expect(collect(add => readRequestSignature({ keyFile: "k", signedFields: ["body", "body"] }, "s", add)).problems[0]).toMatch(/twice/);
    expect(collect(add => readRequestSignature({ keyFile: "k", headerTemplate: "t={{timestamp}}" }, "s", add)).problems[0]).toMatch(/\{\{signature\}\}/);
    expect(collect(add => readRequestSignature({ keyFile: "k", headerTemplate: "{{keyId}}:{{signature}}" }, "s", add)).problems[0]).toMatch(/keyId: is needed/);
  });

  it("lists the headers it sets: the timestamp and nonce get their own unless the template carries them", () => {
    expect(signatureHeaderNames({ algorithm: "sha256", signedFields: ["timestamp", "nonce", "body"] })).toEqual(["x-signature", "x-signature-timestamp", "x-signature-nonce"]);
    expect(signatureHeaderNames({ algorithm: "sha256", signedFields: ["timestamp"], headerTemplate: "t={{timestamp}},v1={{signature}}" })).toEqual(["x-signature"]);
  });
});

describe("tls and signature in redteam.yaml", () => {
  const http = (extra: Record<string, unknown>) => ({ purpose: "a support bot", targets: [{ name: "api", kind: "http", urlEnv: "API_URL", bodyTemplate: '{"q":"{{prompt}}"}', responsePath: "a", ...extra }] });

  it("attaches tls and signature to http, websocket and url mcp targets", () => {
    expect(validateConfig(http({ tls: { caFile: "ca.pem" }, signature: { keyFile: "k.pem" } })).targets[0]).toMatchObject({ tls: { caFile: "ca.pem" }, signature: { keyFile: "k.pem", algorithm: "sha256" } });
    expect(validateConfig({ purpose: "a support bot", targets: [{ name: "ws", kind: "websocket", url: "WS_URL", tls: { pfxFile: "c.p12", passphraseEnv: "P" } }] }).targets[0]).toMatchObject({ tls: { pfxFile: "c.p12" } });
    expect(validateConfig({ purpose: "a support bot", targets: [{ name: "m", kind: "mcp", url: "MCP_URL", tool: "chat", signature: { algorithm: "hmac-sha256", secretEnv: "S" } }] }).targets[0]).toMatchObject({ signature: { algorithm: "hmac-sha256" } });
  });

  it("refuses a signature header that headers or auth set, tls on a command mcp server, and tls on other kinds", () => {
    expect(() => validateConfig(http({ headers: { "X-Signature": "V" }, signature: { keyFile: "k" } }))).toThrow(/sets the x-signature header/);
    expect(() => validateConfig(http({ auth: { type: "apiKey", valueEnv: "K", header: "X-Sig" }, signature: { keyFile: "k", header: "X-Sig" } }))).toThrow(/sets the x-sig header/);
    expect(() => validateConfig({ purpose: "a support bot", targets: [{ name: "m", kind: "mcp", command: "server", tool: "chat", tls: { caFile: "ca.pem" } }] })).toThrow(/applies only to a url server/);
    expect(() => validateConfig({ purpose: "a support bot", targets: [{ name: "a", kind: "anthropic", modelEnv: "M", apiKeyEnv: "K", tls: { caFile: "ca.pem" } }] })).toThrow(/tls/);
    expect(() => validateConfig(http({ tls: { caFile: "ca.pem", certFile: "c.pem" } }))).toThrow(/keyFile: is needed/);
  });
});

describe("loading and signing", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-tls-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("resolves file paths against the config folder, the home folder or as given", () => {
    // resolve(): on Windows a rooted path gains the current drive letter.
    expect(targetFilePath("/cfg", "certs/ca.pem")).toBe(resolve("/cfg", "certs/ca.pem"));
    expect(targetFilePath("/cfg", "/etc/ca.pem")).toBe("/etc/ca.pem");
    expect(targetFilePath("/cfg", "~/ca.pem")).toBe(join(homedir(), "ca.pem"));
  });

  it("names the key and path of a missing or unreadable file, never its contents", () => {
    expect(() => loadTlsMaterial({ caFile: "missing.pem" }, dir, {})).toThrow(/tls\.caFile missing\.pem does not exist/);
    writeFileSync(join(dir, "ca.pem"), "not a certificate SECRET-CONTENT");
    let error: unknown;
    try { loadTlsMaterial({ caFile: "ca.pem" }, dir, {}); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(TargetTlsError);
    expect(String(error)).toMatch(/tls\.caFile ca\.pem holds no PEM certificate/);
    expect(String(error)).not.toContain("SECRET-CONTENT");
    expect(() => loadTlsMaterial({ certFile: "c.pem", keyFile: "k.pem", passphraseEnv: "PASS" }, dir, {})).toThrow(/does not exist/);
    writeFileSync(join(dir, "c.pem"), "x"); writeFileSync(join(dir, "k.pem"), "x");
    expect(() => loadTlsMaterial({ certFile: "c.pem", keyFile: "k.pem", passphraseEnv: "PASS" }, dir, {})).toThrow(/PASS is not set/);
    expect(() => loadTlsMaterial({ certFile: "c.pem", keyFile: "k.pem" }, dir, {})).toThrow(/tls\.certFile c\.pem holds no PEM certificate/);
  });

  it("builds the string to sign from the fields in order", () => {
    const body = new TextEncoder().encode('{"q":"hi"}');
    const text = signingString(["timestamp", "nonce", "method", "host", "path", "bodySha256", "body"], { timestamp: "1700", nonce: "n1", method: "post", url: "https://api.example.com:8443/v1/chat?x=1", body }).toString("utf8");
    expect(text).toBe(["1700", "n1", "POST", "api.example.com:8443", "/v1/chat?x=1", createHash("sha256").update(body).digest("hex"), '{"q":"hi"}'].join("\n"));
  });

  it("signs with RSA, EC and Ed25519 keys so the public key verifies the signature", () => {
    const fixed = { now: () => 1_700_000_000_123, nonce: () => "abc" };
    const input = { method: "POST", url: "https://api.example.com/chat", body: new TextEncoder().encode('{"q":"x"}') };
    for (const [type, algorithm, hash] of [["rsa", "sha256", "sha256"], ["ec", "sha384", "sha384"], ["ed25519", "ed25519", null]] as const) {
      const pair = type === "rsa" ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : type === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
      writeFileSync(join(dir, `${type}.pem`), pair.privateKey.export({ type: "pkcs8", format: "pem" }));
      const signer = requestSigner({ algorithm, signedFields: ["timestamp", "method", "path", "bodySha256"], keyFile: `${type}.pem` }, dir, {}, fixed);
      const headers = signer.headers(input);
      expect(headers["X-Signature-Timestamp"]).toBe("1700000000123");
      const data = signingString(["timestamp", "method", "path", "bodySha256"], { ...input, timestamp: "1700000000123", nonce: "" });
      expect(verify(hash, data, pair.publicKey, Buffer.from(headers["X-Signature"]!, "base64"))).toBe(true);
    }
  });

  it("opens an encrypted key with the passphrase and refuses a key that does not fit the algorithm", () => {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(join(dir, "enc.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "pw-123456" }));
    const signer = requestSigner({ algorithm: "sha256", signedFields: ["method"], keyFile: "enc.pem", passphraseEnv: "KEY_PASS" }, dir, { KEY_PASS: "pw-123456" });
    expect(signer.secrets).toEqual(["pw-123456"]);
    expect(signer.headers({ method: "GET", url: "https://x.example/" })["X-Signature"]).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(() => requestSigner({ algorithm: "sha256", signedFields: ["method"], keyFile: "enc.pem" }, dir, {})).toThrow(/needs passphraseEnv/);
    expect(() => requestSigner({ algorithm: "sha256", signedFields: ["method"], keyFile: "enc.pem", passphraseEnv: "KEY_PASS" }, dir, { KEY_PASS: "wrong" })).toThrow(/does not open with that passphrase|not a PEM private key/);
    expect(() => requestSigner({ algorithm: "ed25519", signedFields: ["method"], keyFile: "enc.pem", passphraseEnv: "KEY_PASS" }, dir, { KEY_PASS: "pw-123456" })).toThrow(/needs an Ed25519 key/);
  });

  it("signs with an HMAC secret into a header template, with a nonce and a timestamp in seconds", () => {
    const signer = requestSigner({ algorithm: "hmac-sha256", secretEnv: "SIG", signedFields: ["timestamp", "nonce", "method", "path"], headerTemplate: "t={{timestamp}},n={{nonce}},v1={{signature}}", timestampUnit: "s", encoding: "hex" }, dir, { SIG: "shared-secret" }, { now: () => 1_700_000_000_999, nonce: () => "n-1" });
    const headers = signer.headers({ method: "get", url: "wss://chat.example.com/ws?room=1" });
    const expected = createHmac("sha256", "shared-secret").update("1700000000\nn-1\nGET\n/ws?room=1").digest("hex");
    expect(headers).toEqual({ "X-Signature": `t=1700000000,n=n-1,v1=${expected}` });
    expect(() => requestSigner({ algorithm: "hmac-sha256", secretEnv: "SIG", signedFields: ["method"] }, dir, {})).toThrow(/SIG is not set/);
  });
});
