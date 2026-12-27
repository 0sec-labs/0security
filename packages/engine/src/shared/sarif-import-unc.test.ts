import { describe, expect, it } from "vitest";
import { parseSarif, repoRelativePath } from "./sarif-import.js";

describe("sarif-import UNC handling", () => {
  it("rejects external UNC file:// URIs and strips matching UNC roots", () => {
    expect(repoRelativePath("file://fileserver/share/secret.ts")).toBeUndefined();
    expect(repoRelativePath("file://fileserver/share/repo/src/a.ts", ["\\\\fileserver\\share\\repo"])).toBe("src/a.ts");
    const parsed = parseSarif(
      JSON.stringify({
        version: "2.1.0",
        runs: [
          {
            originalUriBaseIds: { SRCROOT: { uri: "\\\\fileserver\\share\\repo\\" } },
            results: [
              {
                ruleId: "r",
                message: { text: "m" },
                locations: [{ physicalLocation: { artifactLocation: { uri: "file://fileserver/share/repo/src/a.ts" } } }],
              },
            ],
          },
        ],
      }),
    );
    expect(parsed.findings[0]?.path).toBe("src/a.ts");
  });
});
