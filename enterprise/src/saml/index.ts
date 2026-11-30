// Licensed under MIT OR Apache-2.0 (see LICENSING.md). Open stub: the enterprise edition replaces this file with the real implementation.
import { editionRequired } from "../edition.js";

export type SignatureRequirement = "assertion" | "either";
export interface IdpMetadata {
  entityId: string;
  /** HTTP-Redirect single sign-on endpoint. */
  ssoUrl: string;
  /** PEM certificates the identity provider signs with. */
  certificates: string[];
}
export interface SamlSettings {
  entityId: string;
  acsUrl: string;
  idp: IdpMetadata;
  requireSignature?: SignatureRequirement;
  clockSkewMs?: number;
}
export interface SamlIdentity {
  nameId: string;
  issuer: string;
  assertionId: string;
  /** Every string value of every attribute, by attribute name. */
  attributes: Record<string, string[]>;
}
export interface SamlStart {
  url: string;
  relayState: string;
}
export type SamlFailure = "xml-too-large" | "xml-unsafe" | "xml-dtd" | "xml-comment" | "weak-algorithm" | "bad-request" | "unknown-relay-state" | "pending-full" | "verification" | "assertion-invalid" | "metadata" | "config";

export class SamlError extends Error {
  readonly reason: SamlFailure;
  readonly statusCode: number;
  constructor(reason: SamlFailure, message: string, statusCode = 400) {
    super(message);
    this.name = "SamlError";
    this.reason = reason;
    this.statusCode = statusCode;
  }
}

export interface SamlServiceProvider {
  readonly settings: SamlSettings;
  metadataXml(): string;
  begin(binding: string, client?: string): Promise<SamlStart>;
  consume(form: { SAMLResponse?: unknown; RelayState?: unknown }): Promise<{ identity: SamlIdentity; binding: string }>;
}
export const SamlServiceProvider: new (settings: SamlSettings, options?: { now?: () => number }) => SamlServiceProvider = class {
  constructor() {
    editionRequired("SAML sign-in");
  }
} as never;

export function parseIdpMetadata(_xml: string): IdpMetadata {
  return editionRequired("SAML sign-in");
}
