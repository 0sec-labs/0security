// Licensed under MIT OR Apache-2.0 (see LICENSING.md).
//
// Whether this build contains the paid edition. This repository ships the open build: the paid features
// (shared findings server, SAML, SCIM, evidence signing, audit chain export and retention, high availability)
// are implemented in a separate closed package that replaces the stub files in this folder when the enterprise
// edition is built. In the open build those features are unavailable even with a valid license key, because
// there is nothing here for the key to unlock. The enterprise build replaces this file with EDITION_INCLUDED = true.
export const EDITION_INCLUDED: boolean = false;

/** The license features whose code lives in the enterprise edition. `rbac` is not listed: its gate is open code. */
export const EDITION_FEATURES: readonly string[] = ["findings-server", "scim", "saml", "evidence-signing", "audit-chain", "retention", "ha"];

export const EDITION_REQUIRED_MESSAGE = "This build does not include the 0security enterprise edition. Get the enterprise edition at https://0.security/enterprise/";

export class EditionRequiredError extends Error {
  override readonly name = "EditionRequiredError";
  constructor(what: string) {
    super(`${what} is part of the 0security enterprise edition. ${EDITION_REQUIRED_MESSAGE}`);
  }
}

/** Used by the stub files: the paid code is not in this build. */
export function editionRequired(what: string): never {
  throw new EditionRequiredError(what);
}
