import { describe, expect, it } from "vitest";
import { z } from "zod";
import { describeIssues } from "./dashboard-api.js";

describe("describeIssues", () => {
  it("names the failing field and rule, never the value", () => {
    const result = z.object({ costCeilingUsd: z.number().positive() }).safeParse({ costCeilingUsd: 0 });
    expect(result.success).toBe(false);
    if (!result.success) expect(describeIssues(result.error)).toBe("costCeilingUsd (too_small)");
  });
  it("lists unknown keys by name and caps the list", () => {
    const strict = z.object({}).strict().safeParse({ secretToken: "hunter2" });
    if (!strict.success) expect(describeIssues(strict.error)).toBe("(request body) (unrecognized_keys: secretToken)");
    const many = z.object(Object.fromEntries("abcdefg".split("").map(key => [key, z.string()]))).safeParse({});
    if (!many.success) expect(describeIssues(many.error)).toMatch(/; and 2 more$/);
  });
});
