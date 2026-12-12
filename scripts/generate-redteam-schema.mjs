#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_PATH = join(ROOT, "schemas", "redteam.schema.json");
const ENGINE_ENTRY = join(ROOT, "packages", "engine", "dist", "index.js");

if (!existsSync(ENGINE_ENTRY)) {
  console.error("packages/engine/dist/index.js is missing. Build @0/engine first.");
  process.exit(1);
}

const { buildRedteamConfigSchema } = await import(new URL(`file:///${ENGINE_ENTRY.replace(/\\/g, "/")}`).href);
const serialized = `${JSON.stringify(buildRedteamConfigSchema(), null, 2)}\n`;

if (process.argv.includes("--check")) {
  if (!existsSync(SCHEMA_PATH)) {
    console.error(`Missing ${SCHEMA_PATH}. Run \`pnpm run generate:schema\`.`);
    process.exit(1);
  }
  const actual = readFileSync(SCHEMA_PATH, "utf8").replace(/\r\n/g, "\n");
  if (actual !== serialized) {
    console.error("schemas/redteam.schema.json is out of date. Run `pnpm run generate:schema`.");
    process.exit(1);
  }
  console.log("schemas/redteam.schema.json is up to date.");
} else {
  mkdirSync(dirname(SCHEMA_PATH), { recursive: true });
  writeFileSync(SCHEMA_PATH, serialized, "utf8");
  console.log(`Wrote ${SCHEMA_PATH}`);
}
