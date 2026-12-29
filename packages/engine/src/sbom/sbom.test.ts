import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkBomAgainstOsv, generateSbom, packageUrl, parseCargoLock, parseComposerLock, parseGemfileLock, parseGoMod, parseGradleLock, parseMixLock, parseNugetLock, parsePubspecLock, parseNpmLock, parsePipfileLock, parsePnpmLock, parsePoetryLock, parseRequirements, parseYarnLock } from "./index.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
const folder = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "0-sbom-")); dirs.push(dir);
  for (const [path, content] of Object.entries(files)) { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), content); }
  return dir;
};
const names = (components: Array<{ name: string; version: string }>) => components.map(component => `${component.name}@${component.version}`).sort();

describe("lockfile parsers", () => {
  it("npm: v3 packages (scoped, nested, dev, links) and v1 nested dependencies", () => {
    const v3 = JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/lodash": { version: "4.17.20" }, "node_modules/@babel/core": { version: "7.1.0" }, "node_modules/a/node_modules/lodash": { version: "3.0.0" }, "node_modules/vitest": { version: "5.1.0", dev: true }, "node_modules/local": { link: true, resolved: "../local" } } });
    expect(names(parseNpmLock(v3))).toEqual(["@babel/core@7.1.0", "lodash@3.0.0", "lodash@4.17.20", "vitest@5.1.0"]);
    expect(parseNpmLock(v3).find(component => component.name === "vitest")?.dev).toBe(true);
    const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { express: { version: "4.17.1", dependencies: { qs: { version: "6.7.0" } } }, other: { version: "file:../other" } } });
    expect(names(parseNpmLock(v1))).toEqual(["express@4.17.1", "qs@6.7.0"]);
    const v1Alias = JSON.stringify({ lockfileVersion: 1, dependencies: { "my-lodash": { version: "npm:lodash@4.17.21" } } });
    expect(names(parseNpmLock(v1Alias))).toEqual(["lodash@4.17.21"]);
    expect(parseNpmLock("not json")).toEqual([]);
  });
  it("npm: workspaces keep their package name and their links to each other", () => {
    // As npm 11 writes it: no `name` for a workspace whose folder has the same name.
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "root", workspaces: ["packages/*"] }, "node_modules/@demo/core": { resolved: "packages/core", link: true }, "node_modules/api": { resolved: "packages/api", link: true }, "node_modules/lodash": { version: "4.17.21" }, "packages/api": { version: "1.0.0", dependencies: { "@demo/core": "*" } }, "packages/core": { name: "@demo/core", version: "2.0.0", dependencies: { lodash: "^4" } } } });
    const parsed = parseNpmLock(lock);
    expect(parsed.map(item => [item.name, item.version, item.local, item.dependsOn])).toEqual([
      ["lodash", "4.17.21", undefined, []],
      ["api", "1.0.0", "workspace", [{ name: "@demo/core", version: "2.0.0" }]],
      ["@demo/core", "2.0.0", "workspace", [{ name: "lodash", version: "4.17.21" }]],
    ]);
  });
  it("pnpm: v9 keys with peer suffixes, v6 leading slash, v5 slash versions", () => {
    const lock = "lockfileVersion: '9.0'\npackages:\n  '@scope/name@1.2.3':\n    resolution: {integrity: x}\n  react-dom@18.2.0(react@18.2.0):\n    dev: true\n  /left-pad@1.3.0:\n    resolution: {integrity: y}\n  /old-style/2.0.1:\n    resolution: {integrity: z}\n";
    expect(names(parsePnpmLock(lock))).toEqual(["@scope/name@1.2.3", "left-pad@1.3.0", "old-style@2.0.1", "react-dom@18.2.0"]);
    expect(parsePnpmLock(lock).find(component => component.name === "react-dom")?.dev).toBe(true);
    expect(parsePnpmLock(": : :")).toEqual([]);
  });
  it("pnpm v13 (pnpm 12): the integrity beside the resolution is the package's hash", () => {
    const sri = "sha512-" + Buffer.alloc(64, 1).toString("base64");
    const lock = `lockfileVersion: '13.0'\nprojects:\n  .:\n    dependencies:\n      react: {specifier: ^18.2.0, version: 18.2.0}\npackages:\n  react@18.2.0: {integrity: ${sri}, dependencies: {loose-envify: 1.4.0}}\n  loose-envify@1.4.0:\n    integrity: ${sri}\n    resolution: {tarball: https://corp.example/loose-envify-1.4.0.tgz}\n`;
    const parsed = parsePnpmLock(lock);
    expect(parsed.map(component => `${component.name} ${component.hashes?.map(hash => hash.alg).join(",")}${component.local ? ` ${component.local}` : ""}`)).toEqual(["react SHA-512", "loose-envify SHA-512 private-registry"]);
    expect(parsed[0]!.dependsOn).toEqual([{ name: "loose-envify", version: "1.4.0" }]);
  });
  it("pnpm v9: a package only devDependencies reach is dev, as pnpm marked it before v9", () => {
    // v9 dropped `dev: true` from packages; the importers and snapshots still say what each importer pulls in.
    const lock = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      react:",
      "        specifier: ^18.2.0",
      "        version: 18.2.0",
      "      shared:",
      "        specifier: workspace:*",
      "        version: link:packages/shared",
      "    devDependencies:",
      "      vitest:",
      "        specifier: ^1.0.0",
      "        version: 1.0.0(@types/node@20.0.0)",
      "      both:",
      "        specifier: ^1.0.0",
      "        version: 1.0.0",
      "  packages/shared:",
      "    optionalDependencies:",
      "      fsevents:",
      "        specifier: ^2.3.0",
      "        version: 2.3.3",
      "    devDependencies:",
      "      typescript:",
      "        specifier: ^5.0.0",
      "        version: 5.4.0",
      "      my-alias:",
      "        specifier: npm:tinyspy@^2.0.0",
      "        version: tinyspy@2.2.0",
      "packages:",
      "  '@types/node@20.0.0': {resolution: {integrity: sha512-a}}",
      "  both@1.0.0: {resolution: {integrity: sha512-b}}",
      "  fsevents@2.3.3: {resolution: {integrity: sha512-c}}",
      "  js-tokens@4.0.0: {resolution: {integrity: sha512-d}}",
      "  loose-envify@1.4.0: {resolution: {integrity: sha512-e}}",
      "  react@18.2.0: {resolution: {integrity: sha512-f}}",
      "  tinyspy@2.2.0: {resolution: {integrity: sha512-g}}",
      "  typescript@5.4.0: {resolution: {integrity: sha512-h}}",
      "  vitest@1.0.0: {resolution: {integrity: sha512-i}}",
      "snapshots:",
      "  '@types/node@20.0.0': {}",
      "  both@1.0.0: {}",
      "  fsevents@2.3.3: {}",
      "  js-tokens@4.0.0: {}",
      "  loose-envify@1.4.0:",
      "    dependencies:",
      "      js-tokens: 4.0.0",
      "  react@18.2.0:",
      "    dependencies:",
      "      both: 1.0.0",
      "      loose-envify: 1.4.0",
      "  tinyspy@2.2.0: {}",
      "  typescript@5.4.0: {}",
      "  vitest@1.0.0(@types/node@20.0.0):",
      "    dependencies:",
      "      '@types/node': 20.0.0",
      "      both: 1.0.0",
      "",
    ].join("\n");
    expect(parsePnpmLock(lock).map(component => `${component.name}@${component.version}${component.dev ? " dev" : ""}`)).toEqual([
      "@types/node@20.0.0 dev", "both@1.0.0", "fsevents@2.3.3", "js-tokens@4.0.0", "loose-envify@1.4.0", "react@18.2.0", "tinyspy@2.2.0 dev", "typescript@5.4.0 dev", "vitest@1.0.0 dev",
    ]);
  });
  it("pnpm v13 (pnpm 12): the importers are `projects`, and the edges are on the packages", () => {
    const lock = [
      "lockfileVersion: '13.0'",
      "projects:",
      "  .:",
      "    dependencies:",
      "      react: {specifier: ^18.2.0, version: 18.2.0}",
      "    devDependencies:",
      "      tsx: {specifier: ^4.0.0, version: 4.0.0}",
      "packages:",
      "  esbuild@0.20.0: {integrity: sha512-a}",
      "  loose-envify@1.4.0: {integrity: sha512-b}",
      "  react@18.2.0: {integrity: sha512-c, dependencies: {loose-envify: 1.4.0}}",
      "  tsx@4.0.0: {integrity: sha512-d, dependencies: {esbuild: 0.20.0}}",
      "",
    ].join("\n");
    expect(parsePnpmLock(lock).map(component => `${component.name}@${component.version}${component.dev ? " dev" : ""}`)).toEqual(["esbuild@0.20.0 dev", "loose-envify@1.4.0", "react@18.2.0", "tsx@4.0.0 dev"]);
  });
  it("pnpm v13: bound production peers and their dependencies are required", () => {
    const lock = JSON.stringify({
      lockfileVersion: "13.0",
      projects: {
        ".": {
          dependencies: {
            plugin: { specifier: "^1.0.0", version: "1.0.0", with: { "variant-host": "1.0.0" } },
          },
          devDependencies: {
            host: { specifier: "^1.0.0", version: "1.0.0" },
            "variant-host": { specifier: "^1.0.0", version: "1.0.0" },
            "declared-peer": { specifier: "^1.0.0", version: "1.0.0" },
          },
        },
      },
      packages: {
        "plugin@1.0.0": {
          peerDependencies: {
            host: { specifier: "^1.0.0", version: "1.0.0" },
            "declared-peer": "1.0.0",
          },
          snapshots: [
            { peerDependencies: { "variant-host": { version: "1.0.0", below: true } } },
            { unboundPeerDependencies: ["variant-host"] },
          ],
        },
        "host@1.0.0": { dependencies: { helper: "1.0.0" } },
        "variant-host@1.0.0": {},
        "helper@1.0.0": {},
        "declared-peer@1.0.0": {},
      },
    });
    expect(parsePnpmLock(lock).filter(component => component.dev).map(component => component.name)).toEqual(["declared-peer"]);
  });
  it("pnpm v9 dev: peer variants keep their own dependencies, and an alias to a name starting with git is a package", () => {
    const lock = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      plugin:",
      "        specifier: ^1.0.0",
      "        version: 1.0.0(host@1.0.0)",
      "      slugger:",
      "        specifier: npm:github-slugger@^2.0.0",
      "        version: github-slugger@2.0.0",
      "    devDependencies:",
      "      host:",
      "        specifier: ^2.0.0",
      "        version: 2.0.0",
      "      github-slugger:",
      "        specifier: ^2.0.0",
      "        version: 2.0.0",
      "packages:",
      "  github-slugger@2.0.0: {resolution: {integrity: sha512-a}}",
      "  host@1.0.0: {resolution: {integrity: sha512-b}}",
      "  host@2.0.0: {resolution: {integrity: sha512-c}}",
      "  plugin@1.0.0: {resolution: {integrity: sha512-d}}",
      "  only-with-host-2@1.0.0: {resolution: {integrity: sha512-e}}",
      "snapshots:",
      "  github-slugger@2.0.0: {}",
      "  host@1.0.0: {}",
      "  host@2.0.0:",
      "    dependencies:",
      "      plugin: 1.0.0(host@2.0.0)",
      "  plugin@1.0.0(host@1.0.0):",
      "    dependencies:",
      "      host: 1.0.0",
      "  plugin@1.0.0(host@2.0.0):",
      "    dependencies:",
      "      host: 2.0.0",
      "      only-with-host-2: 1.0.0",
      "  only-with-host-2@1.0.0: {}",
      "",
    ].join("\n");
    expect(parsePnpmLock(lock).map(component => `${component.name}@${component.version}${component.dev ? " dev" : ""}`)).toEqual([
      "github-slugger@2.0.0", "host@1.0.0", "host@2.0.0 dev", "plugin@1.0.0", "only-with-host-2@1.0.0 dev",
    ]);
  });
  it("pnpm: a package's own dev flag in one document is not overridden by the walk of another", () => {
    const pinned = "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      a:\n        specifier: ^1.0.0\n        version: 1.0.0\npackages:\n  a@1.0.0: {resolution: {integrity: sha512-a}}\nsnapshots:\n  a@1.0.0: {}\n";
    const flagged = "lockfileVersion: '6.0'\npackages:\n  /a@1.0.0:\n    resolution: {integrity: sha512-a}\n    dev: false\n";
    expect(parsePnpmLock(`${flagged}---\n${pinned}`).map(component => component.dev ?? false)).toEqual([false]);
  });
  it("pnpm dev: a package another document uses in production is not dev, and an alias may start with a digit", () => {
    const doc = (field: string, name: string, version: string, extra = "") => `lockfileVersion: '9.0'\nimporters:\n  .:\n    ${field}:\n      ${name}:\n        specifier: ^1.0.0\n        version: ${version}\npackages:\n  shared@1.0.0: {resolution: {integrity: sha512-a}}\n${extra}snapshots:\n  shared@1.0.0: {}\n`;
    expect(parsePnpmLock(`${doc("dependencies", "shared", "1.0.0")}---\n${doc("devDependencies", "shared", "1.0.0")}`).map(component => component.dev ?? false)).toEqual([false]);
    const alias = "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      graph:\n        specifier: npm:3d-force-graph@^1.2.3\n        version: 3d-force-graph@1.2.3\npackages:\n  3d-force-graph@1.2.3: {resolution: {integrity: sha512-a}}\n  three@0.160.0: {resolution: {integrity: sha512-b}}\nsnapshots:\n  3d-force-graph@1.2.3:\n    dependencies:\n      three: 0.160.0\n  three@0.160.0: {}\n";
    expect(parsePnpmLock(alias).map(component => `${component.name}@${component.version}${component.dev ? " dev" : ""}`)).toEqual(["3d-force-graph@1.2.3 dev", "three@0.160.0 dev"]);
    expect(parsePnpmLock(alias.replaceAll("3d-force-graph", "3d_graph")).map(component => `${component.name}${component.dev ? " dev" : ""}`)).toEqual(["3d_graph dev", "three dev"]);
    const v6dev = "lockfileVersion: '6.0'\npackages:\n  /shared@1.0.0:\n    resolution: {integrity: sha512-a}\n    dev: true\n";
    expect(parsePnpmLock(`${v6dev}---\n${doc("dependencies", "shared", "1.0.0")}`).map(component => component.dev ?? false)).toEqual([false]);
  });
  it("pnpm v6: the packages' own dev flags are kept as written", () => {
    const lock = "lockfileVersion: '6.0'\nimporters:\n  .:\n    devDependencies:\n      a:\n        specifier: ^1.0.0\n        version: 1.0.0\npackages:\n  /a@1.0.0:\n    resolution: {integrity: sha512-a}\n    dev: false\n";
    expect(parsePnpmLock(lock).map(component => component.dev ?? false)).toEqual([false]);
  });
  it("pnpm: keeps packages whose names contain an underscore", () => {
    const v9 = "lockfileVersion: '9.0'\npackages:\n  string_decoder@1.3.0:\n    resolution: {integrity: sha512-AAAA}\n  '@scope/snake_case@2.0.0':\n    resolution: {integrity: sha512-AAAA}\nsnapshots:\n  string_decoder@1.3.0:\n    dependencies:\n      '@scope/snake_case': 2.0.0\n  '@scope/snake_case@2.0.0(react@18.2.0)': {}\n";
    expect(names(parsePnpmLock(v9))).toEqual(["@scope/snake_case@2.0.0", "string_decoder@1.3.0"]);
    expect(parsePnpmLock(v9).find(component => component.name === "string_decoder")?.dependsOn).toEqual([{ name: "@scope/snake_case", version: "2.0.0" }]);
    const v5 = "lockfileVersion: 5.4\npackages:\n  /string_decoder/1.1.1:\n    resolution: {integrity: sha512-AAAA}\n  /snake_case/2.0.0_react@18.2.0:\n    resolution: {integrity: sha512-AAAA}\n";
    expect(names(parsePnpmLock(v5))).toEqual(["snake_case@2.0.0", "string_decoder@1.1.1"]);
  });
  it("yarn: classic and berry headers, grouped specs", () => {
    const classic = '# yarn lockfile v1\n\n"@babel/code-frame@^7.0.0", "@babel/code-frame@^7.8.3":\n  version "7.12.13"\n  resolved "https://x"\n\nlodash@^4.17.0:\n  version "4.17.21"\n';
    expect(names(parseYarnLock(classic))).toEqual(["@babel/code-frame@7.12.13", "lodash@4.17.21"]);
    const berry = '__metadata:\n  version: 6\n\n"chalk@npm:^4.0.0":\n  version: 4.1.2\n  resolution: "chalk@npm:4.1.2"\n';
    expect(names(parseYarnLock(berry))).toContain("chalk@4.1.2");
  });
  it("yarn: npm aliases are named after the package they install", () => {
    const classic = '# yarn lockfile v1\n\n"@isaacs/cliui@^8.0.2":\n  version "8.0.2"\n  dependencies:\n    string-width-cjs "npm:string-width@^4.2.0"\n\n"string-width-cjs@npm:string-width@^4.2.0", string-width@^4.1.0:\n  version "4.2.3"\n  resolved "https://registry.yarnpkg.com/string-width/-/string-width-4.2.3.tgz"\n\n"my-types@npm:@types/node@^20.0.0":\n  version "20.1.0"\n';
    const parsed = parseYarnLock(classic);
    expect(names(parsed)).toEqual(["@isaacs/cliui@8.0.2", "@types/node@20.1.0", "string-width@4.2.3"]);
    expect(parsed.find(item => item.name === "@isaacs/cliui")?.dependsOn).toEqual([{ name: "string-width", version: "4.2.3" }]);
    const berry = '__metadata:\n  version: 6\n\n"string-width-cjs@npm:string-width@npm:^4.2.0, string-width@npm:^4.1.0":\n  version: 4.2.3\n  resolution: "string-width@npm:4.2.3"\n';
    expect(parseYarnLock(berry).map(item => [item.name, item.version, item.local])).toEqual([["string-width", "4.2.3", undefined]]);
  });
  it("yarn: a package is named up to its first @, not one inside its range", () => {
    const patched = (name: string, range: string, version: string, rest: string) => `"${name}@npm:${range}":\n  version: ${version}\n  resolution: "${name}@npm:${version}"\n\n"${name}@patch:${name}@npm%3A${range}#${rest}":\n  version: ${version}\n  resolution: "${name}@patch:${name}@npm%3A${version}#${rest}::version=${version}&hash=5786d5"\n\n`;
    const berry = `__metadata:\n  version: 8\n\n${patched("typescript", "^5.9.2", "5.9.2", "optional!builtin<compat/typescript>")}${patched("@types/mdx", "2.0.14", "2.0.14", "~/.yarn/patches/@types-mdx-npm-2.0.14-ebb2ecb0d6.patch")}"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n    "@types/mdx": "patch:@types/mdx@npm%3A2.0.14#~/.yarn/patches/@types-mdx-npm-2.0.14-ebb2ecb0d6.patch"\n    typescript: "npm:^5.9.2"\n`;
    const parsed = parseYarnLock(berry);
    // Each patched package once, as the public package it is.
    expect(parsed.map(item => [item.name, item.version, item.local])).toEqual([["typescript", "5.9.2", undefined], ["@types/mdx", "2.0.14", undefined], ["app", "0.0.0-use.local", "workspace"]]);
    expect(parsed.at(-1)?.dependsOn).toEqual([{ name: "@types/mdx", version: "2.0.14" }, { name: "typescript", version: "5.9.2" }]);
    const classic = '# yarn lockfile v1\n\n"left-pad@git+ssh://git@github.com/left-pad/left-pad.git#v1.3.0":\n  version "1.3.0"\n  resolved "git+ssh://git@github.com/left-pad/left-pad.git#2fca6157fcca165438e0f9495cf0e5a4e6f71349"\n';
    expect(parseYarnLock(classic).map(item => [item.name, item.version, item.local])).toEqual([["left-pad", "1.3.0", "workspace"]]);
  });
  it("Cargo: registry crates only, not the workspace's own", () => {
    const lock = '[[package]]\nname = "mine"\nversion = "0.1.0"\n\n[[package]]\nname = "serde"\nversion = "1.0.190"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\ndependencies = [\n "serde_derive",\n]\n';
    expect(names(parseCargoLock(lock))).toEqual(["serde@1.0.190"]);
  });
  it("Go: require blocks and single lines, comments ignored", () => {
    const mod = "module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.1\n\tgolang.org/x/text v0.14.0 // indirect\n)\n\nrequire github.com/stretchr/testify v1.8.4\n";
    expect(names(parseGoMod(mod))).toEqual(["github.com/gin-gonic/gin@v1.9.1", "github.com/stretchr/testify@v1.8.4", "golang.org/x/text@v0.14.0"]);
    const modReplace = `${mod}replace (\n\tgolang.org/x/text v0.14.0 => example.com/fork/text v0.15.0\n\tgithub.com/stretchr/testify => ../local-testify\n)\n`;
    expect(names(parseGoMod(modReplace))).toEqual(["example.com/fork/text@v0.15.0", "github.com/gin-gonic/gin@v1.9.1", "github.com/stretchr/testify@v1.8.4"]);
    expect(parseGoMod(modReplace).find(c => c.name === "github.com/stretchr/testify")?.local).toBe("workspace");
    const precedence = "require golang.org/x/text v0.14.0\nreplace golang.org/x/text => example.com/any/text v0.1.0\nreplace golang.org/x/text v0.14.0 => example.com/exact/text v0.2.0\nreplace example.com/any/text v0.1.0 => example.com/chained/text v0.3.0\n";
    expect(names(parseGoMod(precedence))).toEqual(["example.com/exact/text@v0.2.0"]);
  });
  it("Python: poetry.lock, Pipfile.lock, and only pinned requirements", () => {
    expect(names(parsePoetryLock('[[package]]\nname = "Django"\nversion = "4.2.7"\ndescription = "x"\n\n[metadata]\nlock-version = "2.0"\n'))).toEqual(["Django@4.2.7"]);
    expect(parsePoetryLock(`[[package]]\nname = "demo"\nversion = "1.0.0"\nfiles = [{file = "demo-1.0.0.tar.gz", hash = "sha256:${"a".repeat(64)}"}]\n`)[0]?.hashes).toEqual([{ alg: "SHA-256", content: "a".repeat(64) }]);
    const pipfile = JSON.stringify({ default: { requests: { version: "==2.31.0" } }, develop: { pytest: { version: "==7.4.0" } } });
    expect(parsePipfileLock(pipfile).map(component => `${component.name}@${component.version}${component.dev ? " dev" : ""}`).sort()).toEqual(["pytest@7.4.0 dev", "requests@2.31.0"]);
    expect(names(parseRequirements("# c\nflask==2.3.2 # web\nrequests[security]==2.31.0 ; python_version > '3'\nnumpy>=1.0\n-r other.txt\ngit+https://x/y.git\n"))).toEqual(["flask@2.3.2", "requests@2.31.0"]);
    expect(names(parseRequirements(`pinned==1.2.3 --hash=sha256:${"b".repeat(64)}\n`))).toEqual(["pinned@1.2.3"]);
  });
});

describe("more ecosystems", () => {
  it("Bundler: only the specs, not the gems' own dependency lines or platforms' suffixes", () => {
    const lock = "GEM\n  remote: https://rubygems.org/\n  specs:\n    rails (7.1.2)\n      actionpack (= 7.1.2)\n    nokogiri (1.15.5-x86_64-linux)\n    rack (3.0.8)\n\nPLATFORMS\n  ruby\n";
    expect(names(parseGemfileLock(lock))).toEqual(["nokogiri@1.15.5", "rack@3.0.8", "rails@7.1.2"]);
    expect(names(parseGemfileLock("GEM\n  remote: https://rubygems.org/\n  specs:\n    ffi (1.16.3-jruby)\n"))).toEqual(["ffi@1.16.3"]);
  });
  it("Composer: packages and dev packages, without a leading v", () => {
    const lock = JSON.stringify({ packages: [{ name: "Monolog/Monolog", version: "v3.5.0" }], "packages-dev": [{ name: "phpunit/phpunit", version: "10.5.1" }] });
    expect(parseComposerLock(lock).map(component => `${component.name}@${component.version}${component.dev ? " dev" : ""}`)).toEqual(["Monolog/Monolog@3.5.0", "phpunit/phpunit@10.5.1 dev"]);
    expect(packageUrl(parseComposerLock(lock)[0]!)).toBe("pkg:composer/monolog/monolog@3.5.0");
  });
  it("NuGet: resolved versions per framework, not the project's own references", () => {
    const lock = JSON.stringify({ version: 1, dependencies: { "net8.0": { "Newtonsoft.Json": { type: "Direct", resolved: "13.0.3" }, "My.Lib": { type: "Project" }, "System.Text.Json": { type: "Transitive", resolved: "8.0.0" } } } });
    expect(names(parseNugetLock(lock))).toEqual(["Newtonsoft.Json@13.0.3", "System.Text.Json@8.0.0"]);
  });
  it("counts a package locked for several target frameworks once in the lockfile summary", () => {
    // Shape of a real packages.lock.json: the same packages under each of 6 frameworks, which listed 24 for 4 packages.
    const frameworks = ["netcoreapp3.1", "net40", "net452", "net462", "net472", "net48"];
    const deps = { "GitVersion.MsBuild": { type: "Direct", resolved: "5.6.11" }, "Microsoft.SourceLink.GitHub": { type: "Direct", resolved: "1.0.0" }, "Microsoft.Build.Tasks.Git": { type: "Transitive", resolved: "1.0.0" }, "Microsoft.SourceLink.Common": { type: "Transitive", resolved: "1.0.0" } };
    const lock = JSON.stringify({ version: 1, dependencies: Object.fromEntries(frameworks.map(framework => [framework, deps])) });
    const result = generateSbom(folder({ "packages.lock.json": lock }), { toolVersion: "0" });
    expect(result.lockfiles).toEqual([{ path: "packages.lock.json", label: "NuGet", components: 4 }]);
    expect(result.bom.components).toHaveLength(4);
    // Two spellings of one PyPI name are one package URL, and one component.
    const python = generateSbom(folder({ "requirements.txt": "Foo_Bar==1.0\nfoo-bar==1.0\nother==2.0\n" }), { toolVersion: "0" });
    expect([python.lockfiles[0]!.components, python.bom.components.length]).toEqual([2, 2]);
  });
  it("Gradle: group, artifact and version from the lockfile", () => {
    const lock = "# This is a Gradle generated file for dependency locking.\ncom.google.guava:guava:32.1.3-jre=compileClasspath,runtimeClasspath\norg.slf4j:slf4j-api:2.0.9=runtimeClasspath\nempty=annotationProcessor\n";
    expect(names(parseGradleLock(lock))).toEqual(["com.google.guava/guava@32.1.3-jre", "org.slf4j/slf4j-api@2.0.9"]);
    expect(packageUrl(parseGradleLock(lock)[0]!)).toBe("pkg:maven/com.google.guava/guava@32.1.3-jre");
  });
  it("Dart: hosted packages with versions, not SDK or path packages", () => {
    const lock = 'packages:\n  http:\n    dependency: "direct main"\n    source: hosted\n    version: "1.1.0"\n  flutter:\n    dependency: "direct main"\n    source: sdk\n    version: "0.0.0"\n  lints:\n    dependency: "direct dev"\n    source: hosted\n    version: "3.0.0"\n';
    expect(parsePubspecLock(lock).map(component => `${component.name}@${component.version}${component.dev ? " dev" : ""}`)).toEqual(["http@1.1.0", "lints@3.0.0 dev"]);
  });
  it("Dart: a package hosted anywhere but pub.dev is marked as from a private registry", () => {
    const hosted = (name: string, url?: string) => `  ${name}:\n    dependency: transitive\n    description:\n      name: ${name}\n${url === undefined ? "" : `      url: "${url}"\n`}    source: hosted\n    version: "1.0.0"\n`;
    // pub.dev, its old name (with http in older locks), Flutter's documented China mirrors, and no URL at all are public.
    const lock = "packages:\n" + hosted("http", "https://pub.dev") + hosted("path", "https://pub.dartlang.org") + hosted("meta", "http://pub.dartlang.org") + hosted("args")
      + hosted("dio", "https://pub.flutter-io.cn") + hosted("intl", "https://mirrors.tuna.tsinghua.edu.cn/dart-pub/") + hosted("crypto", "https://mirror.sjtu.edu.cn/dart-pub")
      + hosted("rive_gamekit", "https://onepub.dev/api/xuppsdavuh/") + hosted("ban_communication", "https://dart.cloudsmith.io/nyx/nyx_modules/")
      + hosted("internal", "https://pub.dev.corp.example") + hosted("other", "https://mirrors.tuna.tsinghua.edu.cn/private-pub");
    expect(parsePubspecLock(lock).filter(component => component.local).map(component => `${component.name} ${component.local}`)).toEqual(["rive_gamekit private-registry", "ban_communication private-registry", "internal private-registry", "other private-registry"]);
    expect(parsePubspecLock(lock)).toHaveLength(11);
  });
  it("Mix: hex packages", () => {
    expect(names(parseMixLock('%{\n  "phoenix": {:hex, :phoenix, "1.7.10", "abc", [:mix], [], "hexpm", "def"},\n  "plug": {:hex, :plug, "1.15.2", "x", [:mix], [], "hexpm", "y"},\n}\n'))).toEqual(["phoenix@1.7.10", "plug@1.15.2"]);
  });
  it("Mix: the Hex package name, and packages from a private Hex organization or repository marked private", () => {
    // `{:my_json, hex: :jason}` locks under the app name; OSV and the purl know the package by its Hex name.
    // A dependency's own `repo: "hexpm"` inside the list must not be read as the package's repository.
    const lock = '%{\n'
      + '  "my_json": {:hex, :jason, "1.4.1", "aa", [:mix], [{:decimal, "~> 1.0", [hex: :decimal, repo: "hexpm", optional: true]}], "hexpm", "bb"},\n'
      + '  "meme": {:hex, :meme, "0.2.3", "cc", [:mix], [{:cachex, "~> 3.2", [hex: :cachex, repo: "hexpm", optional: false]}], "hexpm:coingaming", "dd"},\n'
      + '  "internal": {:hex, :internal, "0.1.0", "ee", [:mix], [], "acme_repo", "ff"},\n'
      + '  "old": {:hex, :old, "0.1.0", "11", [:mix], [], "hexpm"},\n'
      + '  "older": {:hex, :older, "0.2.0", "22", [:mix], [], "hexpm:acme", nil},\n'
      + '}\n';
    expect(parseMixLock(lock).map(component => `${component.name}@${component.version}${component.local ? ` ${component.local}` : ""}`)).toEqual(["jason@1.4.1", "meme@0.2.3 private-registry", "internal@0.1.0 private-registry", "old@0.1.0", "older@0.2.0 private-registry"]);
  });
});

describe("hostile lockfiles", () => {
  it("strips requirements comments and continuations as before", () => {
    expect(names(parseRequirements("flask==2.0.1   # web\nrequests==2.31.0 \\\n  --hash=sha256:abc\nnot-pinned>=1\n"))).toEqual(["flask@2.0.1", "requests@2.31.0"]);
    expect(parseRequirements("\n\n  --index-url https://corp.example/simple\nflask==2.0.1\n")[0]!.local).toBe("private-registry");
  });
  it("parses long runs of spaces, newlines, markers and digits in linear time", () => {
    // Each of these took minutes or more with the regexes they replace; a lockfile may be up to 64 MiB.
    const run = 200_000;
    const started = Date.now();
    expect(parseRequirements(`${" ".repeat(run)}x\n${"\n".repeat(run)}!`)).toEqual([]);
    expect(parseGoMod(`${"/".repeat(run)}\n${" ".repeat(run)}x\n`)).toEqual([]);
    expect(parsePnpmLock(`lockfileVersion: '6.0'\npackages:\n  /${"(".repeat(run)}x:\n    resolution: {}\n  /${"_".repeat(run)}x:\n    resolution: {}\n`)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("package URLs", () => {
  it("encodes scoped npm names, normalises Python names, and keeps Go paths", () => {
    expect(packageUrl({ ecosystem: "npm", name: "@Babel/Core", version: "7.1.0" })).toBe("pkg:npm/%40babel/core@7.1.0");
    expect(packageUrl({ ecosystem: "pypi", name: "My_Package.X", version: "1.0" })).toBe("pkg:pypi/my-package-x@1.0");
    expect(packageUrl({ ecosystem: "golang", name: "github.com/a/b", version: "v1.0.0" })).toBe("pkg:golang/github.com/a/b@v1.0.0");
    expect(packageUrl({ ecosystem: "cargo", name: "serde", version: "1.0.0" })).toBe("pkg:cargo/serde@1.0.0");
  });
});

describe("generateSbom", () => {
  it("writes a sorted CycloneDX 1.6 document from every lockfile it finds, skipping dependency folders", () => {
    const dir = folder({
      "package-lock.json": JSON.stringify({ packages: { "node_modules/lodash": { version: "4.17.20" }, "node_modules/vitest": { version: "5.1.0", dev: true } } }),
      "services/api/go.mod": "module x\nrequire github.com/gin-gonic/gin v1.9.1\n",
      "node_modules/leftover/package-lock.json": JSON.stringify({ packages: { "node_modules/ignored": { version: "1.0.0" } } }),
    });
    const { bom, lockfiles } = generateSbom(dir, { name: "app", toolVersion: "0.0.0", now: new Date("2026-01-01T00:00:00Z") });
    expect(bom).toMatchObject({ bomFormat: "CycloneDX", specVersion: "1.6", version: 1, metadata: { timestamp: "2026-01-01T00:00:00.000Z", component: { name: "app" } } });
    expect(bom.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(bom.components.map(component => component.purl)).toEqual(["pkg:golang/github.com/gin-gonic/gin@v1.9.1", "pkg:npm/lodash@4.17.20", "pkg:npm/vitest@5.1.0"]);
    expect(bom.components.find(component => component.name === "vitest")?.scope).toBe("excluded");
    expect(lockfiles.map(lock => lock.path)).toEqual(["package-lock.json", "services/api/go.mod"]);
  });
  it("is the same SBOM for the same lockfiles, and a component is development-only only when every lockfile says so", () => {
    const dir = folder({ "package-lock.json": JSON.stringify({ packages: { "node_modules/a": { version: "1.0.0", dev: true } } }), "sub/package-lock.json": JSON.stringify({ packages: { "node_modules/a": { version: "1.0.0" } } }) });
    const one = generateSbom(dir, { toolVersion: "0", now: new Date(0) }); const two = generateSbom(dir, { toolVersion: "0", now: new Date(0) });
    expect(JSON.stringify(one.bom)).toBe(JSON.stringify(two.bom));
    expect(one.bom.components).toHaveLength(1);
    expect(one.bom.components[0]!.scope).toBeUndefined();
  });
  it("finds nothing in a folder with no supported lockfile", () => {
    expect(generateSbom(folder({ "readme.md": "hi" }), { toolVersion: "0" }).bom.components).toEqual([]);
  });
  it("reads lockfiles and build scripts with Windows (CRLF) line endings like LF ones", () => {
    const files = {
      "yarn.lock": '# yarn lockfile v1\n\nlodash@^4.17.0:\n  version "4.17.20"\n',
      "berry/yarn.lock": '__metadata:\n  version: 6\n\n"minimist@npm:^1.2.0":\n  version: 1.2.5\n',
      "Gemfile.lock": "GEM\n  remote: https://rubygems.org/\n  specs:\n    rack (2.2.3)\n\nPLATFORMS\n  ruby\n",
      "build.gradle": "dependencies {\n    implementation 'org.apache.logging.log4j:log4j-core:2.14.1'\n}\n",
      "requirements.txt": "flask==2.0.1 \\\n    --hash=sha256:0000000000000000000000000000000000000000000000000000000000000000\n",
    };
    const purls = (input: Record<string, string>) => generateSbom(folder(input), { toolVersion: "0" }).bom.components.map(component => component.purl);
    const expected = ["pkg:gem/rack@2.2.3", "pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1", "pkg:npm/lodash@4.17.20", "pkg:npm/minimist@1.2.5", "pkg:pypi/flask@2.0.1"];
    expect(purls(files)).toEqual(expected);
    expect(purls(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, content.replace(/\n/g, "\r\n")])))).toEqual(expected);
  });
  it("follows `-r` includes of a requirements.txt, as pip does, but never out of the scanned folder", () => {
    const outside = mkdtempSync(join(tmpdir(), "0-sbom-outside-")); dirs.push(outside);
    writeFileSync(join(outside, "secret.txt"), "leaked==1.0.0\n");
    const root = folder({
      // The layout many Django projects use: the top file only points at the real list.
      // A byte-order mark before the first include, as Windows editors write it; then the forms pip accepts and the ones it must not follow.
      "requirements.txt": `\uFEFF-r requirements/production.txt\n--requirement=requirements/tools.txt\n-r "requirements/dev deps.txt"\n-rrequirements/docs#v2.txt\n-c requirements/constraints.txt\n-r ${join(outside, "secret.txt")}\n-r ../${basename(outside)}/secret.txt\n-r \\\\server\\share\\r.txt\n-r file:requirements/constraints.txt\n-r https://example.com/r.txt\n`,
      "requirements/production.txt": "-r base.txt  # shared\ngunicorn==21.2.0\n",
      "requirements/dev deps.txt": "pytest==7.4.3\n",
      "requirements/docs#v2.txt": "sphinx==7.2.6\n",
      // A loop back to a file already read is not followed again.
      "requirements/base.txt": "Django==4.2.7\n-r production.txt\n",
      "requirements/tools.txt": "black==23.11.0\n",
      "requirements/constraints.txt": "urllib3==2.0.7\n",
    });
    const sbom = generateSbom(root, { toolVersion: "0" });
    expect(sbom.bom.components.map(component => component.purl)).toEqual(["pkg:pypi/black@23.11.0", "pkg:pypi/django@4.2.7", "pkg:pypi/gunicorn@21.2.0", "pkg:pypi/pytest@7.4.3", "pkg:pypi/sphinx@7.2.6"]);
    expect(sbom.lockfiles).toEqual([{ path: "requirements.txt", label: "pip (pinned)", components: 5 }]);
  });
  it("stops following requirements includes after 64 files in one scan", () => {
    const files: Record<string, string> = { "requirements.txt": Array.from({ length: 70 }, (_, index) => `-r part${index}.txt`).join("\n") };
    for (let index = 0; index < 70; index += 1) files[`part${index}.txt`] = `package${index}==1.0.0\n`;
    const sbom = generateSbom(folder(files), { toolVersion: "0" });
    expect(sbom.bom.components).toHaveLength(64);
    expect(sbom.truncated).toBe(true);
  });
  it("applies a private index in a shared include to every project that includes it", () => {
    const sbom = generateSbom(folder({
      "shared/index.txt": "--index-url https://pypi.internal.example/simple\n",
      "api/requirements.txt": "-r ../shared/index.txt\ninternal-api==1.0.0\n",
      "web/requirements.txt": "-r ../shared/index.txt\ninternal-web==1.0.0\n",
    }), { toolVersion: "0" });
    const local = (name: string) => (sbom.bom.components.find(component => component.name === name) as { properties?: Array<{ name: string; value: string }> } | undefined)?.properties?.find(property => property.name === "0:local")?.value;
    expect([local("internal-api"), local("internal-web")]).toEqual(["private-registry", "private-registry"]);
    expect(sbom.truncated).toBe(false);
  });
});

describe("checkBomAgainstOsv", () => {
  const bom = { components: [{ purl: "pkg:npm/lodash@4.17.20" }, { purl: "pkg:npm/safe@1.0.0" }, { purl: "not a purl" }, { name: "no purl" }] };
  const fakeFetch = (calls: string[]) => (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url); calls.push(`${init?.method ?? "GET"} ${href}`);
    if (href.endsWith("/v1/querybatch")) {
      const queries = JSON.parse(String(init?.body)).queries as Array<{ package: { purl: string } }>;
      return new Response(JSON.stringify({ results: queries.map(query => query.package.purl.includes("lodash") ? { vulns: [{ id: "GHSA-1", modified: "x" }, { id: "GHSA-2" }] } : {}) }));
    }
    if (href.endsWith("/GHSA-1")) return new Response(JSON.stringify({ id: "GHSA-1", aliases: ["CVE-2021-23337"], summary: "Command injection in lodash\u0007", database_specific: { severity: "HIGH" }, affected: [{ ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }] }] }));
    return new Response("nope", { status: 500 });
  }) as typeof fetch;
  it("asks once for the valid package URLs, then reads each advisory", async () => {
    const calls: string[] = [];
    const result = await checkBomAgainstOsv(bom, { fetch: fakeFetch(calls), baseUrl: "https://osv.test" });
    expect(result.checked).toBe(2);
    expect(calls.filter(call => call.includes("querybatch"))).toHaveLength(1);
    expect(result.advisories).toEqual([
      { purl: "pkg:npm/lodash@4.17.20", id: "GHSA-1", aliases: ["CVE-2021-23337"], summary: "Command injection in lodash", severity: "high", malicious: false, fixed: ["4.17.21"], fixedVersion: "4.17.21" },
      { purl: "pkg:npm/lodash@4.17.20", id: "GHSA-2", aliases: [], summary: "", severity: "unknown", malicious: false, fixed: [] },
    ]);
    expect(result.withoutDetails).toBe(1);
  });
  it("inventories Dart and Elixir Git revisions without sending them to OSV", async () => {
    const rev = "a".repeat(40);
    const directory = folder({
      "pubspec.lock": [
        "packages:",
        "  dart_fork:",
        "    dependency: direct dev",
        "    source: git",
        "    description:",
        "      url: https://example.test/internal/dart.git",
        `      resolved-ref: "${rev}"`,
        "    version: 1.2.3",
        "  dart_hosted:",
        "    source: hosted",
        "    version: 1.2.3",
        "  unlocked:",
        "    source: git",
        "    description: {ref: main}",
        "    version: 1.0.0",
      ].join("\n"),
      "mix.lock": `%{\n  "elixir_fork": {:git, "https://example.test/internal/elixir.git", "${rev}", []},\n  "elixir_hosted": {:hex, :elixir_hosted, "1.2.3"},\n}\n`,
    });
    const inventory = generateSbom(directory, {}).bom;
    expect(inventory.components.map(item => item.purl).sort()).toEqual([
      `pkg:generic/git-hex/elixir_fork@${rev}`, `pkg:generic/git-pub/dart_fork@${rev}`,
      "pkg:hex/elixir_hosted@1.2.3", "pkg:pub/dart_hosted@1.2.3",
    ]);
    expect(inventory.components.find(item => item.name === "dart_fork")).toMatchObject({ version: rev, scope: "excluded" });
    expect(JSON.stringify(inventory)).not.toContain("example.test");
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const { queries } = JSON.parse(String(init?.body)) as { queries: Array<{ package: { purl: string } }> };
      expect(queries.map(query => query.package.purl).sort()).toEqual(["pkg:hex/elixir_hosted@1.2.3", "pkg:pub/dart_hosted@1.2.3"]);
      return new Response(JSON.stringify({ results: [{}, {}] }));
    });
    expect(await checkBomAgainstOsv(inventory, { fetch: fetcher })).toMatchObject({ checked: 2, skippedGit: 2, advisories: [] });
    expect(fetcher).toHaveBeenCalledOnce();
    fetcher.mockClear();
    const gitOnly = { components: inventory.components.filter(item => item.purl.startsWith("pkg:generic/")) };
    expect(await checkBomAgainstOsv(gitOnly, { fetch: fetcher })).toMatchObject({ checked: 0, skippedGit: 2, advisories: [] });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("refuses an SBOM with nothing to check, and reports a failed lookup", async () => {
    await expect(checkBomAgainstOsv({ components: [] })).rejects.toThrow("no components");
    await expect(checkBomAgainstOsv(bom, { fetch: (async () => new Response("x", { status: 503 })) as typeof fetch })).rejects.toThrow("503");
  });
  it("ignores extra OSV querybatch results beyond the queried slice length", async () => {
    const res = await checkBomAgainstOsv({ components: [{ purl: "pkg:npm/safe@1.0.0" }] }, {
      baseUrl: "https://osv.test",
      fetch: (async () => new Response(JSON.stringify({ results: [{ vulns: [] }, { vulns: [{ id: "GHSA-extra" }] }] }))) as typeof fetch,
    });
    expect(res).toMatchObject({ checked: 1, advisories: [], withoutDetails: 0 });
  });
});
