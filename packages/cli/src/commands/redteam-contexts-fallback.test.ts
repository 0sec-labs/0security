import { describe, expect, it } from "vitest";
import { hostedFallbackLine } from "../web/redteam-store.js";

describe("hostedFallbackLine merged context warnings", () => {
  it("matches context-prefixed hosted fallback warnings", () => {
    const line = hostedFallbackLine({
      remote: { requested: true, used: false, fallbackReason: "http-406" },
      warnings: ["context admin: hosted generation was unavailable (http-406): retry later"],
    });
    expect(line).toContain("hosted generation was unavailable (http-406): retry later");
  });

  it("falls back to fallbackReason when warning is absent", () => {
    const line = hostedFallbackLine({
      remote: { requested: true, used: false, fallbackReason: "timeout" },
      warnings: [],
    });
    expect(line).toBe("Warning: hosted generation was unavailable (timeout), so the built-in scenarios ran instead.");
  });
});
