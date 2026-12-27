import { describe, expect, it } from "vitest";
import { parseYarnLock } from "./parsers.js";

describe("parseYarnLock npm: alias handling", () => {
  it("extracts the target package name for versionless and versioned Yarn v1 aliases", () => {
    const versionless = parseYarnLock(
      '"my-alias@npm:lodash":\n  version "4.17.21"\n  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz#abc"',
    );
    expect(versionless[0]?.name).toBe("lodash");
    expect(versionless[0]?.version).toBe("4.17.21");

    const scoped = parseYarnLock(
      '"@me/alias@npm:@scope/real@^1.0.0":\n  version "1.2.3"\n  resolved "https://registry.yarnpkg.com/@scope/real/-/real-1.2.3.tgz#def"',
    );
    expect(scoped[0]?.name).toBe("@scope/real");
    expect(scoped[0]?.version).toBe("1.2.3");
  });
});
