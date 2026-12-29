import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { attachNpmUsage, attachUsage, canIgnoreNotImported, npmPackageOf, parseModules, scanNpmUsage, usageSummary, type Advisory } from "./index.js";

const tree = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "0-npm-usage-"));
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  return dir;
};
const advisory = (purl = "pkg:npm/lodash@4.17.20", extra: Partial<Advisory> = {}): Advisory => ({ purl, id: "GHSA-x", aliases: [], summary: "", severity: "high", malicious: false, fixed: [], ...extra });
const usageIn = (files: Record<string, string>, purl?: string) => attachNpmUsage([advisory(purl)], tree(files)).advisories[0]!.usage!;
const names = (text: string) => parseModules(text).map(item => item.name);

describe("npmPackageOf", () => {
  it("gives the package of a module, and nothing for a path, a `#` import or a `node:` built-in", () => {
    expect(["lodash", "lodash/get", "@babel/core", "@babel/core/lib/x.js", "highlight.js", "logo?raw", "npm:lodash@4/get"].map(npmPackageOf)).toEqual(["lodash", "lodash", "@babel/core", "@babel/core", "highlight.js", "logo", "lodash"]);
    expect(["./lodash", "../a", "/abs", "#internal", "node:fs", "https://esm.sh/lodash", "@scope", ""].map(npmPackageOf)).toEqual(Array.from({ length: 8 }, () => undefined));
  });
});

describe("parseModules", () => {
  it("reads each form of import, over several lines and minified", () => {
    expect(names('import a from "a";\nimport "b";\nimport {\n  x,\n  y,\n} from \'c\';\nexport * from "d";\nexport { z } from "e";\nimport type { T } from "f";\nimport g = require("g");')).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(names('const a = require("a"), b = require( `b` );\nrequire.resolve("c");\nawait import("d");\nimport.meta.resolve("e");')).toEqual(["a", "b", "c", "d", "e"]);
    expect(names('import{a}from"a";import"b";const c=require("c")')).toEqual(["a", "b", "c"]);
  });
  it("looks past comments between import( and the module", () => {
    expect(names('import(/* webpackChunkName: "chart" */ "chart.js");\nimport(\n  // lazy\n  /* webpackPrefetch: true */\n  "moment"\n);')).toEqual(["chart.js", "moment"]);
  });
  it("gives the line of the module's keyword, with CRLF too", () => {
    expect(parseModules('// a\r\n\r\nimport x from "x";\r\nimport {\r\n  y,\r\n} from "y";\r\n')).toEqual([{ line: 3, name: "x" }, { line: 6, name: "y" }]);
  });
  it("skips commented-out imports, but not code after a comment or a line that starts with `*`", () => {
    expect(names('// import "a";\n/* import "b"; */\n/**\n * import "c";\n */\n/* d */ import "d";\nclass X {\n  * walk() { require("e"); }\n}')).toEqual(["d", "e"]);
  });
  it("is not confused by a quote or a backtick in a regular expression, or by text in a template", () => {
    expect(names('const quote = /[`\'"]/;\nconst a = require("a");')).toEqual(["a"]);
    expect(names("<template><p>Don't use ` here</p></template>\n<script>\nimport b from 'b';\n</script>")).toEqual(["b"]);
  });
  it("leaves out a module that is not a plain string", () => {
    expect(names('require(name);\nimport(`./locale/${lang}.js`);\nconst from = "x y";')).toEqual(["./locale/${lang}.js"]);
  });
  it("reads hostile text in linear time", () => {
    // An import on each line of a comment, a bundle on one line, and openings that are never closed.
    for (const part of ["* import 'a';\n", 'require("a");', "/* import 'a'; ", "import(/*", "import(// x\n", 'require("', "from ", "from\n\n\n", "import   "]) {
      const text = part.repeat(Math.floor(2_000_000 / part.length));
      const started = performance.now();
      parseModules(text);
      expect(performance.now() - started, part).toBeLessThan(5000);
    }
  });
});

describe("attachNpmUsage", () => {
  it("marks imported, with the place and the module as written", () => {
    expect(usageIn({ "src/a.ts": 'import x from "express";\nimport get from "lodash/get";\n' })).toMatchObject({ status: "imported", match: "package", locations: [{ path: "src/a.ts", line: 2, name: "lodash/get", test: false }] });
    expect(usageIn({ "docs/a.mdx": 'import _ from "lodash";\n\n# Title\n' }).status).toBe("imported");
    expect(usageIn({ "a.vue": '<script setup lang="ts">\nimport { parse } from "@vue/compiler-sfc";\n</script>\n' }, "pkg:npm/%40vue/compiler-sfc@3.0.0").status).toBe("imported");
  });
  it("does not take a package for another whose name it starts, or for its types", () => {
    expect(usageIn({ "a.js": 'require("lodash.merge");\nrequire("lodash-es");\nimport "@types/lodash";\nimport "./lodash";\n' }).status).toBe("not-imported");
  });
  it("marks test-only when only test files import it, and lists application code first", () => {
    for (const path of ["test/a.js", "src/__tests__/a.ts", "src/a.test.tsx", "e2e/a.spec.mts"]) expect(usageIn({ [path]: 'import "lodash";' }).status).toBe("test-only");
    const usage = usageIn({ "a.test.js": 'import "lodash";', "z.js": 'import "lodash";' });
    expect(usage).toMatchObject({ status: "imported", locations: [{ path: "z.js" }] });
    expect(usageIn({ "src/latest/a.js": 'import "lodash";' }).status).toBe("imported");
  });
  it("follows an npm alias from the importing package.json", () => {
    const files = { "packages/a/package.json": '{"dependencies":{"lodash4":"npm:lodash@^4.0.0","ui":"npm:@acme/ui@1"}}', "packages/a/a.js": 'require("lodash4/get");\nrequire("ui");' };
    expect(usageIn(files)).toMatchObject({ status: "imported", locations: [{ name: "lodash4/get" }] });
    expect(usageIn(files, "pkg:npm/%40acme/ui@1.0.0").status).toBe("imported");
  });
  it("attributes imports to the dependency declared by each workspace", () => {
    const dir = tree({
      "packages/a/package.json": '{"dependencies":{"shared":"npm:lodash@4"}}',
      "packages/a/src/app.ts": 'import "shared/get";',
      "packages/b/package.json": '{"dependencies":{"shared":"npm:underscore@1"}}',
      "packages/b/src/app.ts": 'import "shared/get";',
      "packages/c/package.json": '{"dependencies":{"shared":"1"}}',
      "packages/c/src/app.ts": 'import "shared/get";',
    });
    const { advisories } = attachNpmUsage([advisory(), advisory("pkg:npm/underscore@1"), advisory("pkg:npm/shared@1")], dir);
    expect(advisories.map(item => item.usage?.locations.map(place => place.path))).toEqual([
      ["packages/a/src/app.ts"], ["packages/b/src/app.ts"], ["packages/c/src/app.ts"],
    ]);
  });
  it("uses the referenced catalog and never borrows an alias from another workspace", () => {
    const app = { "packages/a/package.json": '{"dependencies":{"lodash4":"catalog:"}}', "packages/a/src/a.js": 'require("lodash4");' };
    expect(usageIn({ ...app, "pnpm-workspace.yaml": "catalog:\n  lodash4: npm:lodash@^4.0.0\n" }).status).toBe("imported");
    expect(usageIn({ ...app, "packages/a/package.json": '{"dependencies":{"lodash4":"catalog:old"}}',
      ".yarnrc.yml": "catalogs:\n  old:\n    lodash4: npm:lodash@^4.0.0\n" }).status).toBe("imported");
    expect(usageIn({ ...app, "package.json": '{"workspaces":{"catalog":{"lodash4":"npm:lodash@^4.0.0"}}}' }).status).toBe("imported");
    expect(usageIn({ ...app, "pnpm-workspace.yaml": "catalogs:\n  old:\n    lodash4: npm:lodash@^4.0.0\n" }).status).toBe("unknown");
    expect(usageIn({ ...app, "packages/b/pnpm-workspace.yaml": "catalog:\n  lodash4: npm:lodash@4\n" }).status).toBe("unknown");
  });
  it("does not treat an unused catalog or override as evidence of an import", () => {
    expect(usageIn({ "package.json": '{"overrides":{"other":"npm:lodash@4"}}', "a.js": 'import "other";' }).status).toBe("not-imported");
    expect(usageIn({ "a.js": 'require("lodash4");', "pnpm-workspace.yaml": "catalog: &c\n  lodash4: npm:lodash@4\n  self: *c\n" }).status).toBe("not-imported");
    expect(usageIn({ "a.js": "x", "package.json": `${'{"a":'.repeat(50_000)}"npm:"${"}".repeat(50_000)}` }).status).not.toBe("imported");
  });
  it("marks not-imported with the honest wording, and never uses the word unreachable", () => {
    const usage = usageIn({ "a.js": 'import "express";', "node_modules/express/index.js": 'require("lodash");' });
    expect(usage).toEqual({ status: "not-imported", locations: [], note: "No import found in the scanned source: a use through another package, a computed import or a config file is not ruled out." });
    expect(JSON.stringify(usage)).not.toMatch(/unreachable|not reachable/i);
  });
  it("marks unknown, never not-imported, when some source was not read", () => {
    const big = tree({ "a.js": "x", "big.js": `require("lodash");\n${" ".repeat(2 * 1024 * 1024)}` });
    expect(attachNpmUsage([advisory()], big).advisories[0]!.usage).toMatchObject({ status: "unknown", note: expect.stringContaining("1 files not scanned") });
    const linked = tree({ "a.js": "x" }); symlinkSync(big, join(linked, "shared"));
    expect(attachNpmUsage([advisory()], linked).advisories[0]!.usage!.status).toBe("unknown");
    expect(attachNpmUsage([advisory()], tree({ "a.js": "x", "b.js": "x", "c.js": "x" }), { maxFiles: 2 }).advisories[0]!.usage!.status).toBe("unknown");
    // An alias may be in the package.json that does not parse.
    expect(usageIn({ "a.js": "x", "package.json": '{"dependencies":{"l":"npm:lodash@4",}' }).status).toBe("unknown");
    expect(usageIn({ "a.js": "x", "pnpm-workspace.yaml": "catalog:\n  l: npm:lodash@4\n l: [\n" }).status).toBe("unknown");
  });
  it("keeps the severity, and leaves a malicious package and other ecosystems without a label", () => {
    const dir = tree({ "a.js": 'import "lodash";' });
    const list = [advisory(), advisory("pkg:npm/lodash@4.17.20", { id: "MAL-1", malicious: true }), advisory("pkg:pypi/lodash@1")];
    const { advisories } = attachNpmUsage(list, dir);
    expect(advisories.map(item => item.usage?.status)).toEqual(["imported", undefined, undefined]);
    expect(advisories[0]!.severity).toBe("high");
    expect(attachNpmUsage([list[2]!], dir)).toEqual({ advisories: [list[2]], scan: { filesScanned: 0, truncated: false, skipped: 0, advisories: 0 } });
  });
  it("keeps application imports when test imports fill the cap, and shows at most ten places", () => {
    const usage = attachNpmUsage([advisory()], tree({ "test/a.js": 'require("lodash");\n'.repeat(200), "z.js": 'require("lodash");\n'.repeat(20) })).advisories[0]!.usage!;
    expect(usage.status).toBe("imported");
    expect(usage.locations).toHaveLength(10);
    expect(usage.locations.every(place => place.path === "z.js")).toBe(true);
    expect(scanNpmUsage(tree({ "a.js": 'require("constructor");' }), ["__proto__", "toString"]).imports.size).toBe(0);
  });
});

describe("attachUsage", () => {
  it("labels Maven and npm in one check, and a limit in one scan leaves the other alone", () => {
    const dir = tree({ "A.java": "import org.yaml.snakeyaml.Yaml;\n", "big.js": " ".repeat(2 * 1024 * 1024 + 1) });
    const { advisories, scan } = attachUsage([advisory("pkg:maven/org.yaml/snakeyaml@1.30"), advisory("pkg:maven/a.b/c@1"), advisory()], dir);
    expect(advisories.map(item => item.usage!.status)).toEqual(["imported", "not-imported", "unknown"]);
    expect(advisories.map(canIgnoreNotImported)).toEqual([false, true, false]);
    const summary = usageSummary(advisories, scan, true).split("\n");
    expect(summary[0]).toBe("Usage (1 source files read): 1 imported, 1 not-imported. This is import evidence, not reachability; severity is unchanged. 1 not-imported advisories are listed but do not set the exit code.");
    expect(summary[1]).toContain("npm usage (0 source files read): 1 unknown.");
    expect(summary[1]).toContain("every npm advisory still sets the exit code");
    expect(attachUsage([advisory("pkg:maven/a.b/c@1")], dir).scan).not.toHaveProperty("npm");
  });
});
