import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bumpJavaDependency, parseDependencyFinding } from "./java-bump.js";

const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "0-bump-"));
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), text); }
  return dir;
};
const dep = (g: string, a: string, v?: string, extra = "") => `<dependency><groupId>${g}</groupId><artifactId>${a}</artifactId>${v ? `<version>${v}</version>` : ""}${extra}</dependency>`;
const pom = (body: string, props = "") => `<project><modelVersion>4.0.0</modelVersion>${props ? `<properties>${props}</properties>` : ""}${body}</project>`;
const text = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");
const CT = { name: "org.apache.commons/commons-text", fixedVersion: "1.10.0" };

describe("bumpJavaDependency: Maven", () => {
  it("changes a literal version and nothing else", () => {
    const dir = project({ "pom.xml": pom(`<dependencies>${dep("org.apache.commons", "commons-text", "1.9")}${dep("junit", "junit", "4.13.2")}</dependencies>`) });
    const result = bumpJavaDependency(dir, CT);
    expect(result).toEqual({ applied: true, tool: "maven", edits: [{ path: "pom.xml", line: 1, was: "1.9", now: "1.10.0", where: "version" }] });
    expect(text(dir, "pom.xml")).toContain("<version>1.10.0</version>");
    expect(text(dir, "pom.xml")).toContain("<version>4.13.2</version>");
  });
  it("changes the property a version points at, in the pom that defines it, not a second version", () => {
    const dir = project({
      "pom.xml": pom("<modules><module>app</module></modules>", "<text.version>1.9</text.version>"),
      "app/pom.xml": pom(`<dependencies>${dep("org.apache.commons", "commons-text", "${text.version}")}</dependencies>`),
    });
    const result = bumpJavaDependency(dir, CT);
    expect(result).toMatchObject({ applied: true, edits: [{ path: "pom.xml", was: "1.9", now: "1.10.0", where: "property text.version" }] });
    expect(text(dir, "pom.xml")).toContain("<text.version>1.10.0</text.version>");
    expect(text(dir, "app/pom.xml")).toContain("${text.version}");
  });
  it("changes a dependencyManagement entry for a dependency that declares no version", () => {
    const dir = project({ "pom.xml": pom(`<dependencyManagement><dependencies>${dep("org.apache.commons", "commons-text", "1.9")}</dependencies></dependencyManagement><dependencies>${dep("org.apache.commons", "commons-text")}</dependencies>`) });
    expect(bumpJavaDependency(dir, CT)).toMatchObject({ applied: true });
    expect(text(dir, "pom.xml").match(/1\.10\.0/g)).toHaveLength(1);
  });
  it("never lowers a version and says it is already fixed", () => {
    const dir = project({ "pom.xml": pom(`<dependencies>${dep("org.apache.commons", "commons-text", "1.11.0")}</dependencies>`) });
    expect(bumpJavaDependency(dir, CT)).toEqual({ applied: false, reason: "org.apache.commons/commons-text is already at 1.10.0 or newer." });
    expect(text(dir, "pom.xml")).toContain("1.11.0");
  });
  it("pins a transitive package with a dependencyManagement entry in the root pom, only when asked", () => {
    const body = [
      "<project>",
      "  <modelVersion>4.0.0</modelVersion>",
      "  <modules><module>app</module></modules>",
      "  <dependencies>",
      "    <dependency><groupId>g</groupId><artifactId>other</artifactId><version>1</version></dependency>",
      "  </dependencies>",
      "</project>",
      "",
    ].join("\n");
    const dir = project({ "pom.xml": body, "app/pom.xml": pom(`<dependencies>${dep("g", "other")}</dependencies>`) });
    const result = bumpJavaDependency(dir, { ...CT, currentVersion: "1.9", transitive: true });
    expect(result).toEqual({ applied: true, tool: "maven", transitive: true, edits: [{ path: "pom.xml", line: 12, was: "1.9", now: "1.10.0", where: "dependencyManagement entry (transitive)" }] });
    expect(text(dir, "pom.xml")).toBe(body.replace("</project>", [
      "  <dependencyManagement>",
      "    <dependencies>",
      "      <dependency>",
      "        <groupId>org.apache.commons</groupId>",
      "        <artifactId>commons-text</artifactId>",
      "        <version>1.10.0</version>",
      "      </dependency>",
      "    </dependencies>",
      "  </dependencyManagement>",
      "</project>",
    ].join("\n")));
    expect(text(dir, "app/pom.xml")).not.toContain("commons-text");
  });
  it("adds the transitive pin to an existing dependencyManagement section, not one inside a profile", () => {
    const body = [
      "<project>",
      "  <profiles><profile><id>x</id><dependencyManagement><dependencies></dependencies></dependencyManagement></profile></profiles>",
      "  <dependencyManagement>",
      "    <dependencies>",
      "      <dependency><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency>",
      "    </dependencies>",
      "  </dependencyManagement>",
      "</project>",
    ].join("\n");
    const dir = project({ "pom.xml": body });
    expect(bumpJavaDependency(dir, { ...CT, transitive: true })).toMatchObject({ applied: true, transitive: true, edits: [{ line: 9 }] });
    const after = text(dir, "pom.xml");
    expect(after).toContain("<profile><id>x</id><dependencyManagement><dependencies></dependencies></dependencyManagement></profile>");
    expect(after).toContain([
      "<scope>import</scope></dependency>",
      "      <dependency>",
      "        <groupId>org.apache.commons</groupId>",
      "        <artifactId>commons-text</artifactId>",
      "        <version>1.10.0</version>",
      "      </dependency>",
      "    </dependencies>",
    ].join("\n"));
  });
  it("declines a transitive package, an outside property and a range, and writes nothing", () => {
    const transitive = project({ "pom.xml": pom(`<dependencies>${dep("g", "other", "1")}</dependencies>`) });
    expect(bumpJavaDependency(transitive, CT)).toMatchObject({ applied: false, reason: expect.stringContaining("not declared") });
    const outside = project({ "pom.xml": pom(`<dependencies>${dep("org.apache.commons", "commons-text", "${external.version}")}</dependencies>`) });
    expect(bumpJavaDependency(outside, CT)).toMatchObject({ applied: false, reason: expect.stringContaining("outside it") });
    const range = project({ "pom.xml": pom(`<dependencies>${dep("org.apache.commons", "commons-text", "[1.0,2.0)")}</dependencies>`) });
    expect(bumpJavaDependency(range, CT)).toMatchObject({ applied: false, reason: expect.stringContaining("range") });
    expect(text(range, "pom.xml")).toContain("[1.0,2.0)");
  });
  it("leaves another version of the same package alone when the finding names the one it means", () => {
    const dir = project({ "pom.xml": pom(`<dependencies>${dep("org.apache.commons", "commons-text", "1.9")}</dependencies>`) });
    expect(bumpJavaDependency(dir, { ...CT, currentVersion: "1.8" })).toMatchObject({ applied: false });
  });
  it("refuses a fixed version that is not a version", () => {
    expect(bumpJavaDependency(project({ "pom.xml": pom("") }), { name: "a/b", fixedVersion: "1.0 && rm" })).toMatchObject({ applied: false });
  });
});

describe("bumpJavaDependency: Gradle", () => {
  it("changes a literal in build.gradle and build.gradle.kts", () => {
    const dir = project({
      "build.gradle": "dependencies {\n  implementation 'org.apache.commons:commons-text:1.9'\n  implementation 'junit:junit:4.13.2'\n}\n",
      "app/build.gradle.kts": 'dependencies { implementation("org.apache.commons:commons-text:1.9") }\n',
    });
    const result = bumpJavaDependency(dir, CT);
    expect(result).toMatchObject({ applied: true });
    expect(text(dir, "build.gradle")).toContain("'org.apache.commons:commons-text:1.10.0'");
    expect(text(dir, "build.gradle")).toContain("junit:junit:4.13.2");
    expect(text(dir, "app/build.gradle.kts")).toContain('"org.apache.commons:commons-text:1.10.0"');
  });
  it("changes a version catalog version through version.ref and a literal module version", () => {
    const viaRef = project({ "gradle/libs.versions.toml": '[versions]\ntext = "1.9"\n[libraries]\ncommons-text = { module = "org.apache.commons:commons-text", version.ref = "text" }\n' });
    expect(bumpJavaDependency(viaRef, CT)).toMatchObject({ applied: true, edits: [{ path: "gradle/libs.versions.toml", line: 2, where: "version text" }] });
    expect(text(viaRef, "gradle/libs.versions.toml")).toContain('text = "1.10.0"');
    const literal = project({ "gradle/libs.versions.toml": '[libraries]\ncommons-text = { group = "org.apache.commons", name = "commons-text", version = "1.9" }\nshort = "org.apache.commons:commons-text:1.9"\n' });
    expect(bumpJavaDependency(literal, CT)).toMatchObject({ applied: true });
    expect(text(literal, "gradle/libs.versions.toml")).toContain('version = "1.10.0"');
  });
  it("changes the version in a short-notation catalog entry", () => {
    const dir = project({ "gradle/libs.versions.toml": '[libraries]\nshort = "org.apache.commons:commons-text:1.9"\n' });
    expect(bumpJavaDependency(dir, CT)).toMatchObject({ applied: true, edits: [{ was: "1.9", now: "1.10.0", where: "version" }] });
    expect(text(dir, "gradle/libs.versions.toml")).toBe('[libraries]\nshort = "org.apache.commons:commons-text:1.10.0"\n');
  });
  it("changes a catalog entry whether name or group comes first", () => {
    const nameFirst = project({
      "gradle/libs.versions.toml": '[libraries]\ncommons-text = { name = "commons-text", group = "org.apache.commons", version = "1.9" }\n'
    });
    expect(bumpJavaDependency(nameFirst, CT)).toMatchObject({ applied: true, edits: [{ was: "1.9", now: "1.10.0", where: "version" }] });
    expect(text(nameFirst, "gradle/libs.versions.toml")).toBe('[libraries]\ncommons-text = { name = "commons-text", group = "org.apache.commons", version = "1.10.0" }\n');

    const groupFirst = project({
      "gradle/libs.versions.toml": '[libraries]\ncommons-text = { group = "org.apache.commons", name = "commons-text", version = "1.9" }\n'
    });
    expect(bumpJavaDependency(groupFirst, CT)).toMatchObject({ applied: true, edits: [{ was: "1.9", now: "1.10.0", where: "version" }] });
    expect(text(groupFirst, "gradle/libs.versions.toml")).toBe('[libraries]\ncommons-text = { group = "org.apache.commons", name = "commons-text", version = "1.10.0" }\n');
  });
  it("mutates only the literal version when the version substring appears in the artifact name or module", () => {
    const dir = project({
      "gradle/libs.versions.toml": '[libraries]\nmy-lib = { version = "1.9", group = "org.apache.commons", name = "commons-text-1.9" }\nshort = "org.apache.commons:commons-text-1.9:1.9"\n'
    });
    const result = bumpJavaDependency(dir, { name: "org.apache.commons/commons-text-1.9", fixedVersion: "1.10.0" });
    expect(result).toMatchObject({ applied: true, edits: [{ was: "1.9", now: "1.10.0", where: "version" }] });
    expect(text(dir, "gradle/libs.versions.toml")).toBe('[libraries]\nmy-lib = { version = "1.10.0", group = "org.apache.commons", name = "commons-text-1.9" }\nshort = "org.apache.commons:commons-text-1.9:1.9"\n');
  });
  it("scopes version.ref lookup to [versions] when [plugins] precedes it with a shared alias", () => {
    const dir = project({
      "gradle/libs.versions.toml": [
        "[plugins]",
        'detekt = "io.gitlab.arturbosch.detekt:1.23.0"',
        "",
        "[versions]",
        'detekt = "1.23.0"',
        "",
        "[libraries]",
        'detekt-cli = { module = "io.gitlab.arturbosch.detekt:detekt-cli", version.ref = "detekt" }',
        ""
      ].join("\n")
    });
    const result = bumpJavaDependency(dir, { name: "io.gitlab.arturbosch.detekt/detekt-cli", fixedVersion: "1.23.1" });
    expect(result).toMatchObject({ applied: true, edits: [{ was: "1.23.0", now: "1.23.1", where: "version detekt" }] });
    expect(text(dir, "gradle/libs.versions.toml")).toBe([
      "[plugins]",
      'detekt = "io.gitlab.arturbosch.detekt:1.23.0"',
      "",
      "[versions]",
      'detekt = "1.23.1"',
      "",
      "[libraries]",
      'detekt-cli = { module = "io.gitlab.arturbosch.detekt:detekt-cli", version.ref = "detekt" }',
      ""
    ].join("\n"));
  });
  it("scopes version.ref lookup to [versions] when [libraries] precedes it", () => {
    const dir = project({
      "gradle/libs.versions.toml": [
        "[libraries]",
        'detekt = "io.gitlab.arturbosch.detekt:detekt-core:1.23.0"',
        'detekt-cli = { module = "io.gitlab.arturbosch.detekt:detekt-cli", version.ref = "detekt" }',
        "",
        "[versions]",
        'detekt = "1.23.0"',
        ""
      ].join("\n")
    });
    const result = bumpJavaDependency(dir, { name: "io.gitlab.arturbosch.detekt/detekt-cli", fixedVersion: "1.23.1" });
    expect(result).toMatchObject({ applied: true, edits: [{ was: "1.23.0", now: "1.23.1", where: "version detekt" }] });
    expect(text(dir, "gradle/libs.versions.toml")).toBe([
      "[libraries]",
      'detekt = "io.gitlab.arturbosch.detekt:detekt-core:1.23.0"',
      'detekt-cli = { module = "io.gitlab.arturbosch.detekt:detekt-cli", version.ref = "detekt" }',
      "",
      "[versions]",
      'detekt = "1.23.1"',
      ""
    ].join("\n"));
  });
  it("preserves trailing comments and handles combined field-ordering with comments", () => {
    const dir = project({
      "gradle/libs.versions.toml": [
        "[libraries]",
        "# Keep this comment",
        'commons-text = { name = "commons-text", group = "org.apache.commons", version = "1.9" } # CVE-2022-42889 mitigation',
        'unrelated = { group = "junit", name = "junit", version = "4.13.2" } # do not touch',
        ""
      ].join("\n")
    });
    const result = bumpJavaDependency(dir, CT);
    expect(result).toMatchObject({ applied: true, edits: [{ was: "1.9", now: "1.10.0", where: "version" }] });
    expect(text(dir, "gradle/libs.versions.toml")).toBe([
      "[libraries]",
      "# Keep this comment",
      'commons-text = { name = "commons-text", group = "org.apache.commons", version = "1.10.0" } # CVE-2022-42889 mitigation',
      'unrelated = { group = "junit", name = "junit", version = "4.13.2" } # do not touch',
      ""
    ].join("\n"));
  });
  it("pins a transitive package with a constraint in each build file that declares Java dependencies", () => {
    const root = "subprojects {\n  apply plugin: 'java-library'\n}\n";
    const groovy = "dependencies {\n    implementation 'g:other:1'\n}\n";
    const kts = "plugins { `java-library` }\n\ndependencies {\n  api(\"g:other:1\") // a { brace } in a comment\n  testImplementation(\"junit:junit:4.13.2\")\n}\n";
    const dir = project({ "build.gradle": root, "core/build.gradle": groovy, "app/build.gradle.kts": kts });
    const result = bumpJavaDependency(dir, { ...CT, currentVersion: "1.9", transitive: true, advisory: "GHSA-599f-7c49-w659" });
    expect(result).toMatchObject({ applied: true, tool: "gradle", transitive: true, edits: [
      { path: "app/build.gradle.kts", line: 5, where: "constraint (transitive)" },
      { path: "core/build.gradle", line: 3, where: "constraint (transitive)" },
    ] });
    expect(text(dir, "build.gradle")).toBe(root);
    expect(text(dir, "core/build.gradle")).toBe([
      "dependencies {",
      "    constraints {",
      "        implementation(\"org.apache.commons:commons-text:1.10.0\") {",
      "            because(\"GHSA-599f-7c49-w659: lowest fixed version (0security findings fix)\")",
      "        }",
      "    }",
      "    implementation 'g:other:1'",
      "}",
      "",
    ].join("\n"));
    expect(text(dir, "app/build.gradle.kts")).toContain("dependencies {\n  constraints {\n    implementation(\"org.apache.commons:commons-text:1.10.0\") {\n");
  });
  it("adds to an existing constraints block and bumps an existing constraint instead of adding another", () => {
    const withBlock = project({ "build.gradle": "dependencies {\n  implementation 'g:other:1'\n  constraints {\n    implementation 'x:y:2'\n  }\n}\n" });
    expect(bumpJavaDependency(withBlock, { ...CT, transitive: true })).toMatchObject({ applied: true, transitive: true });
    expect(text(withBlock, "build.gradle").match(/constraints \{/g)).toHaveLength(1);
    expect(text(withBlock, "build.gradle")).toContain("constraints {\n    implementation(\"org.apache.commons:commons-text:1.10.0\") {");
    const existing = project({ "build.gradle": "dependencies {\n  implementation 'g:other:1'\n  constraints {\n    implementation 'org.apache.commons:commons-text:1.9'\n  }\n}\n" });
    expect(bumpJavaDependency(existing, { ...CT, transitive: true })).toMatchObject({ applied: true, tool: "gradle", edits: [{ where: "version", was: "1.9" }] });
    expect(text(existing, "build.gradle")).not.toContain("because");
  });
  it("pins in the build tool the finding names when the repository has both", () => {
    const files = { "pom.xml": pom(`<dependencies>${dep("g", "other", "1")}</dependencies>`), "build.gradle": "dependencies {\n  implementation 'g:other:1'\n}\n" };
    expect(bumpJavaDependency(project(files), { ...CT, transitive: true })).toMatchObject({ applied: true, tool: "maven" });
    const gradle = project(files);
    expect(bumpJavaDependency(gradle, { ...CT, transitive: true, prefer: "gradle" })).toMatchObject({ applied: true, tool: "gradle" });
    expect(text(gradle, "pom.xml")).not.toContain("commons-text");
  });
  it("declines a transitive pin when no build file declares Java dependencies", () => {
    const dir = project({ "build.gradle": "plugins { id 'base' }\n" });
    expect(bumpJavaDependency(dir, { ...CT, transitive: true })).toMatchObject({ applied: false, reason: expect.stringContaining("no build.gradle") });
    expect(text(dir, "build.gradle")).toBe("plugins { id 'base' }\n");
  });
  it("declines a variable version", () => {
    const dir = project({ "build.gradle": "dependencies { implementation \"org.apache.commons:commons-text:$textVersion\" }\n" });
    expect(bumpJavaDependency(dir, CT)).toMatchObject({ applied: false, reason: expect.stringContaining("variable") });
  });
});

describe("parseDependencyFinding", () => {
  it("reads the package, version and fixed version of an imported dependency finding", () => {
    expect(parseDependencyFinding("org.apache.commons/commons-text 1.9 has GHSA-599f-7c49-w659: Arbitrary code execution. Fixed in 1.10.0.")).toEqual({ name: "org.apache.commons/commons-text", currentVersion: "1.9", fixedVersion: "1.10.0" });
  });
  it("gives nothing for a finding that is not a dependency finding or has no fixed version", () => {
    expect(parseDependencyFinding("SQL injection in users.js")).toBeUndefined();
    expect(parseDependencyFinding("a/b 1.0 has GHSA-x: bad. No fixed version known.")).toBeUndefined();
  });
});
