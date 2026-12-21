import { describe, expect, it } from "vitest";
import { classifyLicense, generateSbom, parseBunLock, parseCargoLock, parseComposerLock, parseGemfileLock, parseNpmLock, parsePnpmLock, parsePoetryLock, parseYarnLock, sriToHashes } from "./index.js";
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
