#!/usr/bin/env node
// Builds the programmatic API (`0security/api`, source in packages/cli/src/api) into one self-contained ES module
// and its type declarations:
//
//   node scripts/bundle-api.mjs [--out dist-api]
//
// Writes <out>/index.js, <out>/index.d.ts and <out>/types.d.ts, plus the test matchers (`0security/matchers`) as
// <out>/matchers.js and <out>/matchers.d.ts. matchers.js imports ./index.js instead of carrying its own copy, so both
// share one judge. scripts/npm-pack.mjs --api <out> puts them in the `0security` npm package under api/. The bundle must not need any package at run time (the npm package installs
// none), so the build fails if anything but a Node built-in, or an optional native driver that is only loaded on
// demand, stays external. The declarations must not mention the private workspace packages.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/cli");
const ENTRY = join(CLI, "src/api/index.ts");
const MATCHERS_ENTRY = join(CLI, "src/api/matchers.ts");
/** The files bundleApi writes. */
export const API_OUTPUTS = ["index.js", "index.d.ts", "types.d.ts", "matchers.js", "matchers.d.ts"];

/** Keeps the matchers' imports of the public API (./index.js, ./types.js) as imports of the sibling files. */
const siblingApi = {
  name: "sibling-api",
  setup(build) {
    build.onResolve({ filter: /^\.\/(index|types)\.js$/ }, (args) => (args.importer === MATCHERS_ENTRY ? { path: args.path, external: true } : undefined));
  },
};

/** Loaded only when a config asks for them, inside a try: absent is fine. */
export const OPTIONAL_EXTERNALS = ["pg-native"];
const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/** The externals of a metafile that are neither built-ins nor allowed optional drivers. */
export function unexpectedExternals(metafile) {
  const found = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const item of output.imports) {
      if (item.external && !BUILTINS.has(item.path) && !OPTIONAL_EXTERNALS.includes(item.path)) found.add(item.path);
    }
  }
  return [...found].sort();
}

/** Throws if a declaration file imports anything but its sibling files. */
export function checkDeclaration(name, text) {
  const specifiers = [...text.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2]);
  const bad = specifiers.filter((spec) => !/^\.\/[\w-]+\.js$/.test(spec));
  if (bad.length) throw new Error(`bundle-api: ${name} imports ${bad.join(", ")}; the public types must stand on their own (see packages/cli/src/api/types.ts)`);
}

export async function bundleApi({ outDir }) {
  const { build } = await import("esbuild");
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const result = await build({
    entryPoints: [ENTRY],
    outfile: join(outDir, "index.js"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node18",
    metafile: true,
    logLevel: "warning",
    legalComments: "none",
    banner: { js: 'import { createRequire as __0CreateRequire } from "node:module";\nconst require = __0CreateRequire(import.meta.url);' },
    external: ["*.node", ...OPTIONAL_EXTERNALS],
    define: {
      __ZERO_VERSION__: JSON.stringify(rootPkg.version),
      __ZERO_RELEASE_CHANNEL__: JSON.stringify("dev"),
      __ZERO_COMPILED_TARGET__: "undefined",
      __ZERO_BUILD_COMMIT__: JSON.stringify(""),
      // The API never reports crashes or usage: no DSN and no analytics key are embedded.
      __ZERO_BUILT_IN_SENTRY_DSN__: JSON.stringify(""),
      __ZERO_BUILT_IN_POSTHOG_KEY__: JSON.stringify(""),
    },
  });
  const unexpected = unexpectedExternals(result.metafile);
  if (unexpected.length) throw new Error(`bundle-api: the bundle would need ${unexpected.join(", ")} at run time; the npm package installs no dependencies`);

  const matchers = await build({
    entryPoints: [MATCHERS_ENTRY],
    outfile: join(outDir, "matchers.js"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node18",
    metafile: true,
    logLevel: "warning",
    legalComments: "none",
    plugins: [siblingApi],
  });
  const matcherImports = unexpectedExternals(matchers.metafile).filter((path) => path !== "./index.js" && path !== "./types.js");
  if (matcherImports.length) throw new Error(`bundle-api: matchers.js would need ${matcherImports.join(", ")}; it may import only ./index.js`);
  if (Object.keys(matchers.metafile.inputs).some((input) => !input.endsWith("src/api/matchers.ts"))) throw new Error("bundle-api: matchers.js must hold only src/api/matchers.ts and reach the rest through ./index.js");

  // Declarations: emit for the API entry only, then keep the two public files.
  const scratch = mkdtempSync(join(tmpdir(), "0-api-dts-"));
  try {
    const tsconfig = join(scratch, "tsconfig.json");
    writeFileSync(tsconfig, JSON.stringify({
      extends: join(CLI, "tsconfig.json"),
      compilerOptions: { incremental: false, declaration: true, declarationMap: false, emitDeclarationOnly: true, outDir: join(scratch, "out"), rootDir: join(CLI, "src") },
      files: [ENTRY, MATCHERS_ENTRY], include: [],
    }));
    const require = createRequire(join(CLI, "package.json"));
    execFileSync(process.execPath, [join(dirname(require.resolve("typescript/package.json")), "bin", "tsc"), "-p", tsconfig], { stdio: "inherit" });
    for (const name of ["index.d.ts", "types.d.ts", "matchers.d.ts"]) {
      const text = readFileSync(join(scratch, "out/api", name), "utf8").replace(/\n\/\/# sourceMappingURL=.*$/m, "");
      checkDeclaration(name, text);
      writeFileSync(join(outDir, name), text);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { outDir, bytes: result.metafile.outputs[Object.keys(result.metafile.outputs)[0]].bytes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--out");
  const outDir = resolve(at >= 0 && args[at + 1] ? args[at + 1] : "dist-api");
  try {
    const { bytes } = await bundleApi({ outDir });
    console.log(`bundle-api: ${outDir}/index.js (${Math.round(bytes / 1024)} KiB), index.d.ts, types.d.ts, matchers.js, matchers.d.ts`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
