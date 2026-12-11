import { describe, expect, it } from "vitest";
import { withUnpinned } from "./datasets";

describe("withUnpinned", () => {
  it("sets allowUnpinned while an unpinned dataset is picked and keeps the filters", () => {
    expect(withUnpinned(null, true)).toEqual({ allowUnpinned: true });
    expect(withUnpinned({ unsafebench: { categories: ["Violence"] } }, true)).toEqual({ unsafebench: { categories: ["Violence"] }, allowUnpinned: true });
    expect(withUnpinned({ allowUnpinned: true, unsafebench: { categories: ["Hate"] } }, false)).toEqual({ unsafebench: { categories: ["Hate"] } });
    expect(withUnpinned({ allowUnpinned: true }, false)).toBeNull();
  });
});
