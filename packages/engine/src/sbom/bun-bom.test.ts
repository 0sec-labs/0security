import { describe, expect, it } from "vitest";
import { parseBunLock } from "./parsers.js";

describe("parseBunLock UTF-8 BOM handling", () => {
  it("parses bun.lock prefixed with a UTF-8 BOM", () => {
    const components = parseBunLock('\uFEFF{"lockfileVersion":1,"packages":{"ms":["ms@2.1.2","",{},""]}}');
    expect(components).toHaveLength(1);
    expect(components[0]?.name).toBe("ms");
    expect(components[0]?.version).toBe("2.1.2");
  });
});
