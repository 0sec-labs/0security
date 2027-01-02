import { describe, expect, it } from "vitest";
import { pageTitleFor } from "./page-title";

describe("pageTitleFor", () => {
  it("titles each route and flags unknown paths", () => {
    expect(pageTitleFor("/findings/abc")).toBe("Findings · 0security");
    expect(pageTitleFor("/metrics")).toBe("Run metrics · 0security");
    expect(pageTitleFor("/skills")).toBe("Skills · 0security");
    expect(pageTitleFor("/extensions")).toBe("Extensions · 0security");
    expect(pageTitleFor("/evals/runs/x")).toBe("Evaluations · 0security");
    expect(pageTitleFor("/prompts")).toBe("Prompt files · 0security");
    expect(pageTitleFor("/evals/prompts/x")).toBe("Prompt library · 0security");
    expect(pageTitleFor("/evals/datasets")).toBe("Datasets · 0security");
    expect(pageTitleFor("/evals/setup")).toBe("Evaluation setup · 0security");
    expect(pageTitleFor("/evals/traces")).toBe("Production traces · 0security");
    expect(pageTitleFor("/optimization")).toBe("Prompt optimization · 0security");
    expect(pageTitleFor("/redteam/security")).toBe("Assessments · 0security");
    expect(pageTitleFor("/redteam/setup")).toBe("Red team setup · 0security");
    expect(pageTitleFor("/redteam/models/x")).toBe("Model scans · 0security");
    expect(pageTitleFor("/")).toBe("Command Center · 0security");
    expect(pageTitleFor("/workers/abc")).toBe("Command Center · 0security");
    expect(pageTitleFor("/automations")).toBe("Command Center · 0security");
    expect(pageTitleFor("/nope")).toBe("Page not found · 0security");
  });
});
