import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDeclaredEgressScope } from "./egress-scope-source.js";

describe("declared egress scope", () => {
  it("prefers the context scope", () => expect(resolveDeclaredEgressScope({ contextScope: ["a.test"], env: { ZERO_EGRESS_SCOPE: "b.test" } })).toEqual({ scope: ["a.test"], source: "context" }));
  it("reads a list and a scope file", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-scope-"));
    try {
      const file = join(dir, "scope.txt"); writeFileSync(file, "# targets\nApp.test\n10.0.0.5:8080\n");
      expect(resolveDeclaredEgressScope({ env: { ZERO_EGRESS_SCOPE: "x.test, y.test" } }).scope).toEqual(["x.test", "y.test"]);
      expect(resolveDeclaredEgressScope({ env: { ZERO_EGRESS_SCOPE_FILE: file } })).toMatchObject({ scope: ["app.test", "10.0.0.5:8080"], source: "env" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("warns about an unreadable scope file and ignores it", () => expect(resolveDeclaredEgressScope({ env: { ZERO_EGRESS_SCOPE_FILE: "/nonexistent/scope" } })).toMatchObject({ scope: [], source: "none", warning: expect.stringContaining("ignored") }));
  it("uses the target only for ZERO_EGRESS_PROXY=strict", () => {
    expect(resolveDeclaredEgressScope({ targetEntry: "app.test", env: { ZERO_EGRESS_PROXY: "strict" } })).toEqual({ scope: ["app.test"], source: "target" });
    expect(resolveDeclaredEgressScope({ targetEntry: "app.test", env: {} }).scope).toEqual([]);
    expect(resolveDeclaredEgressScope({ env: { ZERO_EGRESS_PROXY: "strict" } }).scope).toEqual([]);
  });
});
