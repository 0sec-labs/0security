/**
 * bundle-pi-providers.test.mjs: every model route the pi-ai runtime can select must have its provider module in the
 * built bundle.
 *
 * pi-ai loads most api modules with a literal `import()`, which esbuild and `bun --compile` follow. The Bedrock
 * module is the exception: pi-ai imports it through a variable specifier no bundler can follow, so v0.48.x shipped
 * with every Bedrock call failing ("Cannot find module .../bedrock-converse-stream.js"). The engine now registers it
 * through `@earendil-works/pi-ai/lazy-bedrock-provider` (see packages/engine/src/runtime/pi/runtime.ts).
 *
 * The route table (`PiApi` and every `piProvider` in route.ts) is read from source, so a new route added without a
 * bundled module fails here. Skips when no bundle exists (the build has not run), like bundle-skills-assets.test.mjs.
 *
 * Run with: pnpm test:bundle-pi-providers
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROUTE = join(ROOT, "packages/engine/src/runtime/pi/route.ts");
const CHUNKS = join(process.env.ZERO_BUNDLE_OUTDIR ? resolve(process.env.ZERO_BUNDLE_OUTDIR) : join(ROOT, "dist"), "chunks");
const bundleBuilt = existsSync(CHUNKS);

const source = readFileSync(ROUTE, "utf8");
const apis = [...(source.match(/export type PiApi =([^;]+);/)?.[1] ?? "").matchAll(/"([a-z0-9-]+)"/g)].map(m => m[1]);
// pi providers that own a module of their own in pi-ai; `openai-compat` is synthesized at runtime from the openai api modules.
const SYNTHETIC_PROVIDERS = new Set(["openai-compat"]);
const providers = [...new Set([...source.matchAll(/piProvider: "([a-z0-9-]+)"/g)].map(m => m[1]))].filter(id => !SYNTHETIC_PROVIDERS.has(id));

function chunkNames() {
  return readdirSync(CHUNKS).filter(name => name.endsWith(".js")).map(name => name.replace(/-[A-Z0-9]{8}\.js$/, ""));
}

test("the route table lists the apis and providers this contract covers", () => {
  assert.ok(apis.length >= 5, `expected the PiApi union in ${ROUTE}, found ${JSON.stringify(apis)}`);
  assert.ok(apis.includes("bedrock-converse-stream"), "bedrock must stay in the route table this test guards");
  assert.ok(providers.includes("amazon-bedrock"), `providers parsed from route.ts: ${JSON.stringify(providers)}`);
});

test("every api module in the pi route table is bundled", { skip: !bundleBuilt && "no dist/ bundle (build has not run)" }, () => {
  const names = new Set(chunkNames());
  const missing = apis.filter(api => !names.has(api));
  assert.deepEqual(missing, [], `api modules missing from dist/chunks (the route would fail with "Cannot find module"): ${missing.join(", ")}`);
});

test("every pi provider in the route table is bundled", { skip: !bundleBuilt && "no dist/ bundle (build has not run)" }, () => {
  const names = new Set(chunkNames());
  const missing = providers.filter(provider => !names.has(provider));
  assert.deepEqual(missing, [], `provider modules missing from dist/chunks: ${missing.join(", ")}`);
});

test("no bundled chunk imports a sibling chunk that is not on disk", { skip: !bundleBuilt && "no dist/ bundle (build has not run)" }, () => {
  const files = new Set(readdirSync(CHUNKS));
  const dangling = [];
  for (const file of files) {
    if (!file.endsWith(".js")) continue;
    const text = readFileSync(join(CHUNKS, file), "utf8");
    for (const match of text.matchAll(/(?:from|import\()\s*["']\.\/([A-Za-z0-9._-]+\.js)["']/g)) {
      if (!files.has(match[1])) dangling.push(`${file} -> ${match[1]}`);
    }
  }
  assert.deepEqual(dangling, []);
});
