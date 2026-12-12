import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assessResolvedVersion, parseResolutionOutput, planResolutionCheck, resolutionCheckCommand, writeRefreshedLockfiles } from "./java-bump-check.js";
import { MAVEN_TREE_GOAL } from "./resolve.js";

const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "0-bump-check-"));
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), text); }
  return dir;
};

describe("planResolutionCheck", () => {
  it("lists Gradle projects and existing lockfiles, and nothing for Maven", () => {
    const dir = project({ "build.gradle": "", "core/build.gradle": "", "core/gradle.lockfile": "x", "app/build.gradle.kts": "", "build/out/build.gradle": "", "we ird/build.gradle": "" });
    expect(planResolutionCheck(dir, "gradle")).toEqual({ tool: "gradle", projects: [".", "app", "core"], lockfiles: ["core/gradle.lockfile"] });
    expect(planResolutionCheck(dir, "maven")).toEqual({ tool: "maven", projects: [], lockfiles: [] });
  });
});

describe("resolutionCheckCommand", () => {
  it("runs the pinned dependency plugin for Maven, offline when asked, with the operator's settings for an online prefetch", () => {
    const plan = { tool: "maven" as const, projects: [], lockfiles: [] };
    expect(resolutionCheckCommand(plan, { offline: true })).toContain(`mvn -B -ntp -o ${MAVEN_TREE_GOAL} -DoutputType=text`);
    expect(resolutionCheckCommand(plan, { mavenSettings: "/run/secrets/maven-settings.xml" })).toContain("mvn -B -ntp -s '/run/secrets/maven-settings.xml' org.apache");
  });
  it("refreshes Gradle lockfiles before printing the trees, then prints each lockfile", () => {
    const command = resolutionCheckCommand({ tool: "gradle", projects: [".", "core"], lockfiles: ["core/gradle.lockfile"] }, { offline: true });
    const lines = command.split("\n");
    const lock = lines.findIndex(line => line.includes("--write-locks"));
    const tree = lines.findIndex(line => line.includes("--configuration runtimeClasspath"));
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(tree);
    expect(lines[lock]).toContain(`--offline -p 'core' dependencies --write-locks`);
    expect(command).toContain(`-p '.' dependencies --configuration testRuntimeClasspath`);
    expect(command).toContain(`cat 'core/gradle.lockfile'`);
  });
});

describe("parseResolutionOutput and assessResolvedVersion", () => {
  const maven = { tool: "maven" as const, projects: [], lockfiles: [] };
  const tree = (version: string) => [
    "[INFO] noise before", "@@0security-tree-begin",
    "com.example:core:jar:1.0.0", `+- org.apache.commons:commons-text:jar:${version}:compile`, "|  \\- org.apache.commons:commons-lang3:jar:3.11:compile",
    "com.example:app:jar:1.0.0", "\\- com.example:core:jar:1.0.0:compile", `   \\- org.apache.commons:commons-text:jar:${version}:compile`,
    "@@0security-tree-end",
  ].join("\n");
  it("passes when every resolved version is the fixed one or newer", () => {
    const parsed = parseResolutionOutput(tree("1.10.0"), maven);
    expect(parsed.complete).toBe(true);
    expect(assessResolvedVersion(parsed.components, "org.apache.commons/commons-text", "1.10.0")).toEqual({ ok: true, versions: ["1.10.0"] });
  });
  it("fails when the build still resolves an old version, or the package is missing", () => {
    const parsed = parseResolutionOutput(tree("1.9"), maven);
    expect(assessResolvedVersion(parsed.components, "org.apache.commons/commons-text", "1.10.0")).toMatchObject({ ok: false, versions: ["1.9"], reason: expect.stringContaining("still resolves org.apache.commons/commons-text 1.9") });
    expect(assessResolvedVersion(parsed.components, "a/b", "1")).toMatchObject({ ok: false, reason: expect.stringContaining("does not appear") });
  });
  it("reads Gradle's resolved version after an arrow, and is incomplete without markers", () => {
    const gradle = { tool: "gradle" as const, projects: ["."], lockfiles: [] };
    const parsed = parseResolutionOutput("@@0security-tree-begin\n+--- org.apache.commons:commons-text:1.9\n|    \\--- org.apache.commons:commons-lang3:3.11 -> 3.18.0\n+--- org.apache.commons:commons-lang3:3.18.0 (c)\n@@0security-tree-end\n", gradle);
    expect(assessResolvedVersion(parsed.components, "org.apache.commons/commons-lang3", "3.18.0")).toEqual({ ok: true, versions: ["3.18.0"] });
    expect(parseResolutionOutput("BUILD FAILED", gradle).complete).toBe(false);
  });
  it("reads back only the lockfiles the plan named", () => {
    const plan = { tool: "gradle" as const, projects: ["."], lockfiles: ["gradle.lockfile"] };
    const output = "@@0security-tree-begin\n@@0security-tree-end\n@@0security-lockfile gradle.lockfile\na:b:2=runtimeClasspath\nempty=\n@@0security-lockfile-end\n@@0security-lockfile ../evil/gradle.lockfile\nx\n@@0security-lockfile-end\n";
    expect([...parseResolutionOutput(output, plan).lockfiles]).toEqual([["gradle.lockfile", "a:b:2=runtimeClasspath\nempty=\n"]]);
  });
});

describe("writeRefreshedLockfiles", () => {
  it("writes an existing lockfile, never a new path, a symlink or another file name", () => {
    const outside = project({ "gradle.lockfile": "outside\n" });
    const dir = project({ "gradle.lockfile": "old\n", "pom.xml": "<project/>" });
    mkdirSync(join(dir, "link"));
    symlinkSync(join(outside, "gradle.lockfile"), join(dir, "link", "gradle.lockfile"));
    const written = writeRefreshedLockfiles(dir, new Map([
      ["gradle.lockfile", "new\n"], ["missing/gradle.lockfile", "x\n"], ["link/gradle.lockfile", "x\n"], ["pom.xml", "x"], ["../gradle.lockfile", "x\n"],
    ]));
    expect(written).toEqual(["gradle.lockfile"]);
    expect(readFileSync(join(dir, "gradle.lockfile"), "utf8")).toBe("new\n");
    expect(readFileSync(join(outside, "gradle.lockfile"), "utf8")).toBe("outside\n");
    expect(readFileSync(join(dir, "pom.xml"), "utf8")).toBe("<project/>");
  });
});
