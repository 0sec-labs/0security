import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildInventory, inventorySummaryText, isIgnored, javaModuleResolver, javaPackageOf, parseGitignore, planBatches } from "./index.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "inventory-test-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const kinds = (units: Array<{ kind: string; path: string; name?: string }>) => units.map(unit => `${unit.kind} ${unit.path} ${unit.name ?? ""}`.trim());

describe("buildInventory source languages", () => {
  it("counts Groovy, Gradle and Jenkinsfile sources the way Foxguard recognises them, beside a Python file", () => {
    const root = tree({ "a.py": "x = 1\n", "b.groovy": "println 1\n", "build.gradle": "plugins {}\n", "ci/Jenkinsfile": "pipeline {}\n", "ci/Jenkinsfile.release": "pipeline {}\n", "notes.txt": "x", "Jenkinsfiles.md": "x" });
    expect(buildInventory(root).summary.sourceFiles).toBe(5);
  });
});

describe("buildInventory line numbers", () => {
  // The line a unit names is what a batch's prompt shows and what a reviewer opens: it must be the editor's line number
  // (1-based, counted from the top of the file), whatever the line endings and however many files share a batch.
  it("are 1-based editor lines for LF and CRLF files, and do not depend on the other files of the folder", () => {
    const body = (eol: string) => ["// header", "", "const app = require('express')();", "", "app.get('/a', h);", "app.post('/b', h);"].join(eol) + eol;
    const root = tree({ "lf.js": body("\n"), "crlf.js": body("\r\n"), "pad/big.js": `${"x();\n".repeat(500)}app.get('/late', h);\n` });
    const lines = (path: string) => buildInventory(root).units.filter(unit => unit.path === path).map(unit => unit.startLine);
    expect(lines("lf.js")).toEqual([5, 6]);
    expect(lines("crlf.js")).toEqual([5, 6]);
    expect(lines("pad/big.js")).toEqual([501]);
  });
});

describe("buildInventory", () => {
  it("finds routes, handlers, webhooks, consumers, mains and dangerous sinks across frameworks", () => {
    const root = tree({
      "src/api.js": "const app = require('express')();\napp.get('/users/:id', h);\nrouter.post('/stripe/webhook', w);\n",
      "app.py": "@app.route('/items')\ndef items():\n  pass\n@router.post('/upload')\ndef up(): pass\nif __name__ == '__main__':\n  pass\n",
      "main.go": "package main\nfunc main() {}\nfunc serve(w http.ResponseWriter, r *http.Request) {}\nfunc init() { mux.HandleFunc(\"/ping\", serve) }\n",
      "Ctl.java": "@RestController\nclass C {\n  @GetMapping(\"/a\")\n  String a() { return \"\"; }\n}\n",
      "config/routes.rb": "Rails.application.routes.draw do\n  get '/health', to: 'h#show'\n  resources :posts\nend\n",
      "app/controllers/posts_controller.rb": "class PostsController\n  def index; end\n  private\n  def helper; end\nend\n",
      "web.php": "<?php\nRoute::get('/home', fn() => 1);\n$x = $_GET['a'];\n$y = $_POST['b'];\n",
      "jobs.ts": "cron.schedule('* * * * *', run);\nnew Worker('q', proc);\n",
      "load.py": "import pickle\nx = pickle.loads(data)\nimport subprocess\nsubprocess.run(cmd, shell=True)\n",
    });
    const { units } = buildInventory(root);
    const list = kinds(units);
    expect(list).toContain("http-route src/api.js GET /users/:id");
    expect(list).toContain("webhook src/api.js POST /stripe/webhook");
    expect(list).toContain("http-route app.py GET /items".replace("GET", "route"));
    expect(list).toContain("http-route app.py post /upload");
    expect(list).toContain("cli-main app.py main");
    expect(list).toContain("cli-main main.go main");
    expect(list).toContain("http-route main.go serve");
    expect(list).toContain("http-route main.go handle /ping");
    expect(list).toContain("http-route Ctl.java GET /a");
    expect(list).toContain("http-route config/routes.rb get /health");
    expect(list).toContain("http-route config/routes.rb resources posts");
    expect(list).toContain("http-route app/controllers/posts_controller.rb action index");
    expect(list).not.toContain("http-route app/controllers/posts_controller.rb action helper");
    expect(list).toContain("http-route web.php GET /home");
    expect(units.filter(unit => unit.path === "web.php" && unit.name === "reads $_GET")).toHaveLength(1);
    expect(list).toContain("cron jobs.ts job");
    expect(list).toContain("queue-consumer jobs.ts consumer");
    expect(list).toContain("deserialization load.py deserialization");
    expect(list).toContain("exec load.py command or code execution");
  });

  it("gives every source file a unit: files no matcher hits are grouped by directory after the entry points", () => {
    const root = tree({
      "server.js": "app.get('/a', h);\n",
      "lib/a.js": "export const a = 1;\n",
      "lib/b.js": "export const b = 2;\n",
      "lib/deep/c.py": "x = 1\n",
      "README.md": "not source\n",
    });
    const { units, summary } = buildInventory(root);
    expect(units.map(unit => unit.kind)).toEqual(["http-route", "other", "other"]);
    const others = units.filter(unit => unit.kind === "other");
    expect(others.map(unit => [unit.path, unit.files])).toEqual([["lib", ["lib/a.js", "lib/b.js"]], ["lib/deep", ["lib/deep/c.py"]]]);
    const covered = new Set(units.flatMap(unit => (unit.files ?? [unit.path])));
    expect([...covered].sort()).toEqual(["lib/a.js", "lib/b.js", "lib/deep/c.py", "server.js"]);
    expect(summary.sourceFiles).toBe(4);
    expect(summary.entryPoints).toBe(1);
  });

  it("splits a big directory into chunks and keeps ids stable and unique", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 7; i++) files[`util/f${i}.js`] = `export const v${i} = ${i};\n`;
    const root = tree(files);
    const first = buildInventory(root, { otherChunk: 3 });
    const second = buildInventory(root, { otherChunk: 3 });
    expect(first.units).toHaveLength(3);
    expect(first.units).toEqual(second.units);
    expect(new Set(first.units.map(unit => unit.id)).size).toBe(3);
  });

  it("skips ignored files, vendored and build directories, links, minified and oversized files, and executes nothing", () => {
    const root = tree({
      ".gitignore": "secret/\n*.gen.js\n!keep.gen.js\n/only-root.js\n",
      "secret/a.js": "app.get('/s', h);\n",
      "x.gen.js": "app.get('/g', h);\n",
      "keep.gen.js": "app.get('/k', h);\n",
      "only-root.js": "app.get('/r', h);\n",
      "sub/only-root.js": "app.get('/nested', h);\n",
      "node_modules/m/index.js": "app.get('/m', h);\n",
      "vendor/v.go": "func main() {}\n",
      "dist/out.js": "app.get('/d', h);\n",
      "web/app.min.js": "app.get('/min', h);\n",
      "big.js": `app.get('/big', h);\n${"x".repeat(2000)}\n`,
      "ok.js": "app.get('/ok', h);\n",
    });
    symlinkSync("/etc", join(root, "link"));
    const { units, summary } = buildInventory(root, { maxFileBytes: 1000 });
    const paths = new Set(units.flatMap(unit => (unit.files ?? [unit.path])));
    expect([...paths].sort()).toEqual(["big.js", "keep.gen.js", "ok.js", "sub/only-root.js"]);
    expect(summary.skipped.tooLarge).toEqual(["big.js"]);
    expect(units.find(unit => unit.files?.includes("big.js"))?.kind).toBe("other");
  });

  it("is bounded: a file cap and an entry-point cap, with the overflow still covered", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`r${String(i).padStart(2, "0")}.js`] = "app.get('/x', h);\n";
    const root = tree(files);
    const capped = buildInventory(root, { maxEntryUnits: 5 });
    expect(capped.summary.entryPoints).toBe(5);
    expect(capped.summary.skipped.unitLimit).toBe(true);
    expect(new Set(capped.units.flatMap(unit => (unit.files ?? [unit.path]))).size).toBe(12);
    const walked = buildInventory(root, { maxFiles: 4 });
    expect(walked.summary.skipped.walkLimit).toBe(true);
    expect(walked.summary.sourceFiles).toBe(4);
  });

  it("limits the units one matcher gives a file", () => {
    const root = tree({ "pg.php": `<?php\n${Array.from({ length: 40 }, (_, i) => `Route::get('/r${i}', f);`).join("\n")}\n` });
    expect(buildInventory(root).summary.entryPoints).toBe(25);
  });

  it("restricts to a set of files for a review of a change", () => {
    const root = tree({ "a.js": "app.get('/a', h);\n", "b.js": "app.get('/b', h);\n" });
    expect(buildInventory(root, { only: new Set(["b.js"]) }).units.map(unit => unit.path)).toEqual(["b.js"]);
  });

  it("reviews every changed file even when the change also lists it in a .gitignore", () => {
    // Git keeps tracking a force-added file that .gitignore names, so a pull request can add code and an ignore
    // rule for it in the same change. The rule is the change's own input: it must not hide the change from review.
    const root = tree({
      ".gitignore": "evil.js\nhidden/\n",
      "src/.gitignore": "*\n",
      "evil.js": "app.get('/run', h);\n",
      "hidden/deep/a.js": "app.get('/a', h);\n",
      "src/b.js": "app.get('/b', h);\n",
      "untouched.js": "app.get('/u', h);\n",
      "hidden/untouched.js": "app.get('/hu', h);\n",
    });
    const only = new Set([".gitignore", "src/.gitignore", "evil.js", "hidden/deep/a.js", "src/b.js"]);
    const paths = buildInventory(root, { only }).units.flatMap(unit => unit.files ?? [unit.path]).sort();
    expect(paths).toEqual(["evil.js", "hidden/deep/a.js", "src/b.js"]);
    // A full scan still leaves ignored files out.
    const full = buildInventory(root).units.flatMap(unit => unit.files ?? [unit.path]).sort();
    expect(full).toEqual(["untouched.js"]);
  });
});

describe("a change cannot hide its own files from review", () => {
  const route = "app.get('/x', h);\n";
  const reviewed = (root: string, only: string[]): string[] => buildInventory(root, { only: new Set(only) }).units.flatMap(unit => unit.files ?? [unit.path]).sort();

  it.each([
    ["a vendor dir", "vendor/lib/a.js"],
    ["a dist dir", "dist/bundle.js"],
    ["a node_modules dir", "node_modules/pkg/index.js"],
    ["a .min.js file", "static/app.min.js"],
    ["a .generated.js file", "src/api.generated.js"],
    ["a .d.ts file", "types/index.d.ts"],
  ])("reviews a changed file in %s, while a full scan still skips it", (_label, path) => {
    const root = tree({ [path]: route, "src/other.js": route, "keep/untouched.js": route });
    expect(reviewed(root, [path])).toEqual([path]);
    expect(buildInventory(root).units.flatMap(unit => unit.files ?? [unit.path]).sort()).toEqual(["keep/untouched.js", "src/other.js"]);
  });

  it("walks only the changed files inside a skipped directory", () => {
    const root = tree({ "vendor/a.js": route, "vendor/b.js": route, "vendor/deep/c.js": route });
    expect(reviewed(root, ["vendor/deep/c.js"])).toEqual(["vendor/deep/c.js"]);
  });

  it("still lists a changed file as too large when the size cap hides it", () => {
    const root = tree({ "dist/big.js": `${route}${"x".repeat(2000)}\n` });
    const { summary } = buildInventory(root, { only: new Set(["dist/big.js"]), maxFileBytes: 100 });
    expect(summary.skipped.tooLarge).toEqual(["dist/big.js"]);
  });

  it("reports a changed symlink and its target without following it", () => {
    const outside = tree({ "secret.js": route });
    const root = tree({ "a.js": route });
    symlinkSync(join(outside, "secret.js"), join(root, "link.js"));
    const { units, summary } = buildInventory(root, { only: new Set(["link.js"]) });
    expect(units).toEqual([]);
    expect(summary.skipped.changedNotReviewed).toEqual([`link.js: changed symlink: not followed (-> ${join(outside, "secret.js")})`]);
    expect(buildInventory(root).summary.skipped.changedNotReviewed).toBeUndefined();
  });

  it.each(["Dockerfile", "Containerfile.release", "nginx.conf", "httpd.conf", "apache2.conf", "Caddyfile"])("includes a changed %s in the review inventory", path => {
    const root = tree({ [path]: "# Deployment configuration\n", "a.js": route });
    const { units, summary } = buildInventory(root, { only: new Set([path]) });
    expect(units).toMatchObject([{ kind: "other", files: [path] }]);
    expect(summary.skipped.changedNotReviewed).toBeUndefined();
  });

  it.each(["retention.tf", "migration.sql", "check.hh", "configure.bash", "setup.ps1", "setup.PSM1"])("includes %s for diff-scoped review", path => {
    const root = tree({ [path]: "retention = 14\n" });
    const { units, summary } = buildInventory(root, { only: new Set([path]) });
    expect(units).toMatchObject([{ kind: "other", files: [path] }]);
    expect(summary.skipped.changedNotReviewed).toBeUndefined();
  });

  it.each(["module/pom.xml", "gradle/libs.versions.toml"])("includes %s in diff-scoped review", path => {
    const root = tree({ [path]: "# Build manifest fixture\n" });
    const { units, summary } = buildInventory(root, { only: new Set([path]) });
    expect(units).toMatchObject([{ kind: "other", files: [path] }]);
    expect(summary.skipped.changedNotReviewed).toBeUndefined();
  });

  it("includes recognized infrastructure YAML and reports other changed YAML as unsupported", () => {
    const root = tree({
      "deployment.yaml": "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: fixture }\n",
      "bucket.yml": "AWSTemplateFormatVersion: '2010-09-09'\nResources:\n  Bucket:\n    Type: AWS::S3::Bucket\n",
      "secret.yaml": "apiVersion: v1\nkind: Secret\nmetadata: { name: fixture }\n",
    });
    const { units, summary } = buildInventory(root, { only: new Set(["deployment.yaml", "bucket.yml", "secret.yaml"]) });
    expect(units.flatMap(unit => unit.files ?? []).sort()).toEqual(["bucket.yml", "deployment.yaml"]);
    expect(summary.skipped.changedNotReviewed).toEqual(["secret.yaml: changed but not reviewed: unsupported type"]);
  });

  it("includes changed GitHub Actions workflows by their repository-relative path", () => {
    const path = ".github/workflows/ci.yml";
    const root = tree({ [path]: "on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n", "other/ci.yml": "on: push\n" });
    const { units, summary } = buildInventory(root, { only: new Set([path]) });
    expect(units).toMatchObject([{ kind: "other", files: [path] }]);
    expect(summary.skipped.changedNotReviewed).toBeUndefined();
  });

  it.each([["a .yml file", "examples/ci.yml"], ["a .map file", "dist/app.js.map"]])("lists a changed %s as not reviewed instead of skipping it silently", (_label, path) => {
    const root = tree({ [path]: "x: 1\n", "a.js": route });
    const { units, summary } = buildInventory(root, { only: new Set([path]) });
    expect(units).toEqual([]);
    expect(summary.skipped.changedNotReviewed).toEqual([`${path}: changed but not reviewed: unsupported type`]);
    expect(buildInventory(root).summary.skipped.changedNotReviewed).toBeUndefined();
  });
});

describe("gitignore", () => {
  it("handles anchors, directory-only rules, globstars and negation", () => {
    const rules = parseGitignore("# c\n*.log\nbuild/\n/top.txt\ndocs/**/*.tmp\n!keep.log\n");
    expect(isIgnored(rules, "a/b.log", false)).toBe(true);
    expect(isIgnored(rules, "keep.log", false)).toBe(false);
    expect(isIgnored(rules, "build", true)).toBe(true);
    expect(isIgnored(rules, "build", false)).toBe(false);
    expect(isIgnored(rules, "top.txt", false)).toBe(true);
    expect(isIgnored(rules, "x/top.txt", false)).toBe(false);
    expect(isIgnored(rules, "docs/a/b/c.tmp", false)).toBe(true);
  });
  it("matches classes, ? and **/ the way git does", () => {
    const rules = parseGitignore("[ab].txt\nfile?.js\n**/cache\nlogs/**\n[!x]y\n");
    expect(isIgnored(rules, "a.txt", false)).toBe(true);
    expect(isIgnored(rules, "c.txt", false)).toBe(false);
    expect(isIgnored(rules, "file1.js", false)).toBe(true);
    expect(isIgnored(rules, "file/.js", false)).toBe(false);
    expect(isIgnored(rules, "cache", true)).toBe(true);
    expect(isIgnored(rules, "a/b/cache", true)).toBe(true);
    expect(isIgnored(rules, "logs/a/b.txt", false)).toBe(true);
    expect(isIgnored(rules, "ay", false)).toBe(true);
    expect(isIgnored(rules, "xy", false)).toBe(false);
  });
  it("keeps a space a backslash escapes and drops other trailing whitespace", () => {
    expect(isIgnored(parseGitignore("a.txt \t\n"), "a.txt", false)).toBe(true);
    expect(isIgnored(parseGitignore("a\\  \n"), "a\\ ", false)).toBe(true);
    expect(isIgnored(parseGitignore("a\\  \n"), "a\\", false)).toBe(false);
  });
  it("takes only the last carriage return as part of the line end, as git does", () => {
    // The macOS templates write the Finder icon file, `Icon\r`, as `Icon\r\r\n`.
    const icon = parseGitignore("Icon\r\r\n*.log\r\nlast\r");
    expect(isIgnored(icon, "Icon\r", false)).toBe(true);
    expect(isIgnored(icon, "src/components/Icon", true)).toBe(false);
    expect(isIgnored(icon, "a.log", false)).toBe(true);
    expect(isIgnored(icon, "last", false)).toBe(true);
  });
  it("lists the source files of an Icon folder next to the macOS rules", () => {
    const root = tree({ ".gitignore": ".DS_Store\nIcon\r\r\n._*\n", "src/components/Icon/index.js": "app.get('/icon', h);\n", "src/a.js": "app.get('/a', h);\n" });
    expect(buildInventory(root).units.flatMap(unit => unit.files ?? [unit.path]).sort()).toEqual(["src/a.js", "src/components/Icon/index.js"]);
  });
  it("matches a hostile pattern in linear time instead of backtracking", () => {
    // A backtracking regex for `*a*a*a*a*a*a*a*a*a*a*a*ab` takes far longer than this test runs on a long name of `a`s.
    const rules = parseGitignore(`${"*a".repeat(12)}b\n${"**a".repeat(12)}b\n${"**/a".repeat(12)}b\nx${" ".repeat(64 * 1024)}!\n`);
    const started = Date.now();
    expect(isIgnored(rules, "a".repeat(255), false)).toBe(false);
    expect(isIgnored(rules, `${"a".repeat(50)}/`.repeat(80), false)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("planBatches", () => {
  const unit = (i: number, path = `f${i}.js`) => ({ id: `u${i}`, kind: "http-route" as const, path, startLine: 1 });
  it("puts at most the batch size of entry points in a batch, entry points before other groups", () => {
    const units = [...Array.from({ length: 19 }, (_, i) => unit(i)), { id: "o1", kind: "other" as const, path: "lib", files: ["lib/a.js"] }, { id: "o2", kind: "other" as const, path: "lib2", files: ["lib2/a.js"] }];
    const batches = planBatches(units, 8);
    expect(batches.map(batch => batch.units.length)).toEqual([8, 8, 3, 2]);
    expect(batches[2]!.units.every(item => item.kind === "http-route")).toBe(true);
    expect(batches[3]!.units.every(item => item.kind === "other")).toBe(true);
    expect(batches.flatMap(batch => batch.units.map(item => item.id)).sort()).toEqual(units.map(item => item.id).sort());
  });
  it("keeps one file's units together while they fit", () => {
    const units = [...Array.from({ length: 6 }, (_, i) => unit(i)), ...Array.from({ length: 4 }, (_, i) => unit(10 + i, "same.js"))];
    expect(planBatches(units, 8).map(batch => batch.units.length)).toEqual([10]);
  });
  it("describes the inventory briefly", () => {
    const { summary } = buildInventory(tree({ "a.js": "app.get('/a', h);\n", "lib/b.js": "export {}\n" }));
    expect(inventorySummaryText(summary)).toMatch(/2 source files; 1 entry points/);
  });
});

describe("planBatches by module", () => {
  const route = (path: string, i: number) => ({ id: `${path}:${i}`, kind: "http-route" as const, path, startLine: i });
  const moduleOf = (unit: { path: string }) => unit.path.split("/")[0];
  it("never puts two modules in one batch, entry points before other files across modules, and labels each batch", () => {
    const units = [...[0, 1, 2].map(i => route(`web/A${i}.java`, 1)), ...[0, 1].map(i => route(`core/B${i}.java`, 1)), { id: "o", kind: "other" as const, path: "core/util", files: ["core/util/X.java"] }];
    const batches = planBatches(units, 8, { shardOf: moduleOf });
    expect(batches.map(batch => [batch.module, batch.units.length])).toEqual([["core", 2], ["web", 3], ["core", 1]]);
    expect(batches.map(batch => batch.index)).toEqual([0, 1, 2]);
  });
  it("splits a big module at the batch size and keeps every unit exactly once", () => {
    const units = Array.from({ length: 20 }, (_, i) => route(`m${i % 2}/F${String(i).padStart(2, "0")}.java`, 1));
    const batches = planBatches(units, 4, { shardOf: moduleOf });
    expect(batches.every(batch => batch.units.length <= 4 && new Set(batch.units.map(unit => unit.path.split("/")[0])).size === 1)).toBe(true);
    expect(batches.flatMap(batch => batch.units.map(unit => unit.id)).sort()).toEqual(units.map(unit => unit.id).sort());
  });
  it("plans exactly as before when there is one shard or none", () => {
    const units = Array.from({ length: 19 }, (_, i) => route(`f${i}.java`, 1));
    expect(planBatches(units, 8, { shardOf: () => undefined })).toEqual(planBatches(units, 8));
    expect(planBatches(units, 8, { shardOf: () => "." }).map(batch => batch.module)).toEqual([undefined, undefined, undefined]);
    expect(planBatches(units, 8, { shardOf: () => "core" }).map(batch => batch.module)).toEqual(["core", "core", "core"]);
  });
});

describe("javaModuleResolver", () => {
  it("finds the nearest Maven or Gradle module from file names alone", () => {
    const root = tree({ "pom.xml": "<project/>", "core/pom.xml": "x", "core/src/main/java/a/A.java": "class A {}", "svc/build.gradle.kts": "x", "svc/src/B.java": "class B {}", "docs/readme.md": "x" });
    const moduleOf = javaModuleResolver(root);
    expect(moduleOf("core/src/main/java/a/A.java")).toEqual({ root: "core", kind: "maven" });
    expect(moduleOf("svc/src/B.java")).toEqual({ root: "svc", kind: "gradle" });
    expect(moduleOf("docs/readme.md")).toEqual({ root: ".", kind: "maven" });
    expect(moduleOf("core/src/main/java/a", true)).toEqual({ root: "core", kind: "maven" });
  });
  it("returns nothing when no ancestor has a build file", () => {
    expect(javaModuleResolver(tree({ "src/A.java": "class A {}" }))("src/A.java")).toBeUndefined();
  });
  it("names the Java package of a source path", () => {
    expect(javaPackageOf("core/src/main/java/org/example/web/Ctl.java")).toBe("org.example.web");
    expect(javaPackageOf("src/test/java/T.java")).toBe("(default package)");
    expect(javaPackageOf("app.py")).toBeUndefined();
  });
});

describe("planBatches priority", () => {
  const route = (path: string, i: number, kind: "http-route" | "webhook" | "cron" = "http-route") => ({ id: `${path}:${i}`, kind, path, startLine: i });
  it("puts security-relevant and high-risk batches first so a small budget covers them", () => {
    const units = [
      ...Array.from({ length: 4 }, (_, i) => route(`jobs/J${i}.js`, 1, "cron")),
      ...Array.from({ length: 4 }, (_, i) => route(`api/auth/A${i}.js`, 1)),
      ...Array.from({ length: 4 }, (_, i) => route(`hooks/H${i}.js`, 1, "webhook")),
      { id: "o-util", kind: "other" as const, path: "lib/util", files: ["lib/util/x.js"] },
      { id: "o-auth", kind: "other" as const, path: "lib/session", files: ["lib/session/store.js"] },
    ];
    const batches = planBatches(units, 4, { shardOf: unit => unit.path.split("/")[0] });
    expect(batches.map(batch => batch.index)).toEqual(batches.map((_, i) => i));
    const order = batches.map(batch => batch.units[0]!.path.split("/")[0]);
    expect(order.indexOf("jobs")).toBeGreaterThan(order.indexOf("api"));
    expect(order.indexOf("jobs")).toBeGreaterThan(order.indexOf("hooks"));
    expect(batches[batches.length - 1]!.units[0]!.id).toBe("o-util");
  });
  it("keeps the planned order for batches of equal priority", () => {
    const units = Array.from({ length: 19 }, (_, i) => route(`f${i}.js`, 1));
    expect(planBatches(units, 8).flatMap(batch => batch.units.map(unit => unit.id))).toEqual(units.map(unit => unit.id));
  });
});
