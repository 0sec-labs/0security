import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildInventory, compileSafeRegex, formatProposedMatchersYaml, parseMatcherConfig } from "./index.js";
import { loadBuiltinMatchers } from "./matchers.js";
import { BUILTIN_MATCHERS_YAML } from "./matchers.generated.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "matchers-loader-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("inventory matcher data schema & loader", () => {
  it("loads built-in matchers.yaml cleanly", () => {
    const builtin = loadBuiltinMatchers();
    expect(builtin.lineMatchers.length).toBeGreaterThan(30);
    expect(builtin.pathMatchers.length).toBe(4);
    expect(builtin.webhookNameRe).toBeInstanceOf(RegExp);
  });

  it("rejects unsafe regular expressions (nested quantifiers, backreferences, lookbehinds)", () => {
    expect(() => compileSafeRegex("(a+)+")).toThrow(/Unsafe regular expression/);
    expect(() => compileSafeRegex("(a)\\1")).toThrow(/Unsafe regular expression/);
    expect(() => compileSafeRegex("(?<!a)b")).toThrow(/Unsafe regular expression/);
    expect(() => compileSafeRegex("a".repeat(600))).toThrow(/1\.\.512/);
  });

  it("rejects invalid schemas and excessive perFile caps", () => {
    expect(() => parseMatcherConfig(JSON.stringify({ version: 1, lineMatchers: [{ kind: "http-route", linePattern: "foo", perFile: 999 }] }), "json")).toThrow();
    expect(() => parseMatcherConfig(JSON.stringify({ version: 1, lineMatchers: [{ kind: "unknown-kind", linePattern: "foo" }] }), "json")).toThrow();
  });

  it("loads .0/matchers.yaml only when includeRepoMatchers is true", () => {
    const root = tree({
      ".0/matchers.yaml": "version: 1\nlineMatchers:\n  - kind: http-route\n    exts: [ts]\n    linePattern: 'defineEndpoint\\(\"([^\"]+)\"'\n    nameTemplate: 'ENDPOINT ${1}'\n",
      "api.ts": 'defineEndpoint("/custom");\n',
    });
    const off = buildInventory(root);
    expect(off.units.some(u => u.name === "ENDPOINT /custom")).toBe(false);

    const on = buildInventory(root, { includeRepoMatchers: true });
    expect(on.units.some(u => u.kind === "http-route" && u.name === "ENDPOINT /custom")).toBe(true);
  });

  it("formats proposed matchers as valid reviewable YAML", () => {
    const yaml = formatProposedMatchersYaml({
      lineMatchers: [{ kind: "queue-consumer", exts: ["ts"], linePattern: "onQueue\\('([^']+)'", nameTemplate: "queue ${1}" }],
      pathMatchers: [],
    });
    expect(yaml).toContain("Proposed entry-point matchers");
    const parsed = parseMatcherConfig(yaml, "yaml");
    expect(parsed.lineMatchers).toHaveLength(1);
  });

  it("does not flag re.exec( or cp.exec( as JS exec, but flags standalone exec(", () => {
    const dir = tree({
      "src/regex.ts": "const m = re.exec(input);\nconst out = cp.exec(cmd);\n",
      "src/cmd.ts": "exec(cmd);\n",
    });
    const inv = buildInventory(dir, ["src/regex.ts", "src/cmd.ts"]);
    expect(inv.units.some(u => u.path === "src/regex.ts" && u.kind === "exec")).toBe(false);
    expect(inv.units.some(u => u.path === "src/cmd.ts" && u.kind === "exec")).toBe(true);
  });

  it("python bare calls match, method calls do not", () => {
    const dir = tree({
      "a/model.py": "model.eval()\nx.exec(cmd)\n",
      "a/bare.py": "eval(s)\n",
      "a/bare2.py": "  exec(code)\n",
    });
    const inv = buildInventory(dir, ["a/model.py", "a/bare.py", "a/bare2.py"]);
    expect(inv.units.some(u => u.path === "a/model.py" && u.kind === "exec")).toBe(false);
    expect(inv.units.some(u => u.path === "a/bare.py" && u.kind === "exec")).toBe(true);
    expect(inv.units.some(u => u.path === "a/bare2.py" && u.kind === "exec")).toBe(true);
  });

  it("embedded built-in matchers match matchers.yaml and the generator is a no-op", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const path = join(here, "matchers.generated.ts");
    const before = readFileSync(path, "utf8");
    expect(BUILTIN_MATCHERS_YAML).toBe(readFileSync(join(here, "matchers.yaml"), "utf8"));
    execFileSync("node", [join(here, "..", "..", "scripts", "generate-matchers-manifest.mjs")]);
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});
