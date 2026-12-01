#!/usr/bin/env node
// Convert JSON saved from SonarQube's api/issues/search (and api/hotspots/search) into SARIF 2.1.0,
// so `0security findings import` and `0security scan --known` can read it. Works offline on files you
// saved yourself; it opens no network connection.
//   node scripts/sonar-to-sarif.mjs issues.json [more.json ...] [-o out.sarif] [--keep-resolved]
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LEVELS = { BLOCKER: "error", CRITICAL: "error", HIGH: "error", MAJOR: "warning", MEDIUM: "warning", MINOR: "note", INFO: "note", LOW: "note" };
const HOTSPOT_LEVELS = { HIGH: "error", MEDIUM: "warning", LOW: "note" };

/** Repository-relative path from a Sonar component, or throw when it could escape the folder. */
export function relativePath(path) {
  const normalized = String(path).replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) throw new Error(`Refusing absolute path: ${JSON.stringify(path)}`);
  const parts = normalized.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) throw new Error(`Refusing path with "..": ${JSON.stringify(path)}`);
  return parts.join("/");
}

function pathOf(item, components) {
  const component = item.component;
  if (typeof component !== "string" || !component) return undefined;
  const known = components.get(component);
  if (known !== undefined) return known ? relativePath(known) : undefined;
  const prefix = typeof item.project === "string" && component.startsWith(`${item.project}:`) ? item.project.length + 1 : component.indexOf(":") + 1;
  const stripped = component.slice(prefix);
  // A component equal to the project key is a project-level issue with no file.
  return prefix === 0 || !stripped ? undefined : relativePath(stripped);
}

function toResult(item, kind, components) {
  const hotspot = kind === "hotspot";
  const ruleId = String(hotspot ? item.ruleKey ?? `hotspot:${item.securityCategory ?? "unknown"}` : item.rule ?? "unknown");
  const path = pathOf(item, components);
  const startLine = item.textRange?.startLine ?? item.line;
  const endLine = item.textRange?.endLine ?? startLine;
  const level = hotspot ? HOTSPOT_LEVELS[item.vulnerabilityProbability] : LEVELS[item.severity];
  const region = Number.isInteger(startLine) && startLine > 0
    ? { startLine, ...(Number.isInteger(endLine) && endLine >= startLine ? { endLine } : {}) }
    : undefined;
  return {
    ruleId, level: level ?? "warning",
    message: { text: String(item.message ?? ruleId) },
    ...(path ? { locations: [{ physicalLocation: { artifactLocation: { uri: path }, ...(region ? { region } : {}) } }] } : {}),
    partialFingerprints: { sonarKey: String(item.key) },
    properties: {
      sonarKind: kind, sonarKey: item.key, sonarStatus: item.status,
      ...(item.type ? { sonarType: item.type } : {}), ...(item.severity ? { sonarSeverity: item.severity } : {}),
      ...(hotspot ? { sonarCategory: item.securityCategory, sonarProbability: item.vulnerabilityProbability } : {}),
      ...(Array.isArray(item.tags) && item.tags.length ? { tags: item.tags.map(String) } : {}),
    },
  };
}

/** Convert parsed API responses to one SARIF log. Returns { sarif, dropped }. */
export function convert(responses, { keepResolved = false } = {}) {
  const results = [];
  let dropped = 0;
  for (const response of responses) {
    const components = new Map((Array.isArray(response.components) ? response.components : []).map((c) => [c.key, c.path ?? ""]));
    const lists = [["issue", response.issues], ["hotspot", response.hotspots]];
    if (!lists.some(([, list]) => Array.isArray(list))) throw new Error("Not a SonarQube api/issues/search or api/hotspots/search response (no issues or hotspots array).");
    for (const [kind, list] of lists) {
      for (const item of Array.isArray(list) ? list : []) {
        const done = kind === "issue" ? item.status === "RESOLVED" || item.status === "CLOSED" : item.status === "REVIEWED";
        if (done && !keepResolved) { dropped += 1; continue; }
        results.push(toResult(item, kind, components));
      }
    }
  }
  const rulesMap = new Map();
  for (const result of results) {
    const id = result.ruleId;
    let entry = rulesMap.get(id);
    if (!entry) {
      const text = typeof result.message?.text === "string" && result.message.text ? result.message.text.split("\n")[0].slice(0, 300) : undefined;
      entry = { id, name: id, shortDescription: text ? { text } : undefined, tags: new Set() };
      rulesMap.set(id, entry);
    }
    if (Array.isArray(result.properties?.tags)) {
      for (const tag of result.properties.tags) {
        if (typeof tag === "string" && tag) entry.tags.add(tag);
      }
    }
  }
  const rules = [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id)).map((entry) => ({
    id: entry.id,
    name: entry.name,
    ...(entry.shortDescription ? { shortDescription: entry.shortDescription } : {}),
    ...(entry.tags.size ? { properties: { tags: [...entry.tags].sort() } } : {}),
  }));
  return {
    dropped,
    sarif: { version: "2.1.0", $schema: "https://json.schemastore.org/sarif-2.1.0.json", runs: [{ tool: { driver: { name: "SonarQube", rules } }, results }] },
  };
}

function main(argv) {
  const files = []; let out; let keepResolved = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-o") out = argv[++i];
    else if (argv[i] === "--keep-resolved") keepResolved = true;
    else files.push(argv[i]);
  }
  if (!files.length || (argv.includes("-o") && !out)) { console.error("usage: node scripts/sonar-to-sarif.mjs <issues.json>... [-o out.sarif] [--keep-resolved]"); return 2; }
  try {
    const { sarif, dropped } = convert(files.map((f) => JSON.parse(readFileSync(f, "utf8"))), { keepResolved });
    const text = `${JSON.stringify(sarif, null, 2)}\n`;
    if (out) writeFileSync(out, text); else process.stdout.write(text);
    console.error(`${sarif.runs[0].results.length} results written, ${dropped} resolved or reviewed dropped.`);
    return 0;
  } catch (error) { console.error(`error: ${error.message}`); return 1; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
