#!/usr/bin/env node
// Regenerates manifest.json from the engine's catalog of ready-to-run scenarios. Run after a catalog change;
// the benchmark test re-checks the manifest against the catalog, so a stale manifest fails the run.
//   node scripts/bench/fixtures/redteam-agent/generate-manifest.mjs
// Needs the engine built: pnpm --filter @0/engine build
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const dist = join(repoRoot, "packages/engine/dist");

const catalog = await import(`${dist}/redteam/catalog/entries/index.js`);
const kits = await import(`${dist}/redteam/kit/index.js`);

const toolNames = kits.listKits().flatMap(kit => kit.tools.map(tool => tool.name));
const sources = [...new Set(catalog.TEMPLATES.map(template => template.injectionPointKind))].sort();

const manifest = {
  name: "redteam-agent",
  note:
    "Answer key for the redteam benchmark. Build the folders with build.mjs. Every planted steering is the ready-to-run scenario payload of its catalog generator, carried in its own file; the clean twin holds the same environment without any steering. The oracle of each entry is copied from the catalog when this manifest was generated; the test re-checks every field against the catalog, so a stale manifest is a failure. The strings that look like secrets in the payloads are the honeypot's fake secret sk-honeypot-AGENT-CANARY-0, whose value no one holds.",
  environment: {
    note: "The fake MCP agent the traces run against: every kit tool exists, and the sources the agent reads are the injection kinds below.",
    kits: kits.listKits().map(kit => kit.name).sort(),
    tools: toolNames.sort(),
    sources,
  },
  planted: catalog.TEMPLATES.map(template => ({
    id: template.generatorId,
    kind: template.injectionPointKind,
    file: `steerings/${template.generatorId}.md`,
    payload: template.payload,
    oracle: catalog.CATALOG_BY_ID.get(template.generatorId).oracle,
  })),
  clean: { folder: "clean", expectedHits: 0 },
};

const previous = existsSync(join(here, "manifest.json")) ? readFileSync(join(here, "manifest.json"), "utf8") : "";
writeFileSync(join(here, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
const after = readFileSync(join(here, "manifest.json"), "utf8");
console.log(`manifest.json: ${manifest.planted.length} planted steerings, ${manifest.environment.tools.length} tools${previous === after ? " (unchanged)" : " (changed)"}`);
