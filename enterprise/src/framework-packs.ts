// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Signed framework packs: extra red-team framework presets (an organisation's own control lists, such as an internal AI policy)
// that 0security signs offline with a license key (enterprise/tools/sign-framework-pack.mjs). A pack file is
//   { "type": "0security.framework-pack", "v": 1, "payload": base64(body JSON), "keyid": "k2", "sig": base64(Ed25519 over the payload bytes) }
// and the body is { "id", "version", "issued", "frameworks": Framework[] } with Framework as in
// packages/engine/src/redteam/frameworks/types.ts. Verification is local math against the license public keys; this module opens
// no network connection. It knows nothing of the engine: the caller passes the ids it must not shadow and registers the result.
import { createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { PRODUCTION_PUBLIC_KEYS, type PublicKeys } from "./license.js";

declare const __ZERO_TEST_LICENSE_PUBKEY__: string | undefined;

export const FRAMEWORK_PACK_TYPE = "0security.framework-pack";
/** A pack is a few control lists; anything bigger is refused before it is parsed. */
export const MAX_FRAMEWORK_PACK_BYTES = 2 * 1024 * 1024;

export class FrameworkPackError extends Error {}

export type PackVerification = "verified-primary" | "verified-secondary" | "unverified";
const VERIFICATIONS: readonly PackVerification[] = ["verified-primary", "verified-secondary", "unverified"];

/** Mirrors the engine's FrameworkControl. */
export interface PackFrameworkControl { id: string; title: string; generators?: string[]; areas?: string[]; note?: string; rationale?: string }
/** Mirrors the engine's Framework. */
export interface PackFramework {
  id: string;
  name: string;
  version: string;
  source: { url: string; retrieved: string; note?: string };
  verification: PackVerification;
  verificationNote?: string;
  catalogTagFramework?: string;
  controls: PackFrameworkControl[];
}

export interface FrameworkPack {
  id: string;
  version: string;
  issued: string;
  /** The key id that signed it. */
  keyid: string;
  frameworks: PackFramework[];
}

export interface PackOptions {
  /** Public keys by id; defaults to the production license keys. */
  keys?: PublicKeys;
  /** Framework ids already defined (the built-in presets); a pack that repeats one is refused. */
  reservedIds?: readonly string[];
}

const FRAMEWORK_ID = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
const PACK_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function trustedKeys(keys: PublicKeys): PublicKeys {
  const testPubkey = typeof __ZERO_TEST_LICENSE_PUBKEY__ === "string" && __ZERO_TEST_LICENSE_PUBKEY__.length > 0 ? __ZERO_TEST_LICENSE_PUBKEY__ : "";
  return keys === PRODUCTION_PUBLIC_KEYS && testPubkey ? { ...PRODUCTION_PUBLIC_KEYS, "test-e2e-1": testPubkey } : keys;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 2000): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const optionalText = (value: unknown, max = 4000): boolean => value === undefined || text(value, max);
const strings = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.length <= 500 && value.every(item => text(item, 200)));

function checkControl(control: unknown, where: string): PackFrameworkControl {
  if (!isObject(control)) throw new FrameworkPackError(`${where} is not an object`);
  if (!text(control.id, 120) || !text(control.title, 500)) throw new FrameworkPackError(`${where} needs an id and a title`);
  if (!strings(control.generators) || !strings(control.areas)) throw new FrameworkPackError(`${where} has generators or areas that are not lists of names`);
  if (!optionalText(control.note) || !optionalText(control.rationale)) throw new FrameworkPackError(`${where} has a note or rationale that is not text`);
  const out: PackFrameworkControl = { id: control.id, title: control.title };
  if (control.generators) out.generators = [...(control.generators as string[])];
  if (control.areas) out.areas = [...(control.areas as string[])];
  if (control.note !== undefined) out.note = control.note as string;
  if (control.rationale !== undefined) out.rationale = control.rationale as string;
  return out;
}

function checkFramework(value: unknown, index: number): PackFramework {
  const where = `framework ${index + 1}`;
  if (!isObject(value)) throw new FrameworkPackError(`${where} is not an object`);
  if (typeof value.id !== "string" || !FRAMEWORK_ID.test(value.id)) throw new FrameworkPackError(`${where} has no valid id (lower case letters, digits and : . _ -)`);
  const label = `framework ${value.id}`;
  if (!text(value.name, 300) || !text(value.version, 200)) throw new FrameworkPackError(`${label} needs a name and a version`);
  const source = value.source;
  if (!isObject(source) || typeof source.url !== "string" || !/^https:\/\/\S+$/.test(source.url) || typeof source.retrieved !== "string" || !DATE.test(source.retrieved) || !optionalText(source.note)) {
    throw new FrameworkPackError(`${label} needs a source with an https url and a retrieved date`);
  }
  if (!VERIFICATIONS.includes(value.verification as PackVerification)) throw new FrameworkPackError(`${label} has verification "${String(value.verification)}"; use ${VERIFICATIONS.join(", ")}`);
  if (!optionalText(value.verificationNote) || !optionalText(value.catalogTagFramework, 200)) throw new FrameworkPackError(`${label} has a verification note or tag framework that is not text`);
  if (!Array.isArray(value.controls) || value.controls.length === 0 || value.controls.length > 1000) throw new FrameworkPackError(`${label} needs a list of 1 to 1000 controls`);
  const controls = value.controls.map((control, i) => checkControl(control, `${label} control ${i + 1}`));
  const ids = new Set<string>();
  for (const control of controls) {
    if (ids.has(control.id)) throw new FrameworkPackError(`${label} lists control ${control.id} twice`);
    ids.add(control.id);
  }
  const out: PackFramework = {
    id: value.id, name: value.name, version: value.version,
    source: { url: source.url, retrieved: source.retrieved, ...(source.note !== undefined ? { note: source.note as string } : {}) },
    verification: value.verification as PackVerification, controls,
  };
  if (value.verificationNote !== undefined) out.verificationNote = value.verificationNote as string;
  if (value.catalogTagFramework !== undefined) out.catalogTagFramework = value.catalogTagFramework as string;
  return out;
}

/** Checks the signature and the shape of a pack file's text. Throws FrameworkPackError with a plain reason; never returns a partial pack. */
export function verifyFrameworkPack(fileText: string, options: PackOptions = {}): FrameworkPack {
  if (Buffer.byteLength(fileText, "utf8") > MAX_FRAMEWORK_PACK_BYTES) throw new FrameworkPackError(`the pack is larger than ${MAX_FRAMEWORK_PACK_BYTES} bytes`);
  let envelope: unknown;
  try { envelope = JSON.parse(fileText); } catch { throw new FrameworkPackError("the pack is not JSON"); }
  if (!isObject(envelope) || envelope.type !== FRAMEWORK_PACK_TYPE) throw new FrameworkPackError(`the file is not a framework pack (type ${FRAMEWORK_PACK_TYPE})`);
  if (envelope.v !== 1) throw new FrameworkPackError(`pack format version ${String(envelope.v)} is not supported by this build`);
  if (typeof envelope.payload !== "string" || !BASE64.test(envelope.payload) || typeof envelope.sig !== "string" || !BASE64.test(envelope.sig) || typeof envelope.keyid !== "string") {
    throw new FrameworkPackError("the pack needs a base64 payload, a base64 sig and a keyid");
  }
  const keys = trustedKeys(options.keys ?? PRODUCTION_PUBLIC_KEYS);
  const publicKey = Object.prototype.hasOwnProperty.call(keys, envelope.keyid) ? keys[envelope.keyid] : undefined;
  if (!publicKey) throw new FrameworkPackError(`the pack is signed with key "${envelope.keyid}", which this build does not trust`);
  const payload = Buffer.from(envelope.payload, "base64");
  let good = false;
  try {
    good = verify(null, payload, createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }), Buffer.from(envelope.sig, "base64"));
  } catch {
    good = false;
  }
  if (!good) throw new FrameworkPackError("the pack signature does not verify; the file was changed or not signed by 0security");

  let body: unknown;
  try { body = JSON.parse(payload.toString("utf8")); } catch { throw new FrameworkPackError("the signed payload is not JSON"); }
  if (!isObject(body)) throw new FrameworkPackError("the signed payload is not an object");
  if (typeof body.id !== "string" || !PACK_ID.test(body.id) || !text(body.version, 100) || typeof body.issued !== "string" || !DATE.test(body.issued)) {
    throw new FrameworkPackError("the pack needs an id, a version and an issued date");
  }
  if (!Array.isArray(body.frameworks) || body.frameworks.length === 0 || body.frameworks.length > 50) throw new FrameworkPackError("the pack needs a list of 1 to 50 frameworks");
  const frameworks = body.frameworks.map(checkFramework);
  const reserved = new Set((options.reservedIds ?? []).map(id => id.toLowerCase()));
  const seen = new Set<string>();
  for (const framework of frameworks) {
    if (reserved.has(framework.id)) throw new FrameworkPackError(`the pack defines ${framework.id}, which is already a built-in framework`);
    if (seen.has(framework.id)) throw new FrameworkPackError(`the pack defines ${framework.id} twice`);
    seen.add(framework.id);
  }
  return { id: body.id, version: body.version, issued: body.issued, keyid: envelope.keyid, frameworks };
}

/** Reads and verifies one pack file. The size is checked before the file is read. */
export function readFrameworkPackFile(path: string, options: PackOptions = {}): FrameworkPack {
  let size: number;
  try { size = statSync(path).size; } catch { throw new FrameworkPackError(`cannot read the pack file ${path}`); }
  if (size > MAX_FRAMEWORK_PACK_BYTES) throw new FrameworkPackError(`the pack file ${path} is larger than ${MAX_FRAMEWORK_PACK_BYTES} bytes`);
  let fileText: string;
  try { fileText = readFileSync(path, "utf8"); } catch { throw new FrameworkPackError(`cannot read the pack file ${path}`); }
  try {
    return verifyFrameworkPack(fileText, options);
  } catch (error) {
    if (error instanceof FrameworkPackError) throw new FrameworkPackError(`${path}: ${error.message}`);
    throw error;
  }
}
