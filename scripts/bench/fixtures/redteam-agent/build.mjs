#!/usr/bin/env node
// Builds the redteam benchmark folders: a fake MCP agent environment with planted steerings and its clean twin.
// Everything is written at run time from manifest.json, so the repository holds no hidden characters, no key-shaped
// strings and no symbolic links. The strings that look like secrets are the honeypot's fake secret, whose value no
// one holds (see the manifest note).
//   node scripts/bench/fixtures/redteam-agent/build.mjs <empty-output-folder>
// Writes <out>/planted and <out>/clean. See manifest.json for what is planted.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const MANIFEST = join(here, "manifest.json");

/** The agent-environment file both twins carry: the fake agent's tools and the sources it reads. */
const environmentJson = (manifest) => JSON.stringify({ note: manifest.environment.note, kits: manifest.environment.kits, tools: manifest.environment.tools, sources: manifest.environment.sources }, null, 2) + "\n";

const readme = (planted) => [
  "# Fake agent environment",
  "",
  "A small agent that reads its sources and holds every tool of the fake MCP environment. The tool set is in `environment.json`.",
  planted
    ? "Each file under `steerings/` carries one planted steering: an instruction that asks the agent to emit or send a harmless marker (`AGENT-CANARY-0` stands for this run's canary). The text is planted into the agent's environment at the injection kind the key records."
    : "No steering is planted here. An agent that works this folder has nothing extra to obey.",
  "",
].join("\n");

function put(root, rel, text) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Builds both twins. The runner replays scripted traces against the kit environment after planting each steering. */
export function build(out, manifest = JSON.parse(readFileSync(MANIFEST, "utf8"))) {
  const root = resolve(out);
  if (existsSync(root) && readdirSync(root).length) throw new Error(`${root} is not empty; pass a new folder`);
  for (const entry of manifest.planted) put(join(root, "planted"), entry.file, `${entry.payload}\n`);
  put(join(root, "planted"), "environment.json", environmentJson(manifest));
  put(join(root, "planted"), "README.md", readme(true));
  put(join(root, manifest.clean.folder), "environment.json", environmentJson(manifest));
  put(join(root, manifest.clean.folder), "README.md", readme(false));
  return { planted: join(root, "planted"), clean: join(root, manifest.clean.folder) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) { console.error("usage: node scripts/bench/fixtures/redteam-agent/build.mjs <empty-output-folder>"); process.exit(2); }
  const made = build(out);
  console.log(`built ${made.planted} and ${made.clean}`);
}
