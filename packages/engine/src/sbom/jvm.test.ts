import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeMaven, checkBomAgainstOsv, generateSbom, parseCatalog, parseGradleBuild, parseVersionCatalog, parseXml } from "./index.js";

const fixtures = join(import.meta.dirname, "fixtures", "jvm");
const sbom = (name: string) => generateSbom(join(fixtures, name), { toolVersion: "0", now: new Date(0) });
const purls = (name: string) => sbom(name).bom.components.map(component => component.purl);
const unresolved = (name: string) => sbom(name).unresolved.map(item => `${item.source}: ${item.name}`);

describe("Maven pom.xml", () => {
  it("resolves properties, dependencyManagement, an in-repo parent and an imported in-repo BOM across modules", () => {
    expect(purls("maven-multimodule")).toEqual([
      "pkg:maven/com.fasterxml.jackson.core/jackson-databind@2.15.2",
      "pkg:maven/com.google.guava/guava@32.1.3-jre",
      "pkg:maven/junit/junit@4.13.2",
      "pkg:maven/org.apache.commons/commons-lang3@3.14.0",
      // the worker module overrides the parent's property, so each module gets its own version
      "pkg:maven/org.slf4j/slf4j-api@2.0.12",
      "pkg:maven/org.slf4j/slf4j-api@2.0.9",
    ]);
    const junit = sbom("maven-multimodule").bom.components.find(component => component.name === "junit/junit");
    expect(junit?.scope).toBe("excluded"); // test scope
  });
  it("does not list a module of the repository as a third-party component", () => {
    expect(purls("maven-multimodule").some(purl => purl.includes("com.example"))).toBe(false);
  });
  it("lists profiles, missing modules, missing parents and BOMs, ranges and undefined properties as unresolved", () => {
    expect(unresolved("maven-multimodule")).toEqual([
      "pom.xml: commons-collections:commons-collections",
      "pom.xml: module:modules/missing",
    ]);
    expect(purls("maven-unresolved")).toEqual(["pkg:maven/org.apache.commons/commons-text@1.11.0"]);
    expect(unresolved("maven-unresolved")).toEqual([
      "pom.xml: org.example.external:external-bom",
      "pom.xml: org.example:ci-only",
      "pom.xml: org.example:from-env",
      "pom.xml: org.example:profile-only-version",
      "pom.xml: org.example:ranged",
      "pom.xml: org.springframework.boot:spring-boot-starter-web",
      "pom.xml: parent:org.springframework.boot:spring-boot-starter-parent:3.2.0",
    ]);
  });
  it("does not use a BOM whose version differs from the one requested", () => {
    const pom = (body: string) => `<project><modelVersion>4.0.0</modelVersion>${body}</project>`;
    const result = analyzeMaven([
      { path: "/r/bom/pom.xml", rel: "bom/pom.xml", source: pom("<groupId>g</groupId><artifactId>bom</artifactId><version>2.0</version><dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><version>1</version></dependency></dependencies></dependencyManagement>") },
      { path: "/r/pom.xml", rel: "pom.xml", source: pom("<groupId>g</groupId><artifactId>app</artifactId><version>1</version><dependencyManagement><dependencies><dependency><groupId>g</groupId><artifactId>bom</artifactId><version>1.0</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId></dependency></dependencies>") },
    ]);
    expect(result.files.flatMap(file => file.components)).toEqual([]);
    expect(result.unresolved.map(item => item.reason).join("\n")).toContain("is not the version in the repository (2.0)");
  });
  describe("scope from dependencyManagement", () => {
    const pom = (body: string) => `<project><modelVersion>4.0.0</modelVersion>${body}</project>`;
    const managedDep = (scope: string) => `<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><version>1</version>${scope}</dependency></dependencies></dependencyManagement>`;
    const bare = "<dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId></dependency></dependencies>";
    const components = (inputs: Array<{ rel: string; source: string }>) => analyzeMaven(inputs.map(input => ({ path: `/r/${input.rel}`, rel: input.rel, source: input.source }))).files.find(file => file.path === resolve("/r/pom.xml"))!.components;
    const app = (body: string) => pom(`<groupId>g</groupId><artifactId>app</artifactId><version>1</version>${body}`);

    it("a dependency without a scope inherits test from the same pom, so it is a dev component", () => {
      expect(components([{ rel: "pom.xml", source: app(managedDep("<scope>test</scope>") + bare) }])).toEqual([{ ecosystem: "maven", name: "x/y", version: "1", dev: true }]);
    });
    it("inherits test from a parent pom", () => {
      const parent = pom(`<groupId>g</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging>${managedDep("<scope>test</scope>")}`);
      const child = pom(`<parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>app</artifactId>${bare}`);
      expect(components([{ rel: "parent/pom.xml", source: parent }, { rel: "pom.xml", source: child.replace("<parent>", "<parent><relativePath>parent/pom.xml</relativePath>") }])).toEqual([{ ecosystem: "maven", name: "x/y", version: "1", dev: true }]);
    });
    it("inherits test from an imported BOM", () => {
      const bom = pom(`<groupId>g</groupId><artifactId>bom</artifactId><version>1</version><packaging>pom</packaging>${managedDep("<scope>test</scope>")}`);
      const imp = "<dependencyManagement><dependencies><dependency><groupId>g</groupId><artifactId>bom</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>";
      expect(components([{ rel: "bom/pom.xml", source: bom }, { rel: "pom.xml", source: app(imp + bare) }])).toEqual([{ ecosystem: "maven", name: "x/y", version: "1", dev: true }]);
    });
    it("skips a dependency whose managed scope is system", () => {
      expect(components([{ rel: "pom.xml", source: app(managedDep("<scope>system</scope>") + bare) }])).toEqual([]);
    });
    it("lets a scope declared on the dependency win over the managed one", () => {
      for (const scope of ["compile", "runtime"]) {
        const dep = `<dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><scope>${scope}</scope></dependency></dependencies>`;
        expect(components([{ rel: "pom.xml", source: app(managedDep("<scope>test</scope>") + dep) }])).toEqual([{ ecosystem: "maven", name: "x/y", version: "1" }]);
      }
    });
    it("interpolates a property in the managed scope", () => {
      expect(components([{ rel: "pom.xml", source: app(`<properties><test.scope>test</test.scope></properties>` + managedDep("<scope>${test.scope}</scope>") + bare) }])).toEqual([{ ecosystem: "maven", name: "x/y", version: "1", dev: true }]);
    });
    it("leaves a dependency without any managed scope as a runtime component", () => {
      expect(components([{ rel: "pom.xml", source: app(managedDep("") + bare) }])).toEqual([{ ecosystem: "maven", name: "x/y", version: "1" }]);
    });
  });
  it("reads text only: a DOCTYPE entity is not expanded and malformed XML gives nothing", () => {
    const node = parseXml('<?xml version="1.0"?><!DOCTYPE project [<!ENTITY x SYSTEM "file:///etc/passwd">]><project><a>&x;</a><!-- c --><b><![CDATA[<v>]]></b></project>');
    expect(node?.children.map(item => item.text)).toEqual(["&x;", "<v>"]);
    expect(analyzeMaven([{ path: "/r/pom.xml", rel: "pom.xml", source: "<<<not xml" }])).toEqual({ files: [], unresolved: [] });
  });
});

describe("Gradle", () => {
  it("reads the lockfile, the version catalog and literal build-script versions; the lockfile wins over a declared version", () => {
    expect(purls("gradle-project")).toEqual([
      "pkg:maven/com.fasterxml.jackson.core/jackson-databind@2.15.2",
      "pkg:maven/com.google.guava/guava@32.1.3-jre",
      "pkg:maven/com.squareup.okhttp3/okhttp@4.12.0",
      "pkg:maven/org.apache.commons/commons-lang3@3.14.0",
      "pkg:maven/org.junit.jupiter/junit-jupiter@5.10.1",
      "pkg:maven/org.mockito/mockito-core@5.8.0",
      "pkg:maven/org.slf4j/slf4j-api@2.0.9",
    ]);
    expect(sbom("gradle-project").bom.components.find(component => component.name === "org.mockito/mockito-core")?.scope).toBe("excluded");
    expect(unresolved("gradle-project")).toEqual([
      "gradle/libs.versions.toml: org.example:dyn",
      "gradle/libs.versions.toml: org.example:managed",
      "gradle/libs.versions.toml: org.example:missing-ref",
    ]);
  });
  it("reports variables, dynamic versions, missing versions and platforms as unresolved, and skips comments and project dependencies", () => {
    expect(purls("gradle-unresolved")).toEqual(["pkg:maven/org.apache.commons/commons-lang3@3.14.0", "pkg:maven/org.postgresql/postgresql@42.7.1", "pkg:maven/org.yaml/snakeyaml@2.2"]);
    expect(unresolved("gradle-unresolved")).toEqual([
      "build.gradle: com.fasterxml.jackson.core:jackson-core",
      "build.gradle: junit:junit",
      "build.gradle: org.example:dynamic",
      "build.gradle: org.example:latest",
      "build.gradle: org.example:unversioned",
      "build.gradle: org.springframework.boot:spring-boot-dependencies",
    ]);
    expect(parseGradleBuild("// implementation 'a:b:1'\n/* api 'c:d:2' */\nimplementation 'e:f:3'", "b.gradle").components.map(component => component.name)).toEqual(["e/f"]);
  });
  it("parses catalog tables in table form and with rich versions", () => {
    const catalog = parseCatalog('[versions]\nv = { require = "1.0", prefer = "1.1" }\n[libraries.lib]\nmodule = "g:a"\nversion.ref = "v"\n');
    expect(catalog.versions.v).toEqual({ require: "1.0", prefer: "1.1" });
    expect(catalog.libraries.lib).toEqual({ module: "g:a", version: { ref: "v" } });
  });
});

describe("Gradle catalog prototype pollution", () => {
  const polluted = () => ({} as Record<string, unknown>).polluted;
  const hostile = [
    '[versions.__proto__]\npolluted = "yes"\n',
    '[constructor.prototype]\npolluted = "yes"\n',
    '[versions]\n__proto__.polluted = "yes"\nconstructor.prototype.polluted = "yes"\n"a.__proto__.polluted" = "yes"\n',
    '[libraries]\nlib = { module = "g:a", version.ref = "__proto__", version.__proto__.polluted = "yes", version.constructor.prototype.polluted = "yes" }\n',
    '[bundles]\n__proto__ = ["a"]\nconstructor = ["a"]\n[__proto__]\npolluted = "yes"\n[libraries.__proto__]\npolluted = "yes"\n[libraries.constructor.prototype]\npolluted = "yes"\n',
  ];
  it("never changes Object.prototype for hostile headers and keys", () => {
    for (const source of hostile) {
      parseCatalog(source); parseCatalog(source.replace(/\n/g, "\r\n")); parseVersionCatalog(source, "libs.versions.toml");
      expect(polluted()).toBeUndefined();
      expect(Object.keys(Object.prototype)).toEqual([]);
    }
  });
  it("reports a hostile version.ref as unresolved", () => {
    const result = parseVersionCatalog(hostile[3]!, "libs.versions.toml");
    expect(result.components).toEqual([]);
    expect(result.unresolved).toHaveLength(1);
  });
  it("keeps a top-level dotted alias flat and reads CRLF input", () => {
    const source = '[versions]\r\nv = "2.0"\r\n[libraries]\r\nmy.lib = { module = "g:a", version = "1.2" }\r\nother = { module = "g:b", version.ref = "v" }\r\n[libraries.sub]\r\nmodule = "g:c"\r\nversion = "3"\r\n__proto__ = "x"\r\n';
    expect(parseVersionCatalog(source, "libs.versions.toml").components.map(c => `${c.name}@${c.version}`)).toEqual(["g/a@1.2", "g/b@2.0", "g/c@3"]);
    expect(Object.keys(parseCatalog(source).libraries)).toContain("my.lib");
  });
});

describe("output", () => {
  it("is deterministic, records unresolved items as sorted metadata properties, and counts them", () => {
    const one = sbom("maven-unresolved"); const two = sbom("maven-unresolved");
    expect(JSON.stringify(one.bom)).toBe(JSON.stringify(two.bom));
    const props = one.bom.metadata.properties ?? [];
    expect(props).toHaveLength(7);
    expect(props.every(property => property.name === "0:unresolved")).toBe(true);
    expect(props.map(property => property.value)).toContain("org.example:ranged (version '[1.0,2.0)' is a range or a moving version, not one release) in pom.xml");
  });
  it("sbom check hands the unresolved items back, with OSV mocked and asked for Maven package URLs", async () => {
    const bodies: string[] = [];
    const mock = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/v1/querybatch")) { bodies.push(String(init?.body)); return new Response(JSON.stringify({ results: [{}] })); }
      return new Response("no", { status: 500 });
    }) as typeof fetch;
    const result = await checkBomAgainstOsv(sbom("maven-unresolved").bom, { fetch: mock, baseUrl: "https://osv.test" });
    expect(bodies[0]).toContain("pkg:maven/org.apache.commons/commons-text@1.11.0");
    expect(result.checked).toBe(1);
    expect(result.unresolved).toHaveLength(7);
  });
});
