import { expect, test } from "vitest";
import { readInventory } from "./inventory-model";

const report = {
  bomFormat: "CycloneDX",
  components: [
    { type: "library", name: "lib", version: "2", licenses: [{ license: { id: "MIT" } }],
      components: [{ type: "library", name: "nested", licenses: [{ expression: "BSD OR MIT" }] }] },
    { type: "cryptographic-asset", name: "ML-KEM", cryptoProperties: { assetType: "algorithm" },
      properties: [{ name: "foxguard:nist-standard", value: "FIPS 203" }] },
    { type: "cryptographic-asset", name: "certificate" },
  ],
};

test("software inventory includes nested components and license expressions", () => {
  expect(readInventory(report, "software")).toEqual([
    { name: "lib", type: "2", detail: "MIT" }, { name: "nested", type: "", detail: "BSD OR MIT" },
  ]);
});

test("crypto inventory reports only declared standards", () => {
  expect(readInventory(report, "crypto")).toEqual([
    { name: "ML-KEM", type: "algorithm", detail: "FIPS 203" },
    { name: "certificate", type: "", detail: "" },
  ]);
});

test("malformed inventories fail instead of showing a clean result", () => {
  for (const value of [null, {}, { components: [] }, { ...report, components: [null] }]) {
    expect(() => readInventory(value, "crypto")).toThrow();
  }
});
