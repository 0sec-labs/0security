import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { convert, relativePath } from "./sonar-to-sarif.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts/sonar-to-sarif.mjs");
const issuesFile = join(root, "scripts/fixtures/sonar-issues-search.json");
const hotspotsFile = join(root, "scripts/fixtures/sonar-hotspots-search.json");
const issues = JSON.parse(readFileSync(issuesFile, "utf8"));
const hotspots = JSON.parse(readFileSync(hotspotsFile, "utf8"));
const cli = join(root, "packages/cli/dist/index.js");
const engineBuilt = () => {
  try {
    readFileSync(join(root, "packages/engine/dist/report-formatters/sarif-consumer-check.js"));
    readFileSync(cli);
    return true;
  } catch { return false; }
};
const tmp = () => mkdtempSync(join(tmpdir(), "sonar-sarif-"));

test("maps rule, severity, location, fingerprint and properties", () => {
  const { sarif, dropped } = convert([issues]);
  const results = sarif.runs[0].results;
  assert.equal(dropped, 1);
  assert.deepEqual(results.map((r) => r.level), ["error", "warning", "note", "error"]);
  const first = results[0];
  assert.equal(first.ruleId, "javasecurity:S3649");
  assert.equal(first.locations[0].physicalLocation.artifactLocation.uri, "src/main/java/com/acme/shop/OrderDao.java");
  assert.deepEqual(first.locations[0].physicalLocation.region, { startLine: 88, endLine: 90 });
  assert.equal(first.partialFingerprints.sonarKey, "AYx1a2b3c4d5e6f7g8h9");
  assert.deepEqual(first.properties.tags, ["cwe", "owasp-a1", "sql"]);
  assert.equal(first.properties.sonarType, "VULNERABILITY");
  assert.equal(first.message.text, "Change this code to not construct SQL queries directly from user-controlled data.");
  assert.equal(results[2].properties.sonarStatus, "ACCEPTED", "accepted issues are kept, never suppressed");
  assert.equal(results[3].locations, undefined, "a project-level issue has no location");

  const rules = sarif.runs[0].tool.driver.rules;
  const sqlRule = rules.find((r) => r.id === "javasecurity:S3649");
  assert.ok(sqlRule, "driver.rules includes rule descriptor");
  assert.equal(sqlRule.name, "javasecurity:S3649");
  assert.equal(sqlRule.shortDescription?.text, "Change this code to not construct SQL queries directly from user-controlled data.");
  assert.deepEqual(sqlRule.properties?.tags, ["cwe", "owasp-a1", "sql"]);
});

test("drops resolved and closed issues unless asked to keep them", () => {
  assert.equal(convert([issues], { keepResolved: true }).sarif.runs[0].results.length, 5);
  assert.ok(!convert([issues]).sarif.runs[0].results.some((r) => r.properties.sonarStatus === "RESOLVED"));
  const closed = { issues: [{ ...issues.issues[0], key: "k", status: "CLOSED" }] };
  assert.equal(convert([closed]).sarif.runs[0].results.length, 0);
});

test("converts hotspots and drops reviewed ones", () => {
  const { sarif, dropped } = convert([hotspots]);
  assert.equal(dropped, 1);
  assert.equal(sarif.runs[0].results.length, 1);
  assert.equal(sarif.runs[0].results[0].ruleId, "java:S2245");
  assert.equal(sarif.runs[0].results[0].level, "warning");

  const rules = sarif.runs[0].tool.driver.rules;
  const hotspotRule = rules.find((r) => r.id === "java:S2245");
  assert.ok(hotspotRule, "driver.rules includes hotspot rule descriptor");
  assert.equal(hotspotRule.shortDescription?.text, "Make sure that using this pseudorandom number generator is safe here.");
});

test("strips the project key prefix when components are missing", () => {
  const bare = { issues: [{ key: "k", rule: "r", severity: "MAJOR", project: "p", component: "p:a/b.java", line: 3, message: "m", status: "OPEN" }] };
  assert.equal(convert([bare]).sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "a/b.java");
});

test("refuses absolute paths and paths with ..", () => {
  assert.throws(() => relativePath("../x.java"), /\.\./);
  assert.throws(() => relativePath("a/../../x.java"), /\.\./);
  assert.throws(() => relativePath("/etc/passwd"), /absolute/);
  assert.throws(() => relativePath("C:\\x.java"), /absolute/);
  assert.throws(() => relativePath("a\\..\\b"), /\.\./);
  const evil = { issues: [{ key: "k", rule: "r", severity: "MAJOR", project: "p", component: "p:../../etc/passwd", message: "m", status: "OPEN" }] };
  assert.throws(() => convert([evil]), /\.\./);
  const file = join(tmp(), "evil.json");
  writeFileSync(file, JSON.stringify(evil));
  const run = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
});

test("rejects JSON that is not a Sonar response", () => {
  assert.throws(() => convert([{ foo: 1 }]), /Not a SonarQube/);
});

test("the output passes the repo's SARIF check and is read by findings import and --known", { skip: !engineBuilt() && "build the engine and CLI first" }, async () => {
  const dir = tmp();
  const sarifFile = join(dir, "sonar.sarif");
  execFileSync(process.execPath, [script, issuesFile, hotspotsFile, "-o", sarifFile], { stdio: "pipe" });

  const check = spawnSync(process.execPath, [join(root, "scripts/check-sarif.mjs"), sarifFile], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout);
  assert.match(check.stdout, /5 results, 5 rules, 0 errors/);

  const repo = join(dir, "repo");
  const dbPath = join(dir, "osec.db");
  mkdirSync(join(repo, "src/main/java/com/acme/shop"), { recursive: true });
  writeFileSync(join(repo, "src/main/java/com/acme/shop/OrderDao.java"), "class OrderDao {}\n");
  const imported = spawnSync(process.execPath, [cli, "findings", "import", sarifFile, "--root", repo, "--db-path", dbPath, "--format", "json"], { encoding: "utf8", env: { ...process.env, HOME: dir } });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).findings, 5);

  const { loadKnown } = await import(pathToFileURL(join(root, "packages/cli/dist/scan-known.js")).href);
  const known = loadKnown([sarifFile], [repo]);
  assert.equal(known.items.length, 5);
  const dao = known.items.find((item) => item.path === "src/main/java/com/acme/shop/OrderDao.java");
  assert.equal(dao?.startLine, 88);
});
