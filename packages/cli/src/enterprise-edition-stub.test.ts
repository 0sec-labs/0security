// The open build has no paid code. Every paid entry point must refuse with the edition message, not crash or pretend.
import { describe, expect, it } from "vitest";

import { EDITION_INCLUDED, auditProofExport, auditPrune, evidenceSigningRefusal, featureMode, hasFeature, requireFeature, samlLicensed, signEvidence } from "./enterprise-bridge.js";
import { hasFindingsServer, parseIngestBody } from "./findings-server-bridge.js";
import { hasHighAvailability, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";

describe.skipIf(EDITION_INCLUDED)("the open build without the enterprise edition", () => {
  it("treats every feature of the edition as unavailable even with a valid license, and says what is missing", () => {
    const restore = applyTestLicense(["saml", "scim", "ha", "findings-server", "evidence-signing", "audit-chain", "retention", "rbac"]);
    try {
      expect(samlLicensed()).toBe(false);
      expect(hasFindingsServer()).toBe(false);
      expect(hasHighAvailability()).toBe(false);
      for (const name of ["saml", "scim", "ha", "findings-server", "evidence-signing", "audit-chain", "retention"] as const) {
        expect(featureMode(name), name).toBe("none");
        expect(requireFeature(name), name).toMatch(/enterprise edition/);
      }
      expect(evidenceSigningRefusal()).toMatch(/enterprise edition/);
      // The role gate is open code and keeps working with a key.
      expect(hasFeature("rbac")).toBe(true);
    } finally {
      restore();
    }
  });

  it("throws the edition error when paid code is called anyway", () => {
    expect(() => signEvidence("{}", "key")).toThrow(/enterprise edition/);
    expect(() => parseIngestBody("{}")).toThrow(/enterprise edition/);
    expect(() => auditProofExport({} as never, {}, {} as never)).toThrow(/enterprise edition/);
    expect(() => auditPrune({} as never, {}, {} as never)).toThrow(/enterprise edition/);
  });

  it("opens no shared database: with none named the single-node store stays, and no license can change that", async () => {
    await expect(openHaSessionStore({})).resolves.toBeNull();
  });
});
