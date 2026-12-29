import { describe, expect, it } from "vitest";
import { parseYarnLock } from "./parsers.js";

describe("parseYarnLock npm: alias handling", () => {
  it("extracts the target package name for versionless and versioned Yarn v1 aliases", () => {
    const versionless = parseYarnLock(
      '"my-alias@npm:lodash":\n  version "4.17.21"\n  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz#abc"',
    );
    expect(versionless[0]?.name).toBe("lodash");
    expect(versionless[0]?.version).toBe("4.17.21");

    for (const range of ["", "@^1.0.0"]) {
      const scoped = parseYarnLock(
        `"@me/alias@npm:@scope/real${range}":\n  version "1.2.3"\n  resolved "https://registry.yarnpkg.com/@scope/real/-/real-1.2.3.tgz#def"`,
      );
      expect(scoped[0]?.name).toBe("@scope/real");
      expect(scoped[0]?.version).toBe("1.2.3");
    }
  });

  it("preserves package names for Classic tags and Berry tags, versions and ranges", () => {
    const classic = parseYarnLock('"chalk@latest":\n  version "4.1.2"');
    expect(classic.map(component => component.name)).toEqual(["chalk"]);

    for (const range of ["latest", "4.1.2", "^4.0.0"]) {
      const berry = parseYarnLock(`"chalk@npm:${range}":\n  version: 4.1.2\n  resolution: "chalk@npm:4.1.2"`);
      expect(berry.map(component => component.name)).toEqual(["chalk"]);
    }
  });
});
