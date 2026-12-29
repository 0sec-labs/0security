import { describe, expect, it } from "vitest";
import { agentConfigToSarif } from "../agentconfig/sarif.js";
import { parseSarif, repoRelativePath } from "./sarif-import.js";

describe("sarif-import scheme check ordering", () => {
  it("round-trips POSIX paths with percent-encoded colon in first segment", () => {
    const sarif = agentConfigToSarif(
      [{ ruleId: "r", severity: "high", message: "m", file: "team:prod/.cursor/mcp.json", line: 1, heuristic: false, cwe: [] }],
      { toolVersion: "0" },
    );
    expect(parseSarif(JSON.stringify(sarif)).findings[0]?.path).toBe("team:prod/.cursor/mcp.json");
  });

  it("still rejects non-file URI schemes", () => {
    expect(repoRelativePath("http://example.com/a.ts")).toBeUndefined();
    expect(repoRelativePath("https://example.com/a.ts")).toBeUndefined();
    expect(repoRelativePath("mailto:user@example.com")).toBeUndefined();
  });
});
