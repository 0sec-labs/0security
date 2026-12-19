import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AssertionRow, checkOptions } from "./evals-editor";

describe("registry-backed assertion editor", () => {
  it("edits file and function names only for file-backed verifiers", () => {
    const types = checkOptions({
      assertionTypes: ["script"], assertionRegistry: {
        script: { kind: "script", summary: "Verifier", example: "check", fields: ["file", "function"], editor: { type: "text", key: "file" } },
      },
    });
    const render = (attrs: Record<string, unknown>) => renderToStaticMarkup(<AssertionRow types={types}
      assertion={{ type: "script", metric: "coverage", ...attrs }} onChange={() => {}} onRemove={() => {}} />);
    const file = render({ file: "labels.py", function: "grade" });
    for (const value of ["labels.py", "grade", "coverage"]) expect(file).toContain(`value="${value}"`);
    const inline = render({ value: "true" });
    expect(inline).not.toContain('aria-label="file"');
    expect(inline).not.toContain(">Function<");
  });

  it("uses the base check's control and collapsed help for a negated check", () => {
    const types = checkOptions({
      assertionTypes: ["not-similar"],
      assertionRegistry: {
        similar: {
          fields: ["value"], kind: "score", summary: "Compare with a reference.", example: "{ type: similar, value: hello }",
          scored: true, editor: { key: "value", type: "text" },
        },
      },
    });
    const html = renderToStaticMarkup(<AssertionRow types={types} assertion={{ type: "not-similar", value: "hello", threshold: 0.8 }}
      onChange={() => {}} onRemove={() => {}} />);
    expect(html).toContain('value="hello"');
    expect(html).toContain("Inverts this check. Compare with a reference.");
    expect(html).toContain('value="0.8"');
    expect(html).not.toContain("<details open");
  });
});
