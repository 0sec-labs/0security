/**
 * Offline check of a signed central policy bundle. The envelope is JSON around the policy document:
 *   { "format": "0-central-policy/1", "version": 7, "issuedAt": "<ISO UTC>", "expiresAt": "<ISO UTC>",
 *     "policy": "<base64 of the policy document JSON>", "signature": "<base64 Ed25519>" }
 * The signature covers `0-central-policy/1\n<version>\n<issuedAt>\n<expiresAt>\n` followed by the exact policy bytes, so the
 * version, both times and every byte of the policy are signed. Keys are the ones the operator pinned (see policy-bundle/load.ts).
 */
import { createHash, verify } from "node:crypto";
import { parseTrustedKey, type TrustedKey } from "../policy-bundle/index.js";
import { parsePolicyDocument, PolicyDocumentError, type PolicyDocument } from "./schema.js";

export { parseTrustedKey, type TrustedKey };
export const CENTRAL_BUNDLE_FORMAT = "0-central-policy/1";
export const MAX_CENTRAL_BUNDLE_BYTES = 512 * 1024;
/** How far `issuedAt` may be ahead of this machine's clock before the bundle is refused. */
export const CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/** `integrity`: signature, format or content problems. `rollback`: older than what was applied. `unreachable`: no answer from the endpoint. `refused`: the endpoint said no. `expired`, `unlicensed`, `config`: as named. */
export type CentralPolicyFailure = "integrity" | "rollback" | "expired" | "unreachable" | "refused" | "unlicensed" | "config" | "pin";
export class CentralPolicyError extends Error {
  constructor(readonly kind: CentralPolicyFailure, message: string) { super(message); }
}

export interface VerifiedCentralBundle {
  signedEnvelope: string;
  version: number; issuedAt: string; expiresAt: string; keyId: string; digest: string; document: PolicyDocument;
  /** True when `expiresAt` has passed on this machine's clock. The signature is still valid; the caller decides what that means. */
  expired: boolean;
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function centralSignedBytes(version: number, issuedAt: string, expiresAt: string, policy: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${CENTRAL_BUNDLE_FORMAT}\n${version}\n${issuedAt}\n${expiresAt}\n`, "utf8"), policy]);
}

const integrity = (message: string) => new CentralPolicyError("integrity", message);

export function verifyCentralBundle(content: string, keys: readonly TrustedKey[], now: Date = new Date()): VerifiedCentralBundle {
  if (!keys.length) throw new CentralPolicyError("config", "No policy key is pinned; set ZERO_POLICY_KEY or ZERO_POLICY_KEY_FILE to the Ed25519 public key your policy server signs with.");
  if (Buffer.byteLength(content) > MAX_CENTRAL_BUNDLE_BYTES) throw integrity("The policy bundle is too large.");
  let raw: unknown;
  try { raw = JSON.parse(content); } catch { throw integrity("The policy bundle is not valid JSON."); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw integrity("The policy bundle must be a JSON object.");
  const b = raw as Record<string, unknown>;
  if (b.format !== CENTRAL_BUNDLE_FORMAT) throw integrity(`The policy bundle format must be ${CENTRAL_BUNDLE_FORMAT}.`);
  if (typeof b.version !== "number" || !Number.isSafeInteger(b.version) || b.version < 1) throw integrity("The policy bundle version must be a positive integer.");
  for (const field of ["issuedAt", "expiresAt"] as const) if (typeof b[field] !== "string" || !ISO.test(b[field] as string) || Number.isNaN(Date.parse(b[field] as string))) throw integrity(`The policy bundle ${field} must be an ISO 8601 UTC time such as 2026-01-31T12:00:00Z.`);
  if (typeof b.policy !== "string" || !b.policy || !B64.test(b.policy)) throw integrity("The policy bundle policy must be base64 text.");
  if (typeof b.signature !== "string" || !B64.test(b.signature)) throw integrity("The policy bundle signature must be base64.");
  const issuedAt = b.issuedAt as string, expiresAt = b.expiresAt as string;
  const policy = Buffer.from(b.policy, "base64");
  const signature = Buffer.from(b.signature, "base64");
  const message = centralSignedBytes(b.version, issuedAt, expiresAt, policy);
  const match = signature.length === 64 ? keys.find(k => verify(null, message, k.key, signature)) : undefined;
  if (!match) throw integrity("The policy bundle signature does not match the pinned key; it was not used.");
  // Only signed, parsed content is looked at past this point.
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) throw integrity("The policy bundle expires before it was issued.");
  if (Date.parse(issuedAt) - now.getTime() > CLOCK_SKEW_MS) throw integrity("The policy bundle was issued in the future; check this machine's clock.");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(policy); } catch { throw integrity("The policy is not valid UTF-8."); }
  let document: PolicyDocument;
  try { document = parsePolicyDocument(text); } catch (error) { throw integrity(error instanceof PolicyDocumentError ? error.message : "The policy document could not be read."); }
  return { signedEnvelope: JSON.stringify({ format: CENTRAL_BUNDLE_FORMAT, version: b.version, issuedAt, expiresAt, policy: b.policy, signature: b.signature }),
    version: b.version, issuedAt, expiresAt, keyId: match.id, digest: createHash("sha256").update(policy).digest("hex"), document, expired: Date.parse(expiresAt) <= now.getTime() };
}
