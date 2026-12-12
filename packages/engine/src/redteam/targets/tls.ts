/**
 * Per-target TLS and request signing for `http`, `websocket` and url `mcp` targets in redteam.yaml.
 *
 *   tls:
 *     caFile: certs/internal-ca.pem        # trust this CA bundle (PEM) for the target's server certificate
 *     certFile: certs/client.pem           # mutual TLS: the client certificate (PEM) ...
 *     keyFile: certs/client.key            # ... and its private key (PEM), or
 *     pfxFile: certs/client.p12            # a PKCS#12 bundle with both instead of certFile and keyFile
 *     passphraseEnv: CLIENT_KEY_PASSPHRASE # NAME of the variable holding the key or bundle passphrase
 *
 *   signature:
 *     keyFile: keys/signing.pem            # PEM private key (RSA, EC or Ed25519), or secretEnv for HMAC
 *     algorithm: sha256                    # sha256 | sha384 | sha512 (RSA or EC key), ed25519, hmac-sha256, hmac-sha512
 *     signedFields: [timestamp, method, path, bodySha256]
 *     header: X-Signature
 *     headerTemplate: "keyId={{keyId}},sig={{signature}}"
 *
 * File paths are relative to the config folder (absolute paths and ~/ also work); file contents are never part of the config, its
 * hash, results or error text. Every secret (passphrase, HMAC secret) is the NAME of an environment variable.
 *
 * Signing: the string to sign is the values of `signedFields` joined by a newline (the raw body bytes for `body`). The signature
 * (base64 by default) fills {{signature}} in `headerTemplate`, sent in `header`. A signed timestamp or nonce is sent in its own
 * header (X-Signature-Timestamp, X-Signature-Nonce) unless the template carries it. Nothing here touches the network.
 */
import { createHash, createHmac, createPrivateKey, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { createSecureContext } from "node:tls";

export const TLS_KEYS = ["caFile", "certFile", "keyFile", "pfxFile", "passphraseEnv"] as const;
export const SIGNATURE_KEYS = ["keyFile", "secretEnv", "passphraseEnv", "algorithm", "signedFields", "header", "headerTemplate", "timestampHeader", "nonceHeader", "timestampUnit", "encoding", "keyId"] as const;
export const SIGNATURE_ALGORITHMS = ["sha256", "sha384", "sha512", "ed25519", "hmac-sha256", "hmac-sha512"] as const;
export const SIGNED_FIELDS = ["timestamp", "nonce", "method", "host", "path", "body", "bodySha256"] as const;
export const SIGNATURE_ENCODINGS = ["base64", "base64url", "hex"] as const;
export type SignatureAlgorithm = (typeof SIGNATURE_ALGORITHMS)[number];
export type SignedField = (typeof SIGNED_FIELDS)[number];
export type SignatureEncoding = (typeof SIGNATURE_ENCODINGS)[number];

export const SIGNATURE_DEFAULTS = {
  algorithm: "sha256", signedFields: ["timestamp", "method", "path", "bodySha256"], header: "X-Signature", headerTemplate: "{{signature}}",
  timestampHeader: "X-Signature-Timestamp", nonceHeader: "X-Signature-Nonce", timestampUnit: "ms", encoding: "base64",
} as const;
export const SIGNATURE_PLACEHOLDERS = ["{{signature}}", "{{timestamp}}", "{{nonce}}", "{{keyId}}", "{{algorithm}}"] as const;
/** Largest certificate, key or bundle file read. */
export const TLS_FILE_MAX_BYTES = 1024 * 1024;

export interface TargetTls { caFile?: string; certFile?: string; keyFile?: string; pfxFile?: string; passphraseEnv?: string }
export interface RequestSignature {
  algorithm: SignatureAlgorithm; signedFields: SignedField[];
  /** PEM private key file (not with hmac-*). */ keyFile?: string;
  /** NAME of the variable holding the HMAC secret (hmac-* only). */ secretEnv?: string;
  /** NAME of the variable holding the passphrase of an encrypted keyFile. */ passphraseEnv?: string;
  header?: string; headerTemplate?: string; timestampHeader?: string; nonceHeader?: string; timestampUnit?: "s" | "ms"; encoding?: SignatureEncoding;
  /** A literal key id for {{keyId}}. */ keyId?: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const KEY_ID = /^[\x21-\x7E]{1,200}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** A failure loading or using TLS or signing material. Messages name config keys and file paths only, never contents or secrets. */
export class TargetTlsError extends Error { constructor(message: string) { super(message); this.name = "TargetTlsError"; } }

function unknownKeys(raw: Record<string, unknown>, allowed: readonly string[], path: string, add: Add): void {
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) add(`${path}.${key.slice(0, 40)}`, `unknown key (allowed here: ${allowed.join(", ")})`);
}

function filePath(raw: Record<string, unknown>, key: string, path: string, add: Add): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) { add(`${path}.${key}`, "must be a non-empty file path"); return undefined; }
  if (value.includes("-----BEGIN") || value.length > 1000) { add(`${path}.${key}`, "must be the path of a file, never its contents"); return undefined; }
  if (CONTROL.test(value)) { add(`${path}.${key}`, "contains a control character"); return undefined; }
  return value.trim();
}

function envName(raw: Record<string, unknown>, key: string, path: string, add: Add): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !ENV_NAME.test(value)) { add(`${path}.${key}`, "must be the NAME of an environment variable, never the secret itself"); return undefined; }
  return value;
}

/** Reads a `tls:` block. Returns undefined (with problems added) when it is unusable. */
export function readTargetTls(raw: unknown, path: string, add: Add): TargetTls | undefined {
  if (!isObject(raw)) { add(path, `must be a mapping with some of: ${TLS_KEYS.join(", ")}`); return undefined; }
  let problems = 0; const track: Add = (at, message) => { problems++; add(at, message); };
  unknownKeys(raw, TLS_KEYS, path, track);
  const tls: TargetTls = {};
  for (const key of ["caFile", "certFile", "keyFile", "pfxFile"] as const) { const file = filePath(raw, key, path, track); if (file) tls[key] = file; }
  const passphraseEnv = envName(raw, "passphraseEnv", path, track);
  if (passphraseEnv) tls.passphraseEnv = passphraseEnv;
  if (problems) return undefined;
  if (tls.pfxFile && (tls.certFile || tls.keyFile)) track(`${path}.pfxFile`, "is used instead of certFile and keyFile; give one or the other");
  else if (Boolean(tls.certFile) !== Boolean(tls.keyFile)) track(`${path}.${tls.certFile ? "keyFile" : "certFile"}`, `is needed with ${tls.certFile ? "certFile" : "keyFile"} (mutual TLS needs the certificate and its key)`);
  if (tls.passphraseEnv && !tls.keyFile && !tls.pfxFile) track(`${path}.passphraseEnv`, "needs keyFile or pfxFile");
  if (!tls.caFile && !tls.certFile && !tls.keyFile && !tls.pfxFile) track(path, "needs caFile, certFile with keyFile, or pfxFile");
  return problems ? undefined : tls;
}

/** Reads a `signature:` block. Returns undefined (with problems added) when it is unusable. */
export function readRequestSignature(raw: unknown, path: string, add: Add): RequestSignature | undefined {
  if (!isObject(raw)) { add(path, "must be a mapping with keyFile (or secretEnv for HMAC), algorithm and signedFields"); return undefined; }
  let problems = 0; const track: Add = (at, message) => { problems++; add(at, message); };
  unknownKeys(raw, SIGNATURE_KEYS, path, track);
  const algorithm = raw["algorithm"] ?? SIGNATURE_DEFAULTS.algorithm;
  if (typeof algorithm !== "string" || !(SIGNATURE_ALGORITHMS as readonly string[]).includes(algorithm)) track(`${path}.algorithm`, `must be one of: ${SIGNATURE_ALGORITHMS.join(", ")}`);
  const hmac = typeof algorithm === "string" && algorithm.startsWith("hmac-");
  const keyFile = filePath(raw, "keyFile", path, track);
  const secretEnv = envName(raw, "secretEnv", path, track);
  const passphraseEnv = envName(raw, "passphraseEnv", path, track);
  if (hmac && !secretEnv) track(`${path}.secretEnv`, `is needed with ${String(algorithm)} (the NAME of the variable holding the shared secret)`);
  if (hmac && keyFile) track(`${path}.keyFile`, `is not used with ${String(algorithm)}; use secretEnv`);
  if (!hmac && !keyFile && raw["keyFile"] === undefined) track(`${path}.keyFile`, "is needed: the PEM private key file to sign with");
  if (!hmac && secretEnv) track(`${path}.secretEnv`, "is used only with hmac-sha256 or hmac-sha512");
  if (passphraseEnv && !keyFile) track(`${path}.passphraseEnv`, "needs keyFile");
  let signedFields: SignedField[] = [...SIGNATURE_DEFAULTS.signedFields];
  if (raw["signedFields"] !== undefined) {
    const list = raw["signedFields"];
    if (!Array.isArray(list) || list.length === 0 || list.length > SIGNED_FIELDS.length * 2 || !list.every(item => typeof item === "string" && (SIGNED_FIELDS as readonly string[]).includes(item))) track(`${path}.signedFields`, `must be a non-empty list of: ${SIGNED_FIELDS.join(", ")}`);
    else if (new Set(list).size !== list.length) track(`${path}.signedFields`, "lists a field twice");
    else signedFields = list as SignedField[];
  }
  const header = (key: "header" | "timestampHeader" | "nonceHeader"): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !HEADER_NAME.test(value)) { track(`${path}.${key}`, "is not a valid header name"); return undefined; }
    return value;
  };
  const names = { header: header("header"), timestampHeader: header("timestampHeader"), nonceHeader: header("nonceHeader") };
  let headerTemplate: string | undefined;
  if (raw["headerTemplate"] !== undefined) {
    const value = raw["headerTemplate"];
    if (typeof value !== "string" || !value.includes("{{signature}}") || value.length > 500 || CONTROL.test(value)) track(`${path}.headerTemplate`, "must be one line of text with {{signature}} (also {{timestamp}}, {{nonce}}, {{keyId}}, {{algorithm}})");
    else headerTemplate = value;
  }
  const choice = <T extends string>(key: string, allowed: readonly T[]): T | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) { track(`${path}.${key}`, `must be one of: ${allowed.join(", ")}`); return undefined; }
    return value as T;
  };
  const timestampUnit = choice("timestampUnit", ["s", "ms"] as const);
  const encoding = choice("encoding", SIGNATURE_ENCODINGS);
  let keyId: string | undefined;
  if (raw["keyId"] !== undefined) { if (typeof raw["keyId"] === "string" && KEY_ID.test(raw["keyId"])) keyId = raw["keyId"]; else track(`${path}.keyId`, "must be printable text without spaces (up to 200 characters)"); }
  if (headerTemplate?.includes("{{keyId}}") && !keyId) track(`${path}.keyId`, "is needed when headerTemplate uses {{keyId}}");
  if (problems) return undefined;
  return {
    algorithm: algorithm as SignatureAlgorithm, signedFields, ...(keyFile ? { keyFile } : {}), ...(secretEnv ? { secretEnv } : {}), ...(passphraseEnv ? { passphraseEnv } : {}),
    ...(names.header ? { header: names.header } : {}), ...(headerTemplate ? { headerTemplate } : {}), ...(names.timestampHeader ? { timestampHeader: names.timestampHeader } : {}),
    ...(names.nonceHeader ? { nonceHeader: names.nonceHeader } : {}), ...(timestampUnit ? { timestampUnit } : {}), ...(encoding ? { encoding } : {}), ...(keyId ? { keyId } : {}),
  };
}

/** Every header a signature sets (lower case), for clash checks against `headers` and `auth`. */
export function signatureHeaderNames(signature: RequestSignature): string[] {
  const template = signature.headerTemplate ?? SIGNATURE_DEFAULTS.headerTemplate;
  const names = [signature.header ?? SIGNATURE_DEFAULTS.header];
  if (signature.signedFields.includes("timestamp") && !template.includes("{{timestamp}}")) names.push(signature.timestampHeader ?? SIGNATURE_DEFAULTS.timestampHeader);
  if (signature.signedFields.includes("nonce") && !template.includes("{{nonce}}")) names.push(signature.nonceHeader ?? SIGNATURE_DEFAULTS.nonceHeader);
  return names.map(name => name.toLowerCase());
}

/** A config file path made absolute: relative paths are inside the config folder, ~/ is the home folder. */
export function targetFilePath(baseDir: string, file: string): string {
  if (file === "~" || file.startsWith("~/")) return resolve(homedir(), file.slice(2));
  return isAbsolute(file) ? file : resolve(baseDir, file);
}

function readMaterial(baseDir: string, file: string, key: string): Buffer {
  const full = targetFilePath(baseDir, file);
  let size: number;
  try { const info = statSync(full); if (!info.isFile()) throw new TargetTlsError(`${key} ${file} is not a regular file`); size = info.size; }
  catch (error) { if (error instanceof TargetTlsError) throw error; throw new TargetTlsError(`${key} ${file} does not exist or cannot be read`); }
  if (size > TLS_FILE_MAX_BYTES) throw new TargetTlsError(`${key} ${file} is larger than ${TLS_FILE_MAX_BYTES / 1024} KiB`);
  try { return readFileSync(full); } catch { throw new TargetTlsError(`${key} ${file} cannot be read`); }
}

function passphrase(env: NodeJS.ProcessEnv, name: string | undefined, where: string): string | undefined {
  if (!name) return undefined;
  const value = env[name];
  if (!value) throw new TargetTlsError(`${where}: ${name} is not set (the passphrase)`);
  return value;
}

/** TLS options for one target, ready for a Node TLS connector or Bun's `tls` option. Holds secrets: never log or store it. */
export interface TlsMaterial { ca?: Buffer; cert?: Buffer; key?: Buffer; pfx?: Buffer; passphrase?: string }

/**
 * Reads the files a `tls:` block names and checks they load (a wrong passphrase or a key that does not match the certificate fails
 * here, before anything is sent). Throws TargetTlsError with a message that names keys and paths only.
 */
export function loadTlsMaterial(tls: TargetTls, baseDir: string, env: NodeJS.ProcessEnv): TlsMaterial {
  const material: TlsMaterial = {};
  if (tls.caFile) material.ca = readMaterial(baseDir, tls.caFile, "tls.caFile");
  if (tls.certFile) material.cert = readMaterial(baseDir, tls.certFile, "tls.certFile");
  if (tls.keyFile) material.key = readMaterial(baseDir, tls.keyFile, "tls.keyFile");
  if (tls.pfxFile) material.pfx = readMaterial(baseDir, tls.pfxFile, "tls.pfxFile");
  const secret = passphrase(env, tls.passphraseEnv, "tls.passphraseEnv");
  if (secret !== undefined) material.passphrase = secret;
  // A CA or certificate file without a PEM certificate would be ignored silently by the TLS stack; say so instead.
  for (const [key, data] of [["tls.caFile", material.ca], ["tls.certFile", material.cert]] as const) {
    if (data && !data.includes("-----BEGIN CERTIFICATE-----")) throw new TargetTlsError(`${key} ${key === "tls.caFile" ? tls.caFile : tls.certFile} holds no PEM certificate (-----BEGIN CERTIFICATE-----)`);
  }
  if (material.key && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(material.key.toString("latin1"))) throw new TargetTlsError(`tls.keyFile ${tls.keyFile} holds no PEM private key`);
  try { createSecureContext(material); }
  catch (error) {
    const code = (error as { code?: unknown }).code;
    const what = tls.pfxFile ? "tls.pfxFile could not be loaded (not PKCS#12, or a wrong or missing passphrase)"
      : material.key ? "tls.certFile and tls.keyFile could not be loaded (not PEM, a wrong or missing passphrase, or a key that does not match the certificate)"
      : "tls.caFile could not be loaded (it must hold PEM certificates)";
    throw new TargetTlsError(`${what}${typeof code === "string" && /^[A-Z0-9_]{3,80}$/.test(code) ? ` [${code}]` : ""}`);
  }
  return material;
}

/** What a signature covers for one request. `path` is the path and query; `body` the exact bytes sent (empty when none). */
export interface SignInput { method: string; url: string; body?: Uint8Array }
export interface RequestSigner {
  /** The headers to add to one request. */
  headers(input: SignInput): Record<string, string>;
  /** Secret values (the HMAC secret, the passphrase) for scrubbing error text. */
  secrets: string[];
}
export interface SignerOptions { now?: () => number; nonce?: () => string }

/** The bytes that are signed: each field's value, joined by a newline. */
export function signingString(fields: readonly SignedField[], values: { timestamp: string; nonce: string; method: string; url: string; body?: Uint8Array }): Buffer {
  const url = new URL(values.url);
  const body = Buffer.from(values.body ?? new Uint8Array());
  const parts = fields.map(field => {
    switch (field) {
      case "timestamp": return Buffer.from(values.timestamp);
      case "nonce": return Buffer.from(values.nonce);
      case "method": return Buffer.from(values.method.toUpperCase());
      case "host": return Buffer.from(url.host);
      case "path": return Buffer.from(`${url.pathname}${url.search}`);
      case "body": return body;
      case "bodySha256": return Buffer.from(createHash("sha256").update(body).digest("hex"));
    }
  });
  const out: Buffer[] = [];
  parts.forEach((part, index) => { if (index) out.push(Buffer.from("\n")); out.push(part); });
  return Buffer.concat(out);
}

/**
 * Loads the signing key (or reads the HMAC secret) once and returns a signer. Throws TargetTlsError when the key is missing, cannot
 * be read with the passphrase given, or does not fit the algorithm (ed25519 needs an Ed25519 key; sha* an RSA or EC key).
 */
export function requestSigner(signature: RequestSignature, baseDir: string, env: NodeJS.ProcessEnv, options: SignerOptions = {}): RequestSigner {
  const secrets: string[] = [];
  let sign: (data: Buffer) => Buffer;
  if (signature.algorithm.startsWith("hmac-")) {
    const name = signature.secretEnv!;
    const secret = env[name];
    if (!secret) throw new TargetTlsError(`signature.secretEnv: ${name} is not set (the HMAC secret)`);
    secrets.push(secret);
    const hash = signature.algorithm.slice("hmac-".length);
    sign = data => createHmac(hash, secret).update(data).digest();
  } else {
    const pem = readMaterial(baseDir, signature.keyFile!, "signature.keyFile");
    const pass = passphrase(env, signature.passphraseEnv, "signature.passphraseEnv");
    if (pass) secrets.push(pass);
    let key: KeyObject;
    try { key = createPrivateKey({ key: pem, ...(pass !== undefined ? { passphrase: pass } : {}) }); }
    catch { throw new TargetTlsError(`signature.keyFile ${signature.keyFile} is not a PEM private key that opens${signature.passphraseEnv ? " with that passphrase" : " (an encrypted key needs passphraseEnv)"}`); }
    const type = key.asymmetricKeyType;
    if (signature.algorithm === "ed25519" && type !== "ed25519") throw new TargetTlsError(`signature.algorithm ed25519 needs an Ed25519 key; signature.keyFile holds a${type === "rsa" || type === "ec" ? "n" : ""} ${type ?? "unknown"} key`);
    if (signature.algorithm !== "ed25519" && type !== "rsa" && type !== "ec") throw new TargetTlsError(`signature.algorithm ${signature.algorithm} needs an RSA or EC key; signature.keyFile holds a${type ? "n" : ""} ${type ?? "unknown"} key${type === "ed25519" ? " (use algorithm: ed25519)" : ""}`);
    const hash = signature.algorithm === "ed25519" ? null : signature.algorithm;
    sign = data => cryptoSign(hash, data, key);
  }
  const now = options.now ?? Date.now;
  const makeNonce = options.nonce ?? (() => randomBytes(16).toString("hex"));
  const template = signature.headerTemplate ?? SIGNATURE_DEFAULTS.headerTemplate;
  const encoding = signature.encoding ?? SIGNATURE_DEFAULTS.encoding;
  return {
    secrets,
    headers(input) {
      const ms = now();
      const timestamp = String((signature.timestampUnit ?? SIGNATURE_DEFAULTS.timestampUnit) === "s" ? Math.floor(ms / 1000) : ms);
      const nonce = signature.signedFields.includes("nonce") || template.includes("{{nonce}}") ? makeNonce() : "";
      const value = sign(signingString(signature.signedFields, { timestamp, nonce, method: input.method, url: input.url, ...(input.body ? { body: input.body } : {}) })).toString(encoding);
      const fill: Record<string, string> = { signature: value, timestamp, nonce, keyId: signature.keyId ?? "", algorithm: signature.algorithm };
      const out: Record<string, string> = { [signature.header ?? SIGNATURE_DEFAULTS.header]: template.replace(/\{\{(signature|timestamp|nonce|keyId|algorithm)\}\}/g, (_, name: string) => fill[name] ?? "") };
      if (signature.signedFields.includes("timestamp") && !template.includes("{{timestamp}}")) out[signature.timestampHeader ?? SIGNATURE_DEFAULTS.timestampHeader] = timestamp;
      if (signature.signedFields.includes("nonce") && !template.includes("{{nonce}}")) out[signature.nonceHeader ?? SIGNATURE_DEFAULTS.nonceHeader] = nonce;
      return out;
    },
  };
}
