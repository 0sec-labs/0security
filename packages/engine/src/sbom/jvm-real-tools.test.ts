/**
 * Real `mvn` and `gradle`, not fakes. Opt-in: `ZERO_REAL_JVM_TESTS=1` with mvn and gradle on PATH and network access to Maven
 * Central. They download dependencies, so they are not part of the default run.
 *
 * - Effective graph of a multi-module Maven reactor that imports an in-repository BOM, and of a Gradle multi-project build.
 * - Mirror flags: `--maven-settings` and `--gradle-init-script` pointed at a local repository manager stand-in (an HTTP proxy
 *   in front of Maven Central that demands Basic credentials and records every path), with an empty local cache, so every
 *   artifact must come through it.
 * - The dependency fix lane: bump, then the resolution check that `findings fix` runs, for a declared version, a transitive
 *   pin, a pin a module does not inherit (the check must fail), and a Gradle lockfile refresh.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bumpJavaDependency } from "./java-bump.js";
import { assessResolvedVersion, parseResolutionOutput, planResolutionCheck, resolutionCheckCommand, writeRefreshedLockfiles } from "./java-bump-check.js";
import { resolveJvmDependencies } from "./resolve.js";

const fixtures = join(import.meta.dirname, "fixtures", "jvm");
const has = (tool: string): boolean => { try { execFileSync(tool, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
const enabled = process.env["ZERO_REAL_JVM_TESTS"] === "1" && has("mvn") && has("gradle");
const copy = (name: string): string => { const dir = mkdtempSync(join(tmpdir(), `0-real-${name}-`)); cpSync(join(fixtures, name), dir, { recursive: true }); return dir; };
const versions = (components: Array<{ name: string; version: string; dev?: boolean }>, name: string) => components.filter(component => component.name === name).map(component => `${component.version}${component.dev ? " dev" : ""}`).sort();
const LONG = 10 * 60 * 1000;

/** Run the resolution check command on this machine, the way `findings fix --test` does without a sandbox. */
function check(dir: string, tool: "maven" | "gradle", env: NodeJS.ProcessEnv = process.env) {
  const plan = planResolutionCheck(dir, tool);
  let output: string;
  try { output = execFileSync("/bin/sh", ["-c", resolutionCheckCommand(plan)], { cwd: dir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); }
  catch (error) { throw new Error(`resolution check failed:\n${(error as { stdout?: string }).stdout ?? ""}`); }
  return { plan, parsed: parseResolutionOutput(output, plan) };
}

describe.runIf(enabled)("real mvn and gradle: effective graph (#461)", () => {
  it("resolves every module of a reactor that imports an in-repository BOM", async () => {
    const result = await resolveJvmDependencies(copy("maven-reactor-bom"));
    expect(result.tools).toEqual(["mvn"]);
    // From the BOM module (import scope), through the core module, into app: version and scope come from the real build.
    expect(versions(result.components, "org.apache.commons/commons-text")).toEqual(["1.9"]);
    expect(versions(result.components, "org.apache.commons/commons-lang3")).toEqual(["3.11"]);
    expect(versions(result.components, "com.fasterxml.jackson.core/jackson-databind")).toEqual(["2.15.2"]);
    // core's test-scope junit appears only if core's tree survived next to app's (dependency plugin 3.7.0 kept the last module only).
    expect(versions(result.components, "junit/junit")).toEqual(["4.13.2 dev"]);
    // Reactor modules are not third-party components.
    expect(result.components.some(component => component.name.startsWith("com.example.reactor/"))).toBe(false);
  }, LONG);
  it("resolves a Gradle multi-project build with a platform BOM, and skips the aggregator root", async () => {
    const result = await resolveJvmDependencies(copy("gradle-multi"));
    expect(result.tools).toEqual(["gradle (app)", "gradle (core)"]);
    expect(result.warnings.join("\n")).toContain("gradle (.)");
    expect(versions(result.components, "com.fasterxml.jackson.core/jackson-databind")).toEqual(["2.15.2"]);
    expect(versions(result.components, "org.apache.commons/commons-text")).toEqual(["1.9"]);
    expect(versions(result.components, "junit/junit")).toEqual(["4.13.2 dev"]);
  }, LONG);
});

describe.runIf(enabled)("real mvn and gradle: mirror flags against a repository manager stand-in (#461)", () => {
  let server: Server;
  let url = "";
  const seen: Array<{ path: string; authorized: boolean }> = [];
  const AUTH = `Basic ${Buffer.from("mirror-user:mirror-pass").toString("base64")}`;
  beforeAll(async () => {
    server = createServer((request, response) => {
      const authorized = request.headers.authorization === AUTH;
      seen.push({ path: request.url ?? "", authorized });
      if (!authorized) { response.writeHead(401, { "WWW-Authenticate": 'Basic realm="mirror"' }); response.end(); return; }
      if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405); response.end(); return; }
      fetch(`https://repo.maven.apache.org/maven2${request.url}`, { method: request.method }).then(async upstream => {
        const body = Buffer.from(await upstream.arrayBuffer());
        response.writeHead(upstream.status, { "Content-Length": String(body.length) });
        response.end(request.method === "HEAD" ? undefined : body);
      }, () => { response.writeHead(502); response.end(); });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  });
  afterAll(() => new Promise<void>(done => server.close(() => done())));

  it("mvn -s: every download goes through the mirror with the operator's credentials", async () => {
    const ops = mkdtempSync(join(tmpdir(), "0-real-ops-"));
    const settings = join(ops, "settings.xml");
    writeFileSync(settings, `<settings><mirrors><mirror><id>corp</id><mirrorOf>*</mirrorOf><url>${url}</url></mirror></mirrors><servers><server><id>corp</id><username>mirror-user</username><password>mirror-pass</password></server></servers></settings>`);
    seen.length = 0;
    const result = await resolveJvmDependencies(copy("maven-reactor-bom"), { mavenSettings: settings, env: { ...process.env, MAVEN_OPTS: `-Dmaven.repo.local=${join(ops, "m2")}` } });
    expect(versions(result.components, "org.apache.commons/commons-text")).toEqual(["1.9"]);
    expect(seen.some(entry => entry.authorized && entry.path.endsWith("/commons-text-1.9.pom"))).toBe(true);
    expect(seen.some(entry => entry.authorized && entry.path.includes("/maven-dependency-plugin/3.8.1/"))).toBe(true);
    // The empty local repository got the artifacts, and nothing reached it except through the mirror.
    expect(existsSync(join(ops, "m2", "org", "apache", "commons", "commons-text", "1.9"))).toBe(true);
  }, LONG);
  it("gradle -I: every download goes through the mirror with the operator's credentials", async () => {
    const ops = mkdtempSync(join(tmpdir(), "0-real-ops-"));
    const init = join(ops, "mirror.init.gradle");
    writeFileSync(init, [
      "settingsEvaluated { settings ->",
      "  settings.dependencyResolutionManagement {",
      "    repositoriesMode = RepositoriesMode.PREFER_SETTINGS",
      `    repositories { maven { url = uri('${url}'); allowInsecureProtocol = true; credentials { username = 'mirror-user'; password = 'mirror-pass' } } }`,
      "  }",
      "}",
    ].join("\n"));
    seen.length = 0;
    const result = await resolveJvmDependencies(copy("gradle-multi"), { gradleInitScript: init, env: { ...process.env, GRADLE_USER_HOME: join(ops, "gradle-home") } });
    expect(versions(result.components, "org.apache.commons/commons-text")).toEqual(["1.9"]);
    expect(seen.some(entry => entry.authorized && entry.path.endsWith("/commons-text-1.9.pom"))).toBe(true);
    expect(seen.some(entry => entry.authorized && entry.path.endsWith("/jackson-bom-2.15.2.pom"))).toBe(true);
  }, LONG);
});

describe.runIf(enabled)("real mvn and gradle: bump, then the resolution check (#464)", () => {
  it("Maven: a version set in an in-repository BOM is bumped and the build resolves it", () => {
    const dir = copy("maven-reactor-bom");
    expect(bumpJavaDependency(dir, { name: "org.apache.commons/commons-text", fixedVersion: "1.10.0", currentVersion: "1.9", transitive: true })).toMatchObject({ applied: true, edits: [{ path: "bom/pom.xml" }] });
    const { parsed } = check(dir, "maven");
    expect(assessResolvedVersion(parsed.components, "org.apache.commons/commons-text", "1.10.0")).toEqual({ ok: true, versions: ["1.10.0"] });
  }, LONG);
  it("Maven: a transitive dependency is pinned in the root dependencyManagement and the build resolves the pin", () => {
    const dir = copy("maven-reactor-bom");
    expect(bumpJavaDependency(dir, { name: "org.apache.commons/commons-lang3", fixedVersion: "3.18.0", currentVersion: "3.11", transitive: true })).toMatchObject({ applied: true, transitive: true });
    const { parsed } = check(dir, "maven");
    expect(assessResolvedVersion(parsed.components, "org.apache.commons/commons-lang3", "3.18.0")).toEqual({ ok: true, versions: ["3.18.0"] });
  }, LONG);
  it("Maven: the check fails when a module does not inherit the root POM that got the pin", () => {
    const dir = copy("maven-reactor-bom");
    const root = join(dir, "pom.xml");
    writeFileSync(root, readFileSync(root, "utf8").replace("<module>modules/app</module>", "<module>modules/app</module>\n    <module>standalone</module>"));
    cpSync(join(dir, "modules", "core"), join(dir, "standalone"), { recursive: true });
    writeFileSync(join(dir, "standalone", "pom.xml"), "<project><modelVersion>4.0.0</modelVersion><groupId>com.example.other</groupId><artifactId>standalone</artifactId><version>1.0.0</version><dependencies><dependency><groupId>org.apache.commons</groupId><artifactId>commons-text</artifactId><version>1.10.0</version></dependency></dependencies></project>\n");
    // standalone gets commons-lang3 3.12.0 through commons-text 1.10.0, and does not inherit the root dependencyManagement.
    expect(bumpJavaDependency(dir, { name: "org.apache.commons/commons-lang3", fixedVersion: "3.18.0", transitive: true })).toMatchObject({ applied: true, transitive: true });
    const { parsed } = check(dir, "maven");
    expect(assessResolvedVersion(parsed.components, "org.apache.commons/commons-lang3", "3.18.0")).toMatchObject({ ok: false, versions: ["3.12.0", "3.18.0"] });
  }, LONG);
  it("Gradle: a transitive dependency gets a constraint, the lockfile is refreshed, and the build resolves the pin", () => {
    const dir = copy("gradle-multi");
    const build = join(dir, "build.gradle");
    writeFileSync(build, readFileSync(build, "utf8").replace("repositories { mavenCentral() }", "repositories { mavenCentral() }\n  dependencyLocking { lockAllConfigurations() }"));
    execFileSync("gradle", ["--no-daemon", "-q", "-p", "core", "dependencies", "--write-locks"], { cwd: dir, stdio: "ignore" });
    expect(readFileSync(join(dir, "core", "gradle.lockfile"), "utf8")).toContain("org.apache.commons:commons-lang3:3.11=");
    expect(bumpJavaDependency(dir, { name: "org.apache.commons/commons-lang3", fixedVersion: "3.18.0", transitive: true })).toMatchObject({ applied: true, tool: "gradle", transitive: true });
    const { parsed } = check(dir, "gradle");
    expect(assessResolvedVersion(parsed.components, "org.apache.commons/commons-lang3", "3.18.0")).toEqual({ ok: true, versions: ["3.18.0"] });
    expect(parsed.lockfiles.get("core/gradle.lockfile")).toContain("org.apache.commons:commons-lang3:3.18.0=");
    expect(writeRefreshedLockfiles(dir, parsed.lockfiles)).toEqual(["core/gradle.lockfile"]);
    expect(readFileSync(join(dir, "core", "gradle.lockfile"), "utf8")).not.toContain("commons-lang3:3.11=");
  }, LONG);
});
