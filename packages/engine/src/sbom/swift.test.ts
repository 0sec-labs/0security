import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateSbom, packageUrl, parsePackageResolved, parsePodfileLock, type Component } from "./index.js";

const ids = (components: Component[]) => components.map(item => `${item.name}@${item.version}`);
const find = (components: Component[], name: string) => components.find(item => item.name === name)!;
const REVISION = "036256f9a8d1dda44085a2b92fa58199446a8339";

describe("Package.resolved", () => {
  const pin = (location: string, state: Record<string, unknown> = { revision: REVISION, version: "1.0.0" }, rest: Record<string, unknown> = {}) => ({ identity: "x", kind: "remoteSourceControl", location, state, ...rest });
  const resolved = (...pins: unknown[]) => JSON.stringify({ originHash: "d3d8", pins, version: 3 });

  it("reads versions 2 and 3, and version 1 with its older field names", () => {
    expect(ids(parsePackageResolved(resolved(pin("https://github.com/pointfreeco/combine-schedulers", { revision: REVISION, version: "1.2.0" }))))).toEqual(["github.com/pointfreeco/combine-schedulers@1.2.0"]);
    const v1 = JSON.stringify({ object: { pins: [{ package: "Alamofire", repositoryURL: "https://github.com/Alamofire/Alamofire.git", state: { branch: null, revision: REVISION, version: "5.4.3" } }] }, version: 1 });
    expect(ids(parsePackageResolved(v1))).toEqual(["github.com/Alamofire/Alamofire@5.4.3"]);
  });
  it("names a package by host and path, without scheme, credentials, port or .git", () => {
    const urls = ["https://github.com/a/b.git", "git@github.com:a/b.git", "ssh://git@github.com:22/a/b", "https://user:p@ss@GitHub.com/a/b/", "https://github.com/a/b?x=1#y"];
    expect(new Set(ids(parsePackageResolved(resolved(...urls.map(url => pin(url))))))).toEqual(new Set(["github.com/a/b@1.0.0"]));
    // OSV matches the exact name, so the case is kept as the project wrote it.
    expect(packageUrl(parsePackageResolved(resolved(pin("https://github.com/Dev1an/A-Star", { version: "3.0.0-beta-1" })))[0]!)).toBe("pkg:swift/github.com/Dev1an/A-Star@3.0.0-beta-1");
  });
  it("uses the revision of a package pinned to a branch or commit", () => {
    expect(ids(parsePackageResolved(resolved(pin("https://github.com/a/b", { branch: "main", revision: REVISION }))))).toEqual([`github.com/a/b@${REVISION}`]);
  });
  it("marks another Git host and a registry package private, and always gives a package URL a namespace", () => {
    const parsed = parsePackageResolved(resolved(pin("https://git.example.internal/ios/core.git"), pin("", { version: "2.1.0" }, { identity: "mona.LinkedList", kind: "registry" }), pin("https://gitlab.com/a/b")));
    expect(parsed.map(item => [packageUrl(item), item.local])).toEqual([
      ["pkg:swift/git.example.internal/ios/core@1.0.0", "private-registry"], ["pkg:swift/mona/LinkedList@2.1.0", "private-registry"], ["pkg:swift/gitlab.com/a/b@1.0.0", undefined],
    ]);
  });
  it("leaves out local packages, and reads nothing from text that is not a lockfile", () => {
    expect(parsePackageResolved(resolved(pin("/Users/me/Core", undefined, { kind: "localSourceControl" }), pin("/Users/me/Core"), pin("file:///Users/me/Core"), pin("https://github.com/a/../b"), pin("https://github.com/a/b", {}), null, "x"))).toEqual([]);
    for (const source of ["", "not json", "[]", "{}", '{"pins":{}}', '{"object":[]}']) expect(parsePackageResolved(source)).toEqual([]);
  });
  it("reads a long path in linear time", () => {
    const started = performance.now();
    parsePackageResolved(resolved(pin(`https://github.com/${"/".repeat(200_000)}`), pin(`https://github.com/${"@".repeat(200_000)}`), pin("a".repeat(200_000))));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("Podfile.lock", () => {
  const lock = `PODS:
  - AFNetworking (4.0.1):
    - AFNetworking/NSURLSession (= 4.0.1)
    - AFNetworking/Security (= 4.0.1)
  - AFNetworking/NSURLSession (4.0.1):
    - AFNetworking/Security
  - AFNetworking/Security (4.0.1)
  - FirebaseCore (11.2.0):
    - "GoogleUtilities/NSData+zlib (~> 8.0)"
    - NotInstalled
  - "GoogleUtilities/NSData+zlib (8.0.2)"
  - InternalKit (2.0.0):
    - AFNetworking/Security (~> 4.0)
  - React-Core (1000.0.0)

DEPENDENCIES:
  - AFNetworking (~> 4.0)
  - React-Core (from \`../react-native/\`)

SPEC REPOS:
  https://git.example.internal/ios/specs.git:
    - InternalKit
  trunk:
    - AFNetworking
    - FirebaseCore
    - GoogleUtilities

EXTERNAL SOURCES:
  React-Core:
    :path: "../react-native/"

SPEC CHECKSUMS:
  AFNetworking: 7864c38297c79aaca1500c33288e429c3451fdce

PODFILE CHECKSUM: abfcf138a255569f3324d5118cecdcbc64bdb8c6

COCOAPODS: 1.16.2
`;
  it("lists each pod once, with its subspecs' dependencies folded in", () => {
    const parsed = parsePodfileLock(lock);
    expect(ids(parsed)).toEqual(["AFNetworking@4.0.1", "FirebaseCore@11.2.0", "GoogleUtilities@8.0.2", "InternalKit@2.0.0", "React-Core@1000.0.0"]);
    expect(find(parsed, "AFNetworking").dependsOn).toEqual([]);
    expect(find(parsed, "FirebaseCore").dependsOn).toEqual([{ name: "GoogleUtilities", version: "8.0.2" }]);
    expect(find(parsed, "InternalKit").dependsOn).toEqual([{ name: "AFNetworking", version: "4.0.1" }]);
  });
  it("marks path pods and private spec repositories, and reports no hash (the checksums are of podspecs)", () => {
    const parsed = parsePodfileLock(lock);
    expect(parsed.map(item => item.local)).toEqual([undefined, undefined, undefined, "private-registry", "workspace"]);
    expect(parsed.some(item => item.hashes)).toBe(false);
    for (const repo of ["https://github.com/CocoaPods/Specs.git", "https://cdn.cocoapods.org/"]) expect(parsePodfileLock(`PODS:\n  - A (1.0)\nSPEC REPOS:\n  ${repo}:\n    - A\n`)[0]!.local).toBeUndefined();
  });
  it("reads nothing from text that is not a lockfile", () => {
    for (const source of ["", "PODS", "PODS: {}", "PODS:\n  - [1]\n  - {}\n  - A\n  - A 1.0\n", "a: [", "PODS:\n  - 1\n"]) expect(parsePodfileLock(source)).toEqual([]);
  });
});

describe("generateSbom for an Apple-platform project", () => {
  it("finds both lockfiles where Xcode and CocoaPods put them, and skips the Pods folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-swift-"));
    try {
      const swiftpm = join("App.xcodeproj", "project.xcworkspace", "xcshareddata", "swiftpm");
      for (const path of [swiftpm, join("Pods", "Vendored")]) mkdirSync(join(dir, path), { recursive: true });
      const pins = (name: string) => JSON.stringify({ version: 2, pins: [{ identity: name, kind: "remoteSourceControl", location: `https://github.com/apple/${name}.git`, state: { revision: REVISION, version: "1.19.1" } }] });
      writeFileSync(join(dir, swiftpm, "Package.resolved"), pins("swift-nio-http2"));
      writeFileSync(join(dir, "Pods", "Vendored", "Package.resolved"), pins("not-ours"));
      writeFileSync(join(dir, "Podfile.lock"), "PODS:\n  - A (1.0):\n    - B\n  - B (2.0)\n");
      const { bom, lockfiles } = generateSbom(dir, { toolVersion: "0" });
      expect(lockfiles).toEqual([{ path: "App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved", label: "Swift", components: 1 }, { path: "Podfile.lock", label: "CocoaPods", components: 2 }]);
      expect(bom.components.map(item => item.purl)).toEqual(["pkg:cocoapods/A@1.0", "pkg:cocoapods/B@2.0", "pkg:swift/github.com/apple/swift-nio-http2@1.19.1"]);
      // SwiftPM records no graph, so its package gets no entry; a pod without dependencies is a leaf.
      expect(bom.dependencies).toEqual([{ ref: "pkg:cocoapods/A@1.0", dependsOn: ["pkg:cocoapods/B@2.0"] }, { ref: "pkg:cocoapods/B@2.0", dependsOn: [] }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
