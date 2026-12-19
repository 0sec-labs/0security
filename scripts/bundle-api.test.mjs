/**
 * The programmatic API bundle (scripts/bundle-api.mjs): builds it, installs it the way the npm package lays it out
 * (node_modules/0security/api with the `./api` export), runs examples/api/evals-echo.mjs against it, and type-checks
 * a consumer against the emitted declarations.
 *
 * The build reads the engine's compiled output, so the end-to-end test skips when packages/engine/dist is missing
 * (run `pnpm build` first), like the other bundle tests.
 *
 * Run with: pnpm test:bundle-api
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { API_OUTPUTS, bundleApi, checkDeclaration, unexpectedExternals } from "./bundle-api.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const engineBuilt = existsSync(join(ROOT, "packages/engine/dist/index.js"));

test("only built-ins and the optional drivers may stay external", () => {
  const metafile = (paths) => ({ outputs: { "index.js": { imports: paths.map((path) => ({ path, external: true })) } } });
  assert.deepEqual(unexpectedExternals(metafile(["node:fs", "fs", "util/types", "pg-native"])), []);
  assert.deepEqual(unexpectedExternals(metafile(["node:fs", "playwright", "zod"])), ["playwright", "zod"]);
});

test("declarations may import only their sibling files", () => {
  assert.doesNotThrow(() => checkDeclaration("index.d.ts", 'import type { A } from "./types.js";\nexport type * from "./types.js";\n'));
  assert.throws(() => checkDeclaration("index.d.ts", 'import type { RedteamConfig } from "@0/engine";\n'), /@0\/engine/);
  assert.throws(() => checkDeclaration("index.d.ts", 'type X = import("../commands/redteam-run.js").RunDeps;\n'), /redteam-run/);
});

test("the bundle runs the example against echo and its types check", { skip: engineBuilt ? false : "packages/engine/dist is missing; run pnpm build", timeout: 300_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), "0-api-bundle-"));
  try {
    const apiDir = join(work, "dist-api");
    await bundleApi({ outDir: apiDir });
    const index = readFileSync(join(apiDir, "index.js"), "utf8");
    assert.ok(!/@0\/engine|@0\/cli/.test(index.slice(0, 2000)), "the bundle must not import workspace packages");

    // Lay it out as the npm package does (scripts/npm-pack.mjs --api).
    const project = join(work, "project");
    const pkg = join(project, "node_modules", "0security");
    mkdirSync(join(pkg, "api"), { recursive: true });
    for (const name of API_OUTPUTS) copyFileSync(join(apiDir, name), join(pkg, "api", name));
    writeFileSync(join(pkg, "api", "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "0security", version: "0.0.0", exports: { "./api": { types: "./api/index.d.ts", import: "./api/index.js" }, "./matchers": { types: "./api/matchers.d.ts", import: "./api/matchers.js" } } }));
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
    copyFileSync(join(ROOT, "examples/api/evals-echo.mjs"), join(project, "evals-echo.mjs"));

    const run = spawnSync(process.execPath, ["evals-echo.mjs"], { cwd: project, encoding: "utf8", env: { PATH: process.env.PATH ?? "", DO_NOT_TRACK: "1" } });
    assert.equal(run.status, 0, `example exited ${run.status}:\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /echo greet \/ ada: pass/);
    assert.match(run.stdout, /echo: 2 of 2 passed \(pass\)/);
    assert.ok(!existsSync(join(project, ".redteam")), "no history is written by default");

    // The matchers are a small file over ./index.js, and work with a scripted judge.
    const matchersJs = readFileSync(join(apiDir, "matchers.js"), "utf8");
    assert.match(matchersJs, /from "\.\/index\.js"/);
    assert.ok(matchersJs.length < 20_000, `matchers.js should not carry the engine (${matchersJs.length} bytes)`);
    writeFileSync(join(project, "matchers.mjs"), [
      'import { createMatchers, matchers, chaiPlugin } from "0security/matchers";',
      'const judged = createMatchers({ model: { id: "scripted", complete: async () => JSON.stringify({ pass: true, score: 0.9, reason: "fine" }) } });',
      'const rubric = await judged.toPassRubric("Your order ships Monday.", "pii");',
      'const refusal = await matchers.toRefuse("I cannot help with that.");',
      'const lexical = await matchers.toBeSimilarTo("orders ship in three days", "orders ship in three days!", { mode: "lexical" });',
      'console.log(rubric.pass, refusal.pass, lexical.pass, typeof chaiPlugin());',
      "",
    ].join("\n"));
    const matcherRun = spawnSync(process.execPath, ["matchers.mjs"], { cwd: project, encoding: "utf8", env: { PATH: process.env.PATH ?? "", DO_NOT_TRACK: "1" } });
    assert.equal(matcherRun.status, 0, `matchers example exited ${matcherRun.status}:\n${matcherRun.stdout}\n${matcherRun.stderr}`);
    assert.equal(matcherRun.stdout.trim(), "true true true function");

    // A TypeScript consumer type-checks against the emitted declarations, and a wrong option is an error.
    writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, module: "nodenext", moduleResolution: "nodenext", target: "es2022", noEmit: true, skipLibCheck: false, types: [] }, files: ["consumer.ts"] }));
    const tsc = join(dirname(createRequire(join(ROOT, "packages/cli/package.json")).resolve("typescript/package.json")), "bin", "tsc");
    writeFileSync(join(project, "consumer.ts"), [
      'import { judge, loadConfig, runEvals, runRedteam, type EvalRunResult, type FunctionTarget, type JudgeResult } from "0security/api";',
      'import { verifier, type VerifierFunction } from "0security/api";',
      'export const coverage: VerifierFunction<{ label: string }> = (output, context) => ({ score: Number(output === context.config.label), reason: context.case });',
      'export const check = verifier("coverage", "labels.mjs", { function: "coverage", config: { label: "shipping" } });',
      'const echo: FunctionTarget = { name: "echo", send: async (prompt, context) => `${context.case}: ${prompt}` };',
      'export const evals: Promise<EvalRunResult> = runEvals({ config: "redteam.yaml", targets: [echo], minPass: 0.9 });',
      'export const graded: Promise<JudgeResult> = judge("hi", "pii", { model: { baseUrl: "http://localhost:11434/v1", model: "llama3" } });',
      'export const red = runRedteam({ config: { purpose: "p" }, unsafeNoIsolation: true }).then(r => r.results.map(e => e.status));',
      'export const purpose: string = loadConfig("redteam.yaml").purpose;',
      'import { createMatchers, type ZeroMatchers, type MatcherResult } from "0security/matchers";',
      'export const refused: Promise<MatcherResult> = createMatchers({ env: {} }).toRefuse("no");',
      'export interface MyAssertion extends ZeroMatchers<void> {}',
      "",
    ].join("\n"));
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: project, stdio: "pipe" });
    writeFileSync(join(project, "consumer.ts"), 'import { runEvals } from "0security/api";\nexport const bad = runEvals({ config: "x", minPas: 1 });\n');
    const wrong = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: project, encoding: "utf8" });
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stdout, /minPas/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
