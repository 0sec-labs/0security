// Licensed under MIT OR Apache-2.0 (see LICENSING.md). Open stub: the enterprise edition replaces this file with the real implementation.
import { editionRequired } from "./edition.js";

export const DSSE_PAYLOAD_TYPE = "application/vnd.in-toto+json";
export interface DsseEnvelope {
  payloadType: string;
  /** Standard base64 of the statement JSON. */
  payload: string;
  signatures: Array<{ keyid: string; sig: string }>;
}
export class EvidenceKeyError extends Error {}

export function dssePae(_payloadType: string, _payload: Buffer): Buffer {
  return editionRequired("Evidence signing");
}
export function evidenceKeyId(_publicKeyDer: Buffer): string {
  return editionRequired("Evidence signing");
}
/** Signs `statementJson` with an Ed25519 private key in PEM. */
export function signEvidenceStatement(_statementJson: string, _privateKeyPem: string): DsseEnvelope {
  return editionRequired("Evidence signing");
}
