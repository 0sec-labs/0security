import { describe, expect, it } from "vitest"
import { NOT_FOUND_SECTIONS, notFoundMessage } from "./not-found"

describe("not found mapping", () => {
  it("links each section back to its list page", () => {
    expect(NOT_FOUND_SECTIONS.findings.to).toBe("/findings")
    expect(NOT_FOUND_SECTIONS.sentinels.to).toBe("/sentinels")
    expect(NOT_FOUND_SECTIONS.sentinels.label).toBe("Back to automations")
    expect(NOT_FOUND_SECTIONS.automations.to).toBe("/sentinels")
    // The evaluation run list is titled Evaluations; attack runs and proofs live under Assessments.
    expect(NOT_FOUND_SECTIONS.redteam).toMatchObject({ to: "/redteam", label: "Back to evaluations" })
    expect(NOT_FOUND_SECTIONS.assessments).toMatchObject({ to: "/redteam/security", label: "Back to assessments" })
    expect(NOT_FOUND_SECTIONS.prompts).toMatchObject({ to: "/prompts", label: "Back to prompt files" })
    expect(NOT_FOUND_SECTIONS.proofs.to).toBe("/redteam/proofs")
  })
  it("names the missing entity", () => {
    expect(notFoundMessage("sentinels")).toContain("agent")
  })
})
