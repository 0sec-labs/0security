/**
 * `0 redteam targets import --raw req.txt | --curl '...' [--marker §]`: turns a captured request (a Burp raw request or XML item, a
 * DevTools raw request, or "Copy as cURL") into an `http` target block for redteam.yaml. The marked field becomes {{prompt}}.
 *
 * Nothing is sent anywhere: this only reads text. Secret header values (Authorization, Cookie, API keys, tokens) are never written
 * to the YAML or printed; every kept header becomes the NAME of an environment variable, and the variables to set are printed as
 * shell lines with the non-secret values filled in. `--write` adds the target to an existing config, keeping its comments.
 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import type { Command } from "commander";
import { isMap, isSeq, parseDocument } from "yaml";
import { IMPORT_MAX_BYTES, importHttpRequest, renderImportedTargetYaml, renderImportEnv, RequestImportError, type ImportedTarget } from "@0/engine";
import { UsageError } from "./output.js";

export interface TargetsImportCliOptions { raw?: string; curl?: string; marker?: string; name?: string; envPrefix?: string; responsePath?: string; scheme?: string; format?: string; write?: string }
export interface TargetsImportDeps {
  out(text: string): void;
  err(text: string): void;
  /** Reads a file (or stdin for "-"), refusing anything over the size cap. */
  readInput(path: string): string;
  readText(path: string): string;
  writeText(path: string, text: string): void;
}
const defaults: TargetsImportDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  readInput: path => {
    if (path !== "-" && statSync(path).size > IMPORT_MAX_BYTES) throw new UsageError(`${path} is larger than ${IMPORT_MAX_BYTES} bytes.`);
    return readFileSync(path === "-" ? 0 : path, "utf8");
  },
  readText: path => readFileSync(path, "utf8"),
  writeText: (path, text) => { writeFileSync(path, text, "utf8"); },
};

/** The config text with the target appended to `targets:`, comments kept. Throws a UsageError on a name clash or an odd file. */
export function withImportedTarget(text: string, target: Record<string, unknown>, label: string): string {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new UsageError(`${label}: not YAML (${doc.errors[0]!.message.split("\n")[0]})`);
  if (!isMap(doc.contents)) throw new UsageError(`${label}: must be a mapping`);
  const targets = doc.get("targets");
  if (targets === undefined) { doc.set("targets", doc.createNode([target])); return doc.toString({ lineWidth: 0 }); }
  if (!isSeq(targets)) throw new UsageError(`${label}: targets must be a list`);
  const names = targets.items.map(item => (isMap(item) ? item.get("name") : undefined));
  if (names.includes(target["name"])) throw new UsageError(`${label} already has a target named ${String(target["name"])}; pick another with --name.`);
  targets.add(doc.createNode(target));
  return doc.toString({ lineWidth: 0 });
}

export function formatImport(imported: ImportedTarget): string {
  const lines = ["# Add under targets: in redteam.yaml", "targets:", renderImportedTargetYaml(imported.target).trimEnd(), "",
    "# Set these before a run (secret values are not printed; copy them from your request):", renderImportEnv(imported.env).trimEnd()];
  if (imported.notes.length) lines.push("", ...imported.notes.map(note => `# Note: ${note}`));
  return `${lines.join("\n")}\n`;
}

export function runTargetsImport(options: TargetsImportCliOptions, deps: TargetsImportDeps = defaults): number {
  if ((options.raw === undefined) === (options.curl === undefined)) throw new UsageError("Give one of --raw <file> or --curl '<command>'.");
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError("--format must be text or json.");
  if (options.scheme !== undefined && options.scheme !== "http" && options.scheme !== "https") throw new UsageError("--scheme must be http or https.");
  let text: string;
  if (options.curl !== undefined) text = options.curl.trimStart().startsWith("curl") ? options.curl : `curl ${options.curl}`;
  else {
    try { text = deps.readInput(options.raw!); } catch (error) { if (error instanceof UsageError) throw error; throw new UsageError(`Cannot read ${options.raw}.`); }
  }
  let imported: ImportedTarget;
  try {
    imported = importHttpRequest(text, {
      ...(options.name ? { name: options.name } : {}), ...(options.marker ? { marker: options.marker } : {}), ...(options.envPrefix ? { envPrefix: options.envPrefix } : {}),
      ...(options.responsePath ? { responsePath: options.responsePath } : {}), ...(options.scheme ? { scheme: options.scheme as "http" | "https" } : {}),
    });
  } catch (error) {
    if (error instanceof RequestImportError) throw new UsageError(`import: ${error.message}.`);
    throw error;
  }
  deps.out(format === "json" ? `${JSON.stringify(imported, null, 2)}\n` : formatImport(imported));
  if (options.write) {
    let config: string;
    try { config = deps.readText(options.write); } catch { throw new UsageError(`Cannot read ${options.write}; --write adds to an existing config (make one with \`0 redteam init\` or the console).`); }
    deps.writeText(options.write, withImportedTarget(config, imported.target, options.write));
    deps.err(`import: added target ${String(imported.target["name"])} to ${options.write}.`);
  }
  return 0;
}

export function registerRedteamTargetsCommand(redteam: Command, deps: TargetsImportDeps = defaults): void {
  const targets = redteam.command("targets").description("Work with redteam.yaml targets");
  targets.command("import")
    .description("Make an http target from a captured request (Burp raw or XML, DevTools raw request, or Copy as cURL); the field wrapped in the marker becomes {{prompt}} and secret headers become variable names")
    .option("--raw <file>", "A raw HTTP request or a Burp XML export (- for stdin)")
    .option("--curl <command>", "A curl command, such as Chrome's Copy as cURL (bash)")
    .option("--marker <text>", "The marker that wraps the attack field, as in {\"message\": \"§hello§\"}", "§")
    .option("--name <name>", "Target name", "imported")
    .option("--env-prefix <prefix>", "Prefix of the variable names (default: the name in capitals, such as IMPORTED_)")
    .option("--response-path <path>", "Where the reply text is in the response JSON, such as choices[0].message.content (default: output)")
    .option("--scheme <scheme>", "http or https, for a raw request whose first line has only a path", "https")
    .option("--format <format>", "text or json", "text")
    .option("--write <config>", "Also add the target to this existing redteam.yaml (comments kept)")
    .action((options: TargetsImportCliOptions) => { process.exitCode = runTargetsImport(options, deps); });
}
