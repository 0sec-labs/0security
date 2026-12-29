import { describe, expect, it } from "vitest";
import { classifyLicense, generateSbom, parseBunLock, parseCargoLock, parseComposerLock, parseDenoLock, parseGemfileLock, parseNpmLock, parsePnpmLock, parsePoetryLock, parseUvLock, parseYarnLock, sriToHashes } from "./index.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LODASH_SRI = "sha512-v2kDEe57lecTulaDIuNTPy3Ry4gLGJ6Z1O3vE1krgXZNrsQ+LFTGHVxVjcXPs17LhbZVGedAJv8XZ1tvj5FvSg==";
const LODASH_HEX = Buffer.from(LODASH_SRI.slice(7), "base64").toString("hex");
const SHA256_HEX = "a".repeat(64);
const SHA1_HEX = "b".repeat(40);
const find = <T extends { name: string }>(list: T[], name: string): T => list.find(item => item.name === name)!;
const refsOf = (list: Array<{ name: string; version: string }> | undefined) => (list ?? []).map(item => `${item.name}@${item.version}`).sort();

describe("integrity values", () => {
  it("converts a Subresource Integrity string to hex, and only when the length fits the algorithm", () => {
    expect(sriToHashes(LODASH_SRI)).toEqual([{ alg: "SHA-512", content: LODASH_HEX }]);
    expect(LODASH_HEX).toHaveLength(128);
    expect(sriToHashes(`sha1-${Buffer.alloc(20, 1).toString("base64")}`)).toEqual([{ alg: "SHA-1", content: "01".repeat(20) }]);
    expect(sriToHashes("sha512-AAAA")).toEqual([]);          // too short for SHA-512
    expect(sriToHashes("md5-AAAAAAAAAAAAAAAAAAAAAA==")).toEqual([]); // unsupported algorithm
    expect(sriToHashes("sha256-not base64!")).toEqual([]);
    expect(sriToHashes(undefined)).toEqual([]);
  });
});

describe("npm lockfile v3: hashes, graph, licenses", () => {
  const lock = JSON.stringify({
    name: "app", lockfileVersion: 3,
    packages: {
      "": { name: "app", dependencies: { express: "^4" } },
      "node_modules/express": { version: "4.18.2", integrity: LODASH_SRI, license: "MIT", dependencies: { qs: "6.11.0", debug: "2.6.9" }, optionalDependencies: { missing: "1" } },
      "node_modules/qs": { version: "6.11.0", license: "BSD-3-Clause" },
      "node_modules/debug": { version: "4.3.4", license: "MIT" },
      "node_modules/express/node_modules/debug": { version: "2.6.9", license: "MIT" },
      "node_modules/weird": { version: "1.0.0", license: "SEE LICENSE IN LICENSE.txt" },
    },
  });
  it("resolves each dependency the way node does (nested folder first)", () => {
    const components = parseNpmLock(lock);
    expect(refsOf(find(components, "express").dependsOn)).toEqual(["debug@2.6.9", "qs@6.11.0"]);
    expect(find(components, "qs").dependsOn).toEqual([]);
    expect(find(components, "express").hashes).toEqual([{ alg: "SHA-512", content: LODASH_HEX }]);
    expect(find(components, "express").licenses).toEqual(["MIT"]);
  });
});

describe("pnpm lockfile", () => {
  it("v9: reads hashes from packages and the graph from snapshots, stripping peer suffixes", () => {
    const lock = [
      "lockfileVersion: '9.0'", "packages:",
      `  react-dom@18.2.0:`, `    resolution: {integrity: ${LODASH_SRI}}`,
      `  react@18.2.0:`, `    resolution: {integrity: ${LODASH_SRI}}`,
      `  scheduler@0.23.0:`, `    resolution: {tarball: https://example.test/s.tgz}`,
      "snapshots:",
      "  react-dom@18.2.0(react@18.2.0):", "    dependencies:", "      react: 18.2.0", "      scheduler: 0.23.0",
      "  react@18.2.0: {}", "  scheduler@0.23.0: {}", "",
    ].join("\n");
    const components = parsePnpmLock(lock);
    expect(refsOf(find(components, "react-dom").dependsOn)).toEqual(["react@18.2.0", "scheduler@0.23.0"]);
    expect(find(components, "react-dom").hashes).toEqual([{ alg: "SHA-512", content: LODASH_HEX }]);
    expect(find(components, "scheduler").hashes).toBeUndefined();
    expect(find(components, "scheduler").dependsOn).toEqual([]);
  });
  it("reads every document of a lockfile, as pnpm 11+ writes its own version as a document before the project's", () => {
    const lock = [
      "---", "lockfileVersion: '9.0'", "importers:", "  .:", "    packageManagerDependencies:", "      pnpm:", "        specifier: 11.0.0", "        version: 11.0.0",
      "packages:", `  pnpm@11.0.0:`, `    resolution: {integrity: ${LODASH_SRI}}`, "snapshots:", "  pnpm@11.0.0: {}",
      "---", "lockfileVersion: '9.0'", "importers:", "  .:", "    dependencies:", "      react:", "        specifier: ^18.2.0", "        version: 18.2.0",
      "packages:", `  react@18.2.0:`, `    resolution: {integrity: ${LODASH_SRI}}`, `  loose-envify@1.4.0:`, `    resolution: {integrity: ${LODASH_SRI}}`,
      "snapshots:", "  react@18.2.0:", "    dependencies:", "      loose-envify: 1.4.0", "  loose-envify@1.4.0: {}", "",
    ].join("\n");
    const components = parsePnpmLock(lock);
    expect(components.map(component => `${component.name}@${component.version}`).sort()).toEqual(["loose-envify@1.4.0", "pnpm@11.0.0", "react@18.2.0"]);
    expect(refsOf(find(components, "react").dependsOn)).toEqual(["loose-envify@1.4.0"]);
    // The same package in both documents keeps a hash only where they agree.
    const other = "sha512-" + Buffer.alloc(64, 1).toString("base64");
    const twice = (second: string) => parsePnpmLock(["lockfileVersion: '9.0'", "packages:", `  pnpm@11.0.0:`, `    resolution: {integrity: ${LODASH_SRI}}`, "---", "lockfileVersion: '9.0'", "packages:", `  pnpm@11.0.0:`, `    resolution: {integrity: ${second}}`, ""].join("\n"));
    expect(find(twice(LODASH_SRI), "pnpm").hashes).toEqual([{ alg: "SHA-512", content: LODASH_HEX }]);
    expect(find(twice(other), "pnpm").hashes).toBeUndefined();
    // A document that does not parse still gives nothing, as before.
    expect(parsePnpmLock(lock + "packages: [\n")).toEqual([]);
  });
  it("v6: dependencies sit on the package, values may be /name@version", () => {
    const lock = "lockfileVersion: '6.0'\npackages:\n  /a@1.0.0:\n    resolution: {integrity: " + LODASH_SRI + "}\n    dependencies:\n      b: 2.0.0\n      c: /c-alias@3.0.0\n      d: link:../d\n  /b@2.0.0:\n    resolution: {integrity: " + LODASH_SRI + "}\n  /c-alias@3.0.0:\n    resolution: {integrity: " + LODASH_SRI + "}\n";
    expect(refsOf(find(parsePnpmLock(lock), "a").dependsOn)).toEqual(["b@2.0.0", "c-alias@3.0.0"]);
  });
});

describe("yarn.lock", () => {
  it("classic: integrity and the graph through the version ranges", () => {
    const lock = `# yarn lockfile v1\n\n\nexpress@^4.18.0:\n  version "4.18.2"\n  resolved "https://registry.yarnpkg.com/express/-/express-4.18.2.tgz#abc"\n  integrity ${LODASH_SRI}\n  dependencies:\n    qs "6.11.0"\n    ms "^2.0.0"\n\nqs@6.11.0:\n  version "6.11.0"\n  integrity ${LODASH_SRI}\n\n"ms@^2.0.0", ms@^2.1.1:\n  version "2.1.3"\n`;
    const components = parseYarnLock(lock);
    expect(refsOf(find(components, "express").dependsOn)).toEqual(["ms@2.1.3", "qs@6.11.0"]);
    expect(find(components, "express").hashes?.[0]?.content).toBe(LODASH_HEX);
    expect(find(components, "ms").hashes).toBeUndefined();
  });
  it("berry: the graph resolves, and checksum (a hash of Yarn's archive, not the tarball) is not reported", () => {
    const lock = `__metadata:\n  version: 6\n\n"chalk@npm:^4.0.0":\n  version: 4.1.2\n  resolution: "chalk@npm:4.1.2"\n  dependencies:\n    ansi-styles: ^4.1.0\n  checksum: ${"c".repeat(128)}\n  languageName: node\n  linkType: hard\n\n"ansi-styles@npm:^4.1.0":\n  version: 4.3.0\n  resolution: "ansi-styles@npm:4.3.0"\n  languageName: node\n  linkType: hard\n`;
    const components = parseYarnLock(lock);
    expect(refsOf(find(components, "chalk").dependsOn)).toEqual(["ansi-styles@4.3.0"]);
    expect(find(components, "chalk").hashes).toBeUndefined();
  });
  it("reads a Berry entry whose key is over 1024 characters, which Yarn writes as `? key` and a `:` line", () => {
    const ranges = Array.from({ length: 80 }, (_, index) => `<3.0.${index + 10}`);
    const key = ranges.map(range => `ms@npm:${range}`).join(", ");
    expect(key.length).toBeGreaterThan(1024);
    const entry = (name: string, version: string, rest = "") => `  version: ${version}\n  resolution: "${name}@npm:${version}"\n${rest}  languageName: node\n  linkType: hard\n`;
    const lock = `__metadata:\n  version: 8\n\n"debug@npm:4.4.0":\n${entry("debug", "4.4.0", `  dependencies:\n    ms: "npm:${ranges[79]}"\n`)}\n? "${key}"\n:\n${entry("ms", "2.1.3")}\n"zod@npm:^3.0.0":\n${entry("zod", "3.25.0")}`;
    for (const source of [lock, lock.replaceAll("\n", "\r\n")]) {
      const components = parseYarnLock(source);
      expect(refsOf(components)).toEqual(["debug@4.4.0", "ms@2.1.3", "zod@3.25.0"]);
      expect(refsOf(find(components, "debug").dependsOn)).toEqual(["ms@2.1.3"]);
    }
  });
});

describe("Cargo.lock", () => {
  const registry = 'source = "registry+https://github.com/rust-lang/crates.io-index"';
  const lock = `version = 3\n\n[[package]]\nname = "mine"\nversion = "0.1.0"\ndependencies = [\n "serde",\n]\n\n[[package]]\nname = "serde"\nversion = "1.0.190"\n${registry}\nchecksum = "${SHA256_HEX}"\ndependencies = [\n "serde_derive",\n "rand 0.8.5",\n]\n\n[[package]]\nname = "serde_derive"\nversion = "1.0.190"\n${registry}\nchecksum = "not-hex"\n\n[[package]]\nname = "rand"\nversion = "0.8.5"\n${registry}\n\n[[package]]\nname = "rand"\nversion = "0.7.3"\n${registry}\n`;
  it("reads the sha256 checksum and resolves bare and versioned dependency names", () => {
    const components = parseCargoLock(lock);
    expect(find(components, "serde").hashes).toEqual([{ alg: "SHA-256", content: SHA256_HEX }]);
    expect(refsOf(find(components, "serde").dependsOn)).toEqual(["rand@0.8.5", "serde_derive@1.0.190"]);
    expect(find(components, "serde_derive").hashes).toBeUndefined();   // not a valid digest
    expect(components.some(component => component.name === "mine")).toBe(false);
  });
  it("marks git crates and crates from another registry as local, not crates.io", () => {
    const sources = "version = 4\n\n[[package]]\nname = \"serde\"\nversion = \"1.0.190\"\nsource = \"sparse+https://index.crates.io/\"\n\n[[package]]\nname = \"rand\"\nversion = \"0.8.5\"\nsource = \"git+https://github.com/acme/rand?branch=fix#0123456789abcdef0123456789abcdef01234567\"\n\n[[package]]\nname = \"acme-auth\"\nversion = \"2.0.0\"\nsource = \"sparse+https://crates.acme.internal/index/\"\n";
    const components = parseCargoLock(sources);
    expect(find(components, "serde").local).toBeUndefined();
    expect(find(components, "rand").local).toBe("workspace");
    expect(find(components, "acme-auth").local).toBe("private-registry");
    expect(parseCargoLock(lock).some(component => component.local)).toBe(false);
  });
});

describe("poetry.lock", () => {
  const lock = `[[package]]\nname = "requests"\nversion = "2.31.0"\ndescription = "x"\noptional = false\npython-versions = ">=3.7"\nfiles = [\n    {file = "requests-2.31.0-py3-none-any.whl", hash = "sha256:${SHA256_HEX}"},\n    {file = "requests-2.31.0.tar.gz", hash = "sha256:${"d".repeat(64)}"},\n]\n\n[package.dependencies]\ncertifi = ">=2017.4.17"\nurllib3 = {version = ">=1.21.1,<3", extras = ["x"]}\n"charset_normalizer" = ">=2,<4"\n\n[[package]]\nname = "certifi"\nversion = "2023.7.22"\nfiles = [\n    {file = "certifi-2023.7.22.tar.gz", hash = "sha256:${SHA256_HEX}"},\n]\n\n[[package]]\nname = "urllib3"\nversion = "2.0.7"\nfiles = []\n\n[package.extras]\nsocks = ["PySocks"]\n\n[metadata]\nlock-version = "2.0"\n`;
  it("resolves dependencies by normalised name, and gives a hash only for a single-file package", () => {
    const components = parsePoetryLock(lock);
    expect(refsOf(find(components, "requests").dependsOn)).toEqual(["certifi@2023.7.22", "urllib3@2.0.7"]);
    expect(find(components, "requests").hashes).toBeUndefined();   // two files: no single artifact
    expect(find(components, "certifi").hashes).toEqual([{ alg: "SHA-256", content: SHA256_HEX }]);
    expect(find(components, "urllib3").dependsOn).toEqual([]);
  });
  it("marks a package outside the main group as development-only", () => {
    const locked = (...packages: Array<[name: string, field: string]>) => packages.map(([name, field]) => `[[package]]\nname = "${name}"\nversion = "1.0.0"\noptional = false\n${field}\nfiles = []\n`).join("\n");
    const dev = (source: string) => parsePoetryLock(source).map(component => `${component.name}${component.dev ? " dev" : ""}`);
    // Poetry 2 lists every group that needs the package; one that main needs too ships.
    expect(dev(locked(["requests", 'groups = ["main"]'], ["pytest", 'groups = ["dev"]'], ["sphinx", 'groups = ["docs", "test"]'], ["idna", 'groups = ["main", "dev"]']))).toEqual(["requests", "pytest dev", "sphinx dev", "idna"]);
    expect(dev(locked(["pytest", 'groups = [\n    "dev",\n    "test",\n]'], ["idna", 'groups = [\n    "dev",\n    "main",\n]']))).toEqual(["pytest dev", "idna"]);
    // Poetry before 1.5 wrote one category. 1.5 to 1.8 wrote neither, so nothing is known about the package.
    expect(dev(locked(["requests", 'category = "main"'], ["pytest", 'category = "dev"'], ["unknown", 'python-versions = "*"']))).toEqual(["requests", "pytest dev", "unknown"]);
    expect(dev(locked(["unknown", "groups = []"]))).toEqual(["unknown"]);
  });
});

describe("uv.lock", () => {
  const H = (c: string) => `sha256:${c.repeat(64)}`;
  // As uv writes it: header arrays, the project itself (editable), two versions of numpy locked side by side,
  // dependencies as inline tables (multi-line and one-line), and metadata arrays that must not be read as packages.
  const lock = [
    "version = 1", "revision = 3", 'requires-python = ">=3.10"', "resolution-markers = [", '    "python_full_version >= \'3.12\'",', '    "python_full_version < \'3.12\'",', "]", "",
    "[manifest]", 'members = ["app", "helper"]', "",
    "[[package]]", 'name = "app"', 'version = "0.1.0"', 'source = { editable = "." }', "dependencies = [",
    '    { name = "Requests" },',
    '    { name = "numpy", version = "1.26.4", source = { registry = "https://pypi.org/simple" }, marker = "python_full_version < \'3.12\'" },',
    '    { name = "numpy", version = "2.1.0", source = { registry = "https://pypi.org/simple" }, marker = "python_full_version >= \'3.12\'" },',
    '    { name = "internal-sdk" },', '    { name = "forked" },', "]", "",
    "[package.dev-dependencies]", "dev = [", '    { name = "pytest" },', "]", "",
    "[package.metadata]", "requires-dist = [", '    { name = "requests", specifier = ">=2" },', "]", "",
    "[[package]]", 'name = "requests"', 'version = "2.32.3"', 'source = { registry = "https://pypi.org/simple" }', 'dependencies = [{ name = "certifi" }, { name = "urllib3" }]',
    `sdist = { url = "https://files.pythonhosted.org/r.tar.gz", hash = "${H("a")}", size = 1 }`,
    "wheels = [", `    { url = "https://files.pythonhosted.org/r.whl", hash = "${H("b")}", size = 1 },`, "]", "",
    "[[package]]", 'name = "certifi"', 'version = "2024.8.30"', 'source = { registry = "https://pypi.org/simple" }',
    `sdist = { url = "https://files.pythonhosted.org/c.tar.gz", hash = "${H("a")}", size = 1 }`, "",
    "[[package]]", 'name = "urllib3"', 'version = "2.2.3"', 'source = { registry = "https://pypi.org/simple/" }', "",
    "[[package]]", 'name = "numpy"', 'version = "1.26.4"', 'source = { registry = "https://pypi.org/simple" }', 'resolution-markers = [', '    "python_full_version < \'3.12\'",', "]", "",
    "[[package]]", 'name = "numpy"', 'version = "2.1.0"', 'source = { registry = "https://pypi.org/simple" }', "",
    "[[package]]", 'name = "internal-sdk"', 'version = "3.0.0"', 'source = { registry = "https://pypi.example.internal/simple" }', "",
    "[[package]]", 'name = "forked"', 'version = "0.9.0"', 'source = { git = "https://github.com/acme/forked?rev=main#0123456789abcdef" }', "",
    "[[package]]", 'name = "pytest"', 'version = "8.3.3"', 'source = { registry = "https://pypi.org/simple" }', "",
  ].join("\n");
  it("reads every package, resolves dependencies by name or by the version uv pins when two are locked", () => {
    const components = parseUvLock(lock);
    expect(components.map(component => `${component.name}@${component.version}`).sort()).toEqual(["app@0.1.0", "certifi@2024.8.30", "forked@0.9.0", "internal-sdk@3.0.0", "numpy@1.26.4", "numpy@2.1.0", "pytest@8.3.3", "requests@2.32.3", "urllib3@2.2.3"]);
    expect(refsOf(find(components, "app").dependsOn)).toEqual(["forked@0.9.0", "internal-sdk@3.0.0", "numpy@1.26.4", "numpy@2.1.0", "requests@2.32.3"]);
    expect(refsOf(find(components, "requests").dependsOn)).toEqual(["certifi@2024.8.30", "urllib3@2.2.3"]);
  });
  it("marks packages not from PyPI, and gives a hash only for a single-file package", () => {
    const components = parseUvLock(lock);
    expect(find(components, "app").local).toBe("workspace");
    expect(find(components, "forked").local).toBe("workspace");
    expect(find(components, "internal-sdk").local).toBe("private-registry");
    expect(find(components, "urllib3").local).toBeUndefined();
    expect(find(components, "certifi").hashes).toEqual([{ alg: "SHA-256", content: SHA256_HEX }]);
    expect(find(components, "requests").hashes).toBeUndefined();   // an sdist and a wheel: no single artifact
  });
  it("reads valid TOML uv does not write itself: comments, a closing bracket on the last line, keys in any order", () => {
    const odd = [
      "[[package]] # the app", 'name = "app"', 'version = "1.0.0"', 'source = { virtual = "." }',
      'dependencies = [{ version = "2.0.0", name = "lib" }, { name = "lib", version = "1.0.0", marker = "sys_platform == \'x { name = \\"ghost\\" }\'" }]  # two versions',
      "[package.optional-dependencies]", 'fast = [', '    { name = "speedups" }]', "",
      "[[package]]", 'name = "lib"', 'version = "1.0.0"', 'source = { registry = "https://pypi\\u002eorg/simple" }', "",
      "[[package]]", 'name = "lib"', 'version = "2.0.0"', 'source = { registry = "https://pypi.org/simple" }',
      `wheels = [{ url = "https://files.pythonhosted.org/a.whl", hash = "sha256:${"a".repeat(64)}" }, { url = "https://files.pythonhosted.org/b.whl" }]`, "",
      "[[package]]", 'name = "speedups"', 'version = "0.1.0"', 'source = { registry = "https://pypi.org/simple" }', "",
      "[[package]]", 'name = "ghost"', 'version = "9.9.9"', 'source = { registry = "https://pypi.org/simple" }', "",
    ].join("\n");
    const components = parseUvLock(odd);
    expect(components).toHaveLength(5);
    expect(refsOf(find(components, "app").dependsOn)).toEqual(["lib@1.0.0", "lib@2.0.0", "speedups@0.1.0"]);   // not ghost, which is only text in a marker
    expect(components.find(component => component.version === "1.0.0" && component.name === "lib")!.local).toBeUndefined();   // PyPI, written with an escape
    expect(components.find(component => component.version === "2.0.0")!.hashes).toBeUndefined();   // two wheels, one of them without a hash
  });
  it("reads multi-line strings, quoted keys and headers, and decodes an escaped backslash as one", () => {
    const quoted = [
      '[[ "package" ]]', '"name" = "app"', 'version = "1.0.0"', 'source = { virtual = "." }',
      "dependencies = [",
      '    { name = "lib", marker = """',
      "sys_platform == 'linux' and ]] [[package]] }\\",
      '""" },',
      '    { "name" = "other" },',
      "]",
      '[package . "optional-dependencies"]', 'fast = [{ name = "speedups" }]', "",
      "[[package]]", 'name = "lib"', 'version = "1.0.0"', 'source = { registry = "https://pypi.org/simple\\\\U0000002F" }', "",
      "[[package]]", 'name = "other"', 'version = "2.0.0"', "",
      "[[package]]", 'name = "speedups"', 'version = "0.1.0"', "",
    ].join("\n");
    const components = parseUvLock(quoted);
    expect(components.map(component => component.name).sort()).toEqual(["app", "lib", "other", "speedups"]);
    expect(refsOf(find(components, "app").dependsOn)).toEqual(["lib@1.0.0", "other@2.0.0", "speedups@0.1.0"]);
    expect(find(components, "lib").local).toBe("private-registry");   // the index URL ends in a literal backslash-U, not "/"
  });
  it("reads a long section header in linear time", () => {
    const header = `[[package]]\nname = "a"\nversion = "1"\n[package.metadata."a${" ".repeat(200000)}b"]\n[[package]]\nname = "b"\nversion = "2"\n`;
    const started = Date.now();
    expect(parseUvLock(header)).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
  it("stays linear with many versions of one package", () => {
    const many = Array.from({ length: 40000 }, (_, index) => `[[package]]\nname = "p"\nversion = "${index}"\ndependencies = [{ name = "p", version = "${index + 1}" }]\n`).join("\n");
    const started = Date.now();
    expect(parseUvLock(many)).toHaveLength(40000);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
  it("is found by name in a folder, and reads nothing from text that is not a lockfile", () => {
    expect(parseUvLock("not toml at all\n[[package]]\nname = \"x\"\n")).toEqual([]);   // no version
    const dir = mkdtempSync(join(tmpdir(), "0-uv-"));
    try {
      mkdirSync(join(dir, "service"));
      writeFileSync(join(dir, "service", "uv.lock"), lock);
      const sbom = generateSbom(dir, { toolVersion: "0" });
      expect(sbom.lockfiles).toEqual([{ path: "service/uv.lock", label: "uv", components: 9 }]);
      expect(sbom.bom.components.map(component => component.purl)).toContain("pkg:pypi/requests@2.32.3");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("deno.lock", () => {
  // As Deno 2 writes it (version 5): a package resolved against a peer, a dependency named only when one version is locked, an alias, and JSR and remote modules.
  const v5 = JSON.stringify({
    version: "5",
    specifiers: { "jsr:@std/path@1": "1.1.0", "npm:react-dom@18": "18.3.1_react@18.3.1", "npm:chalk@5": "5.3.0" },
    jsr: { "@std/path@1.1.0": { integrity: "a".repeat(64) } },
    npm: {
      "react-dom@18.3.1_react@18.3.1": { integrity: LODASH_SRI, dependencies: ["loose-envify", "react", "scheduler"] },
      "react@18.3.1": { integrity: "sha512-notbase64", dependencies: ["loose-envify"] },
      "loose-envify@1.4.0": { dependencies: ["js-tokens@4.0.0"], bin: true },
      "js-tokens@4.0.0": {},
      "js-tokens@9.0.0": {},
      "scheduler@0.23.2": { dependencies: ["loose-envify", "js-tokens", "missing"] },
      "@isaacs/cliui@8.0.2": { dependencies: ["string-width-cjs@npm:js-tokens@9.0.0"], optionalDependencies: ["@esbuild/linux-x64@0.25.7"] },
      "@esbuild/linux-x64@0.25.7": { os: ["linux"], cpu: ["x64"] },
      "private@1.0.0": { tarball: "https://npm.example.internal/private/-/private-1.0.0.tgz" },
      "public@1.0.0": { tarball: "https://registry.npmjs.org/public/-/public-1.0.0.tgz" },
    },
    remote: { "https://deno.land/x/oak@v12.6.1/mod.ts": "b".repeat(64) },
    workspace: { dependencies: ["jsr:@std/path@1", "npm:react-dom@18"] },
  });
  it("reads each npm package once, with its dependencies, hash and registry", () => {
    const components = parseDenoLock(v5);
    expect(components.map(component => `${component.name}@${component.version}`).sort()).toEqual(["@esbuild/linux-x64@0.25.7", "@isaacs/cliui@8.0.2", "js-tokens@4.0.0", "js-tokens@9.0.0", "loose-envify@1.4.0", "private@1.0.0", "public@1.0.0", "react-dom@18.3.1", "react@18.3.1", "scheduler@0.23.2"]);
    expect(refsOf(find(components, "react-dom").dependsOn)).toEqual(["loose-envify@1.4.0", "react@18.3.1", "scheduler@0.23.2"]);
    // A bare name with two locked versions, or none, is not guessed.
    expect(refsOf(find(components, "scheduler").dependsOn)).toEqual(["loose-envify@1.4.0"]);
    expect(refsOf(find(components, "@isaacs/cliui").dependsOn)).toEqual(["@esbuild/linux-x64@0.25.7", "js-tokens@9.0.0"]);
    expect(find(components, "react-dom").hashes).toEqual([{ alg: "SHA-512", content: LODASH_HEX }]);
    expect(find(components, "react").hashes).toBeUndefined();
    expect(find(components, "private").local).toBe("private-registry");
    expect(find(components, "public").local).toBeUndefined();
    expect(components.every(component => component.ecosystem === "npm")).toBe(true);
  });
  it("merges a package resolved against several peer sets", () => {
    const lock = JSON.stringify({ version: "4", npm: {
      "plugin@1.0.0_rollup@3.0.0": { dependencies: ["rollup@3.0.0"] },
      "plugin@1.0.0_rollup@4.0.0": { dependencies: ["rollup@4.0.0", "rollup@4.0.0"] },
      "rollup@3.0.0": {}, "rollup@4.0.0": {},
    } });
    const components = parseDenoLock(lock);
    expect(components.filter(component => component.name === "plugin")).toHaveLength(1);
    expect(refsOf(find(components, "plugin").dependsOn)).toEqual(["rollup@3.0.0", "rollup@4.0.0"]);
  });
  it("keeps a hash only where the peer variants agree, whatever their order", () => {
    const one = "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=", two = "sha1-AQEBAQEBAQEBAQEBAQEBAQEBAQE=";
    const hashesOf = (npm: Record<string, unknown>) => find(parseDenoLock(JSON.stringify({ version: "5", npm })), "a").hashes;
    expect(hashesOf({ "a@1.0.0_b@1.0.0": {}, "a@1.0.0_b@2.0.0": { integrity: one } })).toEqual([{ alg: "SHA-1", content: "0".repeat(40) }]);
    expect(hashesOf({ "a@1.0.0_b@1.0.0": { integrity: one }, "a@1.0.0_b@2.0.0": { integrity: two } })).toBeUndefined();
    expect(hashesOf({ "a@1.0.0_b@2.0.0": { integrity: two }, "a@1.0.0_b@1.0.0": { integrity: one }, "a@1.0.0_b@3.0.0": { integrity: one } })).toBeUndefined();
  });
  it("reads versions 3 and 2, where each dependency maps to its package", () => {
    const v3 = JSON.stringify({ version: "3", packages: { specifiers: { "npm:a@1": "npm:a@1.0.0" }, npm: { "a@1.0.0": { integrity: LODASH_SRI, dependencies: { b: "b@2.0.0_c@1.0.0", c: "c@1.0.0" } }, "b@2.0.0_c@1.0.0": { dependencies: {} }, "c@1.0.0": { dependencies: {} } } } });
    expect(refsOf(find(parseDenoLock(v3), "a").dependsOn)).toEqual(["b@2.0.0", "c@1.0.0"]);
    const v2 = JSON.stringify({ version: "2", remote: {}, npm: { specifiers: { a: "a@1.0.0" }, packages: { "a@1.0.0": { integrity: LODASH_SRI, dependencies: { b: "b@2.0.0" } }, "b@2.0.0": { integrity: LODASH_SRI, dependencies: {} } } } });
    expect(parseDenoLock(v2).map(component => `${component.name}@${component.version}`).sort()).toEqual(["a@1.0.0", "b@2.0.0"]);
    expect(refsOf(find(parseDenoLock(v2), "a").dependsOn)).toEqual(["b@2.0.0"]);
  });
  it("reads nothing from a lockfile without npm packages or from broken text, and is found by sbom generate", () => {
    expect(parseDenoLock(JSON.stringify({ version: "1", "https://deno.land/std/mod.ts": "a".repeat(64) }))).toEqual([]);
    expect(parseDenoLock(JSON.stringify({ version: "5", jsr: { "@std/path@1.1.0": {} } }))).toEqual([]);
    expect(parseDenoLock("{ not json")).toEqual([]);
    expect(parseDenoLock(JSON.stringify({ version: "5", npm: { "a@1.0.0": { dependencies: ["b"] }, "b@2.0.0": null } }))).toEqual([{ ecosystem: "npm", name: "a", version: "1.0.0", dependsOn: [] }]);
    expect(parseDenoLock(JSON.stringify({ version: "5", npm: { "noversion": {}, "bad@latest": {}, "@scope@1.0.0": {}, "ok@1.0.0": "not an object" } }))).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "0-deno-"));
    try {
      writeFileSync(join(dir, "deno.lock"), v5);
      expect(generateSbom(dir, { toolVersion: "0" }).lockfiles).toEqual([{ path: "deno.lock", label: "Deno", components: 10 }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("bun.lock", () => {
  // As Bun writes it: JSON with trailing commas, a workspace, an alias, a copy nested under its parent, and a git dependency.
  const lock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "app", "dependencies": { "express": "^4.18.0", "vite": "npm:rolldown-vite@7.1.0", "forked": "github:acme/forked#abc123", }, },
    "packages/ui": { "name": "@app/ui", "version": "0.1.0", },
  },
  "packages": {
    "@app/ui": ["@app/ui@workspace:packages/ui"],
    "express": ["express@4.18.2", "", { "dependencies": { "debug": "2.6.9", "@types/node": "*", }, "optionalDependencies": { "fsevents": "^2", }, }, "${LODASH_SRI}"],
    "debug": ["debug@4.3.4", "", { "dependencies": { "ms": "2.1.2", }, }, "sha512-notbase64,}"],
    "express/debug": ["debug@2.6.9", "", { "dependencies": { "ms": "2.0.0", }, }, ""],
    "express/debug/ms": ["ms@2.0.0", "", {}, ""],
    "ms": ["ms@2.1.2", "", {}, ""],
    "@types/node": ["@types/node@20.11.0", "https://npm.example.internal/", {}, ""],
    "vite": ["rolldown-vite@7.1.0", "", {}, ""],
    "forked": ["forked@github:acme/forked#abc123", {}, "acme-forked-abc123"],
  },
}`;
  it("reads registry packages with their place in the tree, aliases and nested copies", () => {
    const components = parseBunLock(lock);
    expect(components.map(component => `${component.name}@${component.version}`).sort()).toEqual(["@types/node@20.11.0", "debug@2.6.9", "debug@4.3.4", "express@4.18.2", "ms@2.0.0", "ms@2.1.2", "rolldown-vite@7.1.0"]);
    // express's own nested debug (2.6.9), not the top-level one; an optional dependency that is not installed is left out.
    expect(refsOf(find(components, "express").dependsOn)).toEqual(["@types/node@20.11.0", "debug@2.6.9"]);
    expect(refsOf(components.find(component => component.version === "2.6.9")!.dependsOn)).toEqual(["ms@2.0.0"]);
    expect(refsOf(components.find(component => component.version === "4.3.4")!.dependsOn)).toEqual(["ms@2.1.2"]);
  });
  it("marks a package only devDependencies reach as development-only, across workspaces", () => {
    const workspaces = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "app", "dependencies": { "react": "^18.0.0", }, "devDependencies": { "typescript": "^5.0.0", "vitest": "^1.0.0", }, },
    "packages/ui": { "name": "@app/ui", "dependencies": { "clsx": "^2.0.0", }, "devDependencies": { "vite": "^5.0.0", }, },
    "packages/docs": { "name": "@app/docs", "dependencies": { "vite": "^6.0.0", }, },
  },
  "packages": {
    "@app/ui": ["@app/ui@workspace:packages/ui"],
    "@app/docs": ["@app/docs@workspace:packages/docs"],
    "clsx": ["clsx@2.1.0", "", {}, ""],
    "loose-envify": ["loose-envify@1.4.0", "", {}, ""],
    "react": ["react@18.2.0", "", { "dependencies": { "loose-envify": "^1.1.0", }, }, ""],
    "typescript": ["typescript@5.4.0", "", {}, ""],
    "vitest": ["vitest@1.0.0", "", { "dependencies": { "loose-envify": "^1.1.0", "tinyspy": "^2.0.0", }, }, ""],
    "tinyspy": ["tinyspy@2.2.0", "", {}, ""],
    "vite": ["vite@6.0.0", "", {}, ""],
    "@app/ui/vite": ["vite@5.0.0", "", { "dependencies": { "rollup": "^4.0.0", }, }, ""],
    "rollup": ["rollup@4.0.0", "", {}, ""],
  },
}`;
    const dev = parseBunLock(workspaces).filter(component => component.dev).map(component => `${component.name}@${component.version}`).sort();
    // loose-envify is also reached by react; vite 6 is a dependency of @app/docs; @app/ui's own vite 5 is dev.
    expect(dev).toEqual(["rollup@4.0.0", "tinyspy@2.2.0", "typescript@5.4.0", "vite@5.0.0", "vitest@1.0.0"]);
  });
  it("never marks development-only a peer that production may be bound to, and bounds workspace names", () => {
    const peers = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "app", "dependencies": { "ui-kit": "^1.0.0", }, "devDependencies": { "react": "^17.0.0", "tester": "^1.0.0", }, },
    "packages/${"x/".repeat(200)}y": { "name": "${"x/".repeat(200)}y", "devDependencies": { "missing": "^1.0.0", }, },
  },
  "packages": {
    "ui-kit": ["ui-kit@1.0.0", "", { "peerDependencies": { "react": "*", }, }, ""],
    "tester": ["tester@1.0.0", "", { "dependencies": { "react": "^18.0.0", }, }, ""],
    "react": ["react@17.0.2", "", {}, ""],
    "tester/react": ["react@18.2.0", "", {}, ""],
  },
}`;
    // ui-kit's peer react is locked as 17 and 18: production may use either, so neither is development-only.
    expect(parseBunLock(peers).filter(component => component.dev).map(component => `${component.name}@${component.version}`)).toEqual(["tester@1.0.0"]);
    const library = `{ "lockfileVersion": 1, "workspaces": { "": { "name": "lib", "devDependencies": { "file-type": "^20.0.0", "typescript": "^5.0.0", }, "peerDependencies": { "file-type": ">= 20", "typescript": ">= 5", }, "optionalPeers": ["typescript"], }, },
  "packages": { "file-type": ["file-type@20.4.1", "", {}, ""], "typescript": ["typescript@5.4.0", "", {}, ""], }, }`;
    // A required peer is installed by the library's users; an optional one is not.
    expect(parseBunLock(library).map(component => `${component.name}${component.dev ? " dev" : ""}`)).toEqual(["file-type", "typescript dev"]);
    const twoCopies = library.replace('"typescript": ["typescript@5.4.0", "", {}, ""],', '"typescript": ["typescript@5.4.0", "", {}, ""], "x": ["x@1.0.0", "", { "dependencies": { "file-type": "^19", }, }, ""], "x/file-type": ["file-type@19.0.0", "", {}, ""],').replace('"typescript": "^5.0.0", }', '"typescript": "^5.0.0", "x": "^1.0.0", }');
    expect(parseBunLock(twoCopies).filter(component => component.name === "file-type").map(component => `${component.version}${component.dev ? " dev" : ""}`)).toEqual(["20.4.1", "19.0.0"]);
  });
  it("keeps a production peer and its dependencies when the only copy is outside the requesting path", () => {
    const packages = {
      "plugin": ["plugin@1.0.0", "", { peerDependencies: { host: "^1.0.0" } }, ""],
      "tester": ["tester@1.0.0", "", { dependencies: { host: "^1.0.0" } }, ""],
      "tester/host": ["host@1.0.0", "", { dependencies: { helper: "^1.0.0" } }, ""],
      "helper": ["helper@1.0.0", "", {}, ""],
    };
    const root = { name: "app", devDependencies: { tester: "^1.0.0" } };
    const cases = [
      { "": { ...root, dependencies: { plugin: "^1.0.0" } } },
      {
        "": root,
        "packages/one": { name: "one", peerDependencies: { host: "^1.0.0" } },
        "packages/two": { name: "two", peerDependencies: { host: "^1.0.0" } },
      },
    ];
    for (const workspaces of cases) {
      const lock = JSON.stringify({ lockfileVersion: 1, workspaces, packages });
      expect(parseBunLock(lock).filter(component => component.dev).map(component => component.name)).toEqual(["tester"]);
    }
  });
  it("keeps the integrity hash, marks another registry, and reads nothing from broken text", () => {
    const components = parseBunLock(lock);
    expect(find(components, "express").hashes).toEqual([{ alg: "SHA-512", content: LODASH_HEX }]);
    expect(find(components, "@types/node").local).toBe("private-registry");
    expect(find(components, "express").local).toBeUndefined();
    expect(parseBunLock("{ not json")).toEqual([]);
    expect(parseBunLock('{ "lockfileVersion": 1, }')).toEqual([]);
  });
  it("reads a lockfile with comments, and makes no package of a git, tarball, file or workspace entry", () => {
    const odd = `{
  // Bun accepts comments in its text lockfile
  "lockfileVersion": 1, /* block, with "quotes", and a comma, */
  "packages": {
    "tar": ["tar@https://example.org/tar@123.tgz", { "dependencies": { "ms": "*" } }],
    "gitdep": ["gitdep@git+https://github.com/acme/gitdep.git#1.2.3", { }, "acme-gitdep-1.2.3"],
    "local": ["local@file:../local@1.0.0", { }],
    "ws": ["ws@workspace:packages/ws"],
    "ms": ["ms@2.1.3", "", { }, ""], // trailing comment
  },
}`;
    expect(parseBunLock(odd).map(component => `${component.name}@${component.version}`)).toEqual(["ms@2.1.3"]);
  });
  it("adds the peer dependency Bun installed, and merges copies of one version without losing a hash or a private mark", () => {
    const copies = `{
  "lockfileVersion": 1,
  "packages": {
    "react": ["react@18.3.1", "", {}, ""],
    "ui": ["ui@1.0.0", "", { "peerDependencies": { "react": "*" } }, ""],
    "a": ["a@1.0.0", "", { "dependencies": { "dup": "*" } }, ""],
    "a/dup": ["dup@2.0.0", "", { "dependencies": { "react": "*" } }, ""],
    "b": ["b@1.0.0", "", { "dependencies": { "dup": "*" } }, ""],
    "b/dup": ["dup@2.0.0", "https://npm.example.internal/dup-2.0.0.tgz", { "dependencies": { "ui": "*" } }, "${LODASH_SRI}"],
  },
}`;
    const components = parseBunLock(copies);
    expect(refsOf(find(components, "ui").dependsOn)).toEqual(["react@18.3.1"]);
    expect(components.filter(component => component.name === "dup")).toHaveLength(1);
    expect(refsOf(find(components, "dup").dependsOn)).toEqual(["react@18.3.1", "ui@1.0.0"]);
    expect(find(components, "dup").hashes).toEqual([{ alg: "SHA-512", content: LODASH_HEX }]);
    expect(find(components, "dup").local).toBe("private-registry");
  });
  it("keeps a hyphen-led scope, never restores a disputed hash, and binds a peer only when one version is locked", () => {
    const other = Buffer.from("c".repeat(128), "hex").toString("base64");
    const tricky = `{\r  "lockfileVersion": 1, // a comment ended by a bare carriage return\r  "packages": {
    "@-xun/project": ["@-xun/project@2.0.12", "", {}, ""],
    "a/dup": ["dup@1.0.0", "", {}, "${LODASH_SRI}"],
    "b/dup": ["dup@1.0.0", "", {}, "sha512-${other}"],
    "c/dup": ["dup@1.0.0", "", {}, "${LODASH_SRI}"],
    "ui": ["ui@1.0.0", "", { "peerDependencies": { "react": "^18" } }, ""],
    "react": ["react@18.2.0", "", {}, ""],
    "b/react": ["react@18.3.1", "", {}, ""],
  },
}`;
    const components = parseBunLock(tricky);
    expect(find(components, "@-xun/project").version).toBe("2.0.12");
    expect(find(components, "dup").hashes).toBeUndefined();
    expect(find(components, "ui").dependsOn).toEqual([]);   // two versions of react are locked
    expect(parseBunLock('{ "packages": { "x": ["x@1.0.0", "", {,}, ""] } }')).toEqual([]);   // not JSON, even with trailing commas allowed
  });
  it("is found by name in a folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-bun-"));
    try {
      writeFileSync(join(dir, "bun.lock"), lock);
      expect(generateSbom(dir, { toolVersion: "0" }).lockfiles).toEqual([{ path: "bun.lock", label: "Bun", components: 7 }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("Gemfile.lock", () => {
  const lock = `GEM\n  remote: https://rubygems.org/\n  specs:\n    rails (7.1.2)\n      actionpack (= 7.1.2)\n      rack\n    actionpack (7.1.2)\n      rack (>= 2.2.4)\n    rack (3.0.8)\n    nokogiri (1.15.5-x86_64-linux)\n    nokogiri (1.15.5-arm64-darwin)\n\nPLATFORMS\n  ruby\n\nDEPENDENCIES\n  rails\n\nCHECKSUMS\n  actionpack (7.1.2) sha256=${SHA256_HEX}\n  nokogiri (1.15.5-x86_64-linux) sha256=${"e".repeat(64)}\n  nokogiri (1.15.5-arm64-darwin) sha256=${"f".repeat(64)}\n  rack (3.0.8) sha256=${"1".repeat(64)}\n  rails (7.1.2)\n\nBUNDLED WITH\n   2.5.3\n`;
  it("nests dependencies from the spec lines, and reads CHECKSUMS only where one build is unambiguous", () => {
    const components = parseGemfileLock(lock);
    expect(refsOf(find(components, "rails").dependsOn)).toEqual(["actionpack@7.1.2", "rack@3.0.8"]);
    expect(find(components, "actionpack").hashes).toEqual([{ alg: "SHA-256", content: SHA256_HEX }]);
    expect(find(components, "rails").hashes).toBeUndefined();       // no checksum recorded
    expect(find(components, "nokogiri").hashes).toBeUndefined();    // two platform builds
    expect(components.filter(component => component.name === "nokogiri")).toHaveLength(1);
  });
  it("marks gems from git, path and private gem sources as not from rubygems.org", () => {
    const sources = "GIT\n  remote: https://github.com/acme/forked-rack.git\n  revision: 0123456789abcdef0123456789abcdef01234567\n  specs:\n    rack (3.0.9)\n\nPATH\n  remote: .\n  specs:\n    myapp (0.1.0)\n      rack\n\nGEM\n  remote: https://gems.acme.internal/\n  specs:\n    acme-auth (2.0.0)\n\nGEM\n  remote: https://rubygems.org/\n  specs:\n    rails (7.1.2)\n\nPLATFORMS\n  ruby\n";
    const components = parseGemfileLock(sources);
    expect(find(components, "rack").local).toBe("workspace");
    expect(find(components, "myapp").local).toBe("workspace");
    expect(find(components, "acme-auth").local).toBe("private-registry");
    expect(find(components, "rails").local).toBeUndefined();
    expect(parseGemfileLock(lock).some(component => component.local)).toBe(false);
  });
});

describe("composer.lock", () => {
  const lock = JSON.stringify({ packages: [
    { name: "monolog/monolog", version: "3.5.0", dist: { type: "zip", url: "https://x", shasum: "" }, require: { php: ">=8.1", "psr/log": "^2" }, license: ["MIT"] },
    { name: "psr/log", version: "2.0.0", dist: { type: "zip", url: "https://x", shasum: SHA1_HEX }, license: ["MIT", "Custom Terms"] },
  ] });
  it("takes dist.shasum (SHA-1), require edges (not php) and the license list", () => {
    const components = parseComposerLock(lock);
    expect(find(components, "psr/log").hashes).toEqual([{ alg: "SHA-1", content: SHA1_HEX }]);
    expect(find(components, "monolog/monolog").hashes).toBeUndefined();
    expect(refsOf(find(components, "monolog/monolog").dependsOn)).toEqual(["psr/log@2.0.0"]);
    expect(find(components, "psr/log").licenses).toEqual(["MIT", "Custom Terms"]);
  });
  it("marks packages from a path repository as local", () => {
    const sources = JSON.stringify({ packages: [
      { name: "acme/internal", version: "dev-main", dist: { type: "path", url: "../internal", reference: "abc" } },
      { name: "psr/log", version: "2.0.0", source: { type: "git", url: "https://github.com/php-fig/log.git", reference: "abc" }, dist: { type: "zip", url: "https://api.github.com/repos/php-fig/log/zipball/abc" } },
    ] });
    const components = parseComposerLock(sources);
    expect(find(components, "acme/internal").local).toBe("workspace");
    expect(find(components, "psr/log").local).toBeUndefined();
    expect(parseComposerLock(lock).some(component => component.local)).toBe(false);
  });
});

describe("license classification", () => {
  it("id for a valid SPDX id, expression for a valid expression, the stated name otherwise", () => {
    expect(classifyLicense("MIT")).toEqual({ license: { id: "MIT" } });
    expect(classifyLicense("(MIT OR Apache-2.0)")).toEqual({ expression: "(MIT OR Apache-2.0)" });
    expect(classifyLicense("GPL-2.0-only WITH Classpath-exception-2.0")).toEqual({ expression: "GPL-2.0-only WITH Classpath-exception-2.0" });
    expect(classifyLicense("mit")).toEqual({ license: { name: "mit" } });   // wrong case: not guessed
    expect(classifyLicense("SEE LICENSE IN LICENSE.txt")).toEqual({ license: { name: "SEE LICENSE IN LICENSE.txt" } });
    expect(classifyLicense("MIT OR")).toEqual({ license: { name: "MIT OR" } });
    expect(classifyLicense("MIT AND Nope-1.0")).toEqual({ license: { name: "MIT AND Nope-1.0" } });
  });
});

describe("generateSbom with hashes, graph and licenses", () => {
  const dirs: string[] = [];
  const folder = (files: Record<string, string>) => { const dir = mkdtempSync(join(tmpdir(), "0-depth-")); dirs.push(dir); for (const [path, content] of Object.entries(files)) { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), content); } return dir; };
  it("emits sorted hashes, licenses and a dependencies array whose refs all exist", () => {
    try {
      const dir = folder({ "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/b": { version: "1.0.0", integrity: LODASH_SRI, license: "MIT", dependencies: { a: "1", gone: "1" } }, "node_modules/a": { version: "1.0.0", license: "(MIT OR Apache-2.0)" } } }) });
      const { bom } = generateSbom(dir, { toolVersion: "0", now: new Date(0) });
      const b = bom.components.find(component => component.name === "b")!;
      expect(b).toMatchObject({ hashes: [{ alg: "SHA-512", content: LODASH_HEX }], licenses: [{ license: { id: "MIT" } }] });
      expect(bom.components.find(component => component.name === "a")).toMatchObject({ licenses: [{ expression: "(MIT OR Apache-2.0)" }] });
      expect(bom.dependencies).toEqual([{ ref: "pkg:npm/a@1.0.0", dependsOn: [] }, { ref: "pkg:npm/b@1.0.0", dependsOn: ["pkg:npm/a@1.0.0"] }]);
      const refs = new Set(bom.components.map(component => component["bom-ref"]));
      for (const dependency of bom.dependencies!) for (const ref of [dependency.ref, ...dependency.dependsOn]) expect(refs.has(ref)).toBe(true);
    } finally { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); }
  });
  it("omits dependencies when no lockfile records a graph", () => {
    try {
      expect(generateSbom(folder({ "go.mod": "module x\nrequire github.com/a/b v1.0.0\n" }), { toolVersion: "0" }).bom.dependencies).toBeUndefined();
    } finally { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); }
  });
  it("drops a hash that two lockfiles disagree on and unions their edges", () => {
    try {
      const entry = (integrity: string, deps: Record<string, string>) => JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/a": { version: "1.0.0", integrity, dependencies: deps }, "node_modules/x": { version: "1.0.0" }, "node_modules/y": { version: "1.0.0" } } });
      const other = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
      const { bom } = generateSbom(folder({ "package-lock.json": entry(LODASH_SRI, { x: "1" }), "sub/package-lock.json": entry(other, { y: "1" }) }), { toolVersion: "0" });
      expect(bom.components.find(component => component.name === "a")).not.toHaveProperty("hashes");
      expect(bom.dependencies!.find(dependency => dependency.ref === "pkg:npm/a@1.0.0")!.dependsOn).toEqual(["pkg:npm/x@1.0.0", "pkg:npm/y@1.0.0"]);
    } finally { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); }
  });
});
