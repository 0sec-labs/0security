import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { attachPypiUsage, attachUsage, canIgnoreNotImported, parsePythonImports, pypiImportRoots, scanPypiUsage, usageSummary, type Advisory } from "./index.js";

const tree = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "0-pypi-usage-"));
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  return dir;
};
const advisory = (purl = "pkg:pypi/pillow@10.0.0", extra: Partial<Advisory> = {}): Advisory => ({ purl, id: "GHSA-x", aliases: [], summary: "", severity: "high", malicious: false, fixed: [], ...extra });
const usageIn = (files: Record<string, string>, purl?: string) => attachPypiUsage([advisory(purl)], tree(files)).advisories[0]!.usage!;
const names = (text: string) => parsePythonImports(text).map(item => item.name);

describe("pypiImportRoots", () => {
  it("knows the common differences and falls back to a normalised guess", () => {
    expect(pypiImportRoots("Pillow")).toEqual({ roots: ["PIL"], known: true });
    expect(pypiImportRoots("PyJWT")).toEqual({ roots: ["jwt"], known: true });
    expect(pypiImportRoots("scikit_learn")).toEqual({ roots: ["sklearn"], known: true });
    expect(pypiImportRoots("requests")).toEqual({ roots: ["requests"], known: false });
  });
});

describe("parsePythonImports", () => {
  it("reads import, from, aliases and dynamic imports, with CRLF too", () => {
    expect(names('import os\r\nimport a.b as c\r\nfrom PIL import Image\r\nimport x, y as z\r\n')).toEqual(["os", "a.b", "PIL", "x", "y"]);
    expect(names('line = importlib.import_module("lodash")\n__import__(\'PIL.Image\')\n')).toEqual(["lodash", "PIL.Image"]);
  });
  it("ignores relative imports and comment lines", () => {
    expect(names("from . import sibling\nfrom .mod import value\n# import pillow\n  # from jwt import decode\n")).toEqual([]);
  });
  it("does not read a plain text mention outside an import statement", () => {
    expect(names('logger.info("import pillow")\n')).toEqual([]);
  });
});

describe("attachPypiUsage", () => {
  it("marks imported with the place and module as written", () => {
    expect(usageIn({ "src/a.py": "import os\nfrom PIL import Image\n" })).toMatchObject({ status: "imported", match: "package", locations: [{ path: "src/a.py", line: 2, name: "PIL", test: false }] });
    expect(usageIn({ "a.py": "import PIL.Image\n" })).toMatchObject({ status: "imported", locations: [{ name: "PIL.Image" }] });
    expect(usageIn({ "a.py": 'import importlib\nimportlib.import_module("jwt")\n' }, "pkg:pypi/PyJWT@2.0.0").status).toBe("imported");
    expect(usageIn({ "a.py": "import requests\n" }, "pkg:pypi/requests@2.0.0").status).toBe("imported");
  });
  it("marks test-only when only test files import it", () => {
    for (const path of ["test/a.py", "tests/test_a.py", "src/a_test.py", "src/__tests__/a.py", "src/conftest.py"]) expect(usageIn({ [path]: "import PIL\n" }).status).toBe("test-only");
    const usage = usageIn({ "a_test.py": "import PIL\n", "z.py": "import PIL\n" });
    expect(usage).toMatchObject({ status: "imported", locations: [{ path: "z.py" }] });
    expect(usageIn({ "src/latest/a.py": "import PIL\n" }).status).toBe("imported");
  });
  it("marks not-imported only for a package whose import name is known", () => {
    expect(usageIn({ "a.py": "import os\n" })).toEqual({ status: "not-imported", locations: [], note: "No import found in the scanned source: a use through another package, a computed import or a config file is not ruled out." });
    expect(usageIn({ "a.py": "import os\n" }, "pkg:pypi/requests@2.0.0")).toEqual({ status: "unknown", locations: [], note: "The import name for this package is not known to the scan, so no statement is made." });
  });
  it("reads no files outside source and never uses the word unreachable", () => {
    const usage = usageIn({ "a.py": "import os\n", ".venv/lib/pillow.py": "import PIL\n", "site-packages/x.py": "import PIL\n", "src/pillow.pyc": "import PIL\n" });
    expect(usage.status).toBe("not-imported");
    expect(JSON.stringify(usage)).not.toMatch(/unreachable|not reachable/i);
  });
  it("marks unknown, never not-imported, when some source was not read", () => {
    const big = tree({ "a.py": "import os\n", "big.py": `import PIL\n${" ".repeat(2 * 1024 * 1024)}` });
    expect(attachPypiUsage([advisory()], big).advisories[0]!.usage).toMatchObject({ status: "unknown", note: expect.stringContaining("1 files not scanned") });
    const linked = tree({ "a.py": "import os\n" });
    symlinkSync(big, join(linked, "shared"));
    expect(attachPypiUsage([advisory()], linked).advisories[0]!.usage!.status).toBe("unknown");
    expect(attachPypiUsage([advisory()], tree({ "a.py": "x", "b.py": "x", "c.py": "x" }), { maxFiles: 2 }).advisories[0]!.usage!.status).toBe("unknown");
  });
  it("keeps the severity and leaves malicious packages, npm and Maven advisories without a label", () => {
    const dir = tree({ "a.py": "import PIL\n" });
    const list = [advisory(), advisory("pkg:pypi/pillow@10.0.0", { id: "MAL-1", malicious: true }), advisory("pkg:npm/lodash@4.17.20")];
    const { advisories } = attachPypiUsage(list, dir);
    expect(advisories.map(item => item.usage?.status)).toEqual(["imported", undefined, undefined]);
    expect(advisories[0]!.severity).toBe("high");
    expect(attachPypiUsage([list[2]!], dir)).toEqual({ advisories: [list[2]], scan: { filesScanned: 0, truncated: false, skipped: 0, advisories: 0 } });
  });
  it("keeps application imports when test imports fill the cap, and shows at most ten places", () => {
    const usage = attachPypiUsage([advisory()], tree({ "test/a.py": "import PIL\n".repeat(200), "z.py": "import PIL\n".repeat(20) })).advisories[0]!.usage!;
    expect(usage.status).toBe("imported");
    expect(usage.locations).toHaveLength(10);
    expect(usage.locations.every(place => place.path === "z.py")).toBe(true);
    expect(scanPypiUsage(tree({ "a.py": "import constructor\n" }), ["__proto__", "toString"]).imports.size).toBe(0);
  });
});

describe("attachUsage with PyPI", () => {
  it("labels PyPI alongside Maven and npm, and --ignore-not-imported never ignores a PyPI advisory", () => {
    const dir = tree({ "A.java": "import org.yaml.snakeyaml.Yaml;\n", "a.js": 'import "lodash";\n', "a.py": "import PIL\n" });
    const { advisories, scan } = attachUsage([advisory("pkg:maven/org.yaml/snakeyaml@1.30"), advisory("pkg:npm/lodash@4.17.20"), advisory("pkg:pypi/Pillow@10.0.0"), advisory("pkg:pypi/requests@2.0.0")], dir);
    expect(advisories.map(item => item.usage!.status)).toEqual(["imported", "imported", "imported", "unknown"]);
    expect(advisories.map(canIgnoreNotImported)).toEqual([false, false, false, false]);
    const summary = usageSummary(advisories, scan, true).split("\n");
    expect(summary[2]).toContain("PyPI usage (1 source files read): 1 imported, 1 unknown.");
    expect(summary[2]).toContain("every PyPI advisory still sets the exit code");
    expect(attachUsage([advisory("pkg:pypi/Pillow@10.0.0")], dir).scan).toMatchObject({ pypi: { advisories: 1, filesScanned: 1, truncated: false, skipped: 0 } });
  });
});
