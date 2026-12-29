import { describe, expect, it } from "vitest";
import { repoRelativePath } from "./sarif-import.js";

describe("sarif-import Windows directory casing", () => {
  it("strips Windows drive prefixes case-insensitively", () => {
    expect(repoRelativePath("file:///C:/Work/App/src/a.ts", ["C:\\work\\app"])).toBe("src/a.ts");
    expect(repoRelativePath("file:///c:/WORK/APP/src/a.ts", ["C:/work/app/"])).toBe("src/a.ts");
  });

  it("keeps POSIX prefix matching case-sensitive", () => {
    expect(repoRelativePath("file:///Work/App/src/a.ts", ["/work/app"])).toBeUndefined();
    expect(repoRelativePath("file:///work/app/src/a.ts", ["/work/app"])).toBe("src/a.ts");
  });
});
