// Bundles the isolated honeypot (the server that `--isolation docker` runs in its own container) into one self-contained ESM file.
// It has no dependency but node, so the container needs only node, not this repository's node_modules.
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function buildIsolationHoneypot(outfile) {
  await build({
    entryPoints: [resolve(root, "packages/engine/src/redteam/isolated-honeypot-main.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    legalComments: "none",
    logLevel: "warning",
  });
  return outfile;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) { console.error("usage: build-isolation-honeypot.mjs <outfile>"); process.exit(2); }
  console.log(`wrote ${await buildIsolationHoneypot(resolve(out))}`);
}
