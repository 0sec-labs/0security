import { describe, expect, it, vi } from "vitest";
import { missingPrompt, type PromptHistory } from "./api";

vi.mock("@/api", () => ({}));

const empty: PromptHistory = { name: "nope", current: null, recorded: false, problems: [], labels: {}, skippedLines: 0, versions: [], events: [] };

describe("missingPrompt", () => {
  it("is true only for a name with no file, versions, labels or problems", () => {
    expect(missingPrompt(empty)).toBe(true);
    expect(missingPrompt({ ...empty, current: "abc" })).toBe(false);
    expect(missingPrompt({ ...empty, versions: [{ version: "abc", at: "2026-12-19T00:00:00Z", labels: [] }] })).toBe(false);
    expect(missingPrompt({ ...empty, labels: { production: "abc" } })).toBe(false);
    expect(missingPrompt({ ...empty, problems: ["bad YAML"] })).toBe(false);
  });
});
