import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const referencePath = resolve(root, "docs/src/content/docs/commands.md");

// These are reviewed corrections to registered help, not generated prose.
const optionDescriptions = new Map([
  ["0security scan web|--dry-run", "For --emit pr only: print proposed git/gh emission commands. The scan itself still executes."],
  ["0security scan source|--dry-run", "For --emit pr only: print proposed git/gh emission commands. The source review itself still executes."],
  ["0security scan web|--cost-ceiling", "Soft estimated-model-cost ceiling; partial findings are retained when enforcement trips. In-flight work may overshoot. Overrides ZERO_COST_CEILING_USD."],
  ["0security scan package|--cost-ceiling", "Soft estimated-model-cost ceiling; partial findings are retained when enforcement trips. In-flight work may overshoot. Overrides ZERO_COST_CEILING_USD."],
  ["0security scan source|--cost-ceiling", "Soft estimated-model-cost ceiling; partial findings are retained when enforcement trips. In-flight work may overshoot. Overrides ZERO_COST_CEILING_USD."],
  ["0security scan deep|--cost-ceiling", "Shared estimated-model-cost ceiling for planner and finder work. Checks can stop further work after recorded usage reaches the threshold; in-flight calls can overshoot."],
  ["0security scan source|--target", "Alias for --profile; accepts the supported review profiles, with app normalized to default."],
  ["0security api|--method", "GET, POST, PATCH, PUT, DELETE or HEAD. Mutations require an explicit method and remain subject to engine authorization and approvals."],
  ["0security api|--engine", "Select an operator-registered HTTP engine; cannot be combined with --engine-url."],
  ["0security api|--engine-url", "Attach directly to a trusted HTTP engine; requires --engine-token-env and cannot be combined with registered-engine options."],
  ["0security api|--engine-token-env", "Name of the environment variable holding the engine bearer credential, not the credential itself. Required with --engine-url."],
]);

const argumentDescriptions = new Map([
  ["0security api|path", "Admitted /api/ route; defaults to /api/backend/handshake."],
]);

const escapeTable = (value) => String(value ?? "")
  .replaceAll("|", "\\|").replaceAll("\n", " ")
  .replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const docsDescription = (value) => String(value ?? "")
  .replace(/(?<![\w./:@-])0(?![\w./:@#-])/g, "0");

function commandPath(command) {
  return command.parent ? `${commandPath(command.parent)} ${command.name()}` : command.name();
}

function collect(command) {
  return command.commands.flatMap((child) => [child, ...collect(child)]);
}

// Deprecated spellings kept as hidden aliases of renamed flags; other hidden options stay documented.
const renamedAliases = new Set(["--access", "--backend", "--backends-config", "--session", "--workflows", "--yolo", "--mode", "--autonomy", "--tool-access", "--brain-rollback"]);
const isRenamedAlias = (option) => option.hidden && renamedAliases.has(option.long);

function optionTable(command) {
  const visible = command.options.filter((option) => !isRenamedAlias(option));
  if (!visible.length) return "";
  const rows = visible.map((option) => {
    const description = optionDescriptions.get(`${commandPath(command)}|${option.long}`) ?? option.description;
    const value = option.defaultValue;
    const defaultValue = value === undefined ? "—"
      : `\`${escapeTable(typeof value === "string" ? value : JSON.stringify(value))}\``;
    const choices = option.argChoices ? ` Choices: ${escapeTable(option.argChoices.join(", "))}.` : "";
    return `| \`${option.flags.replaceAll("|", "\\|")}\`${option.mandatory ? " **required**" : ""} | ${defaultValue} | ${escapeTable(docsDescription(description))}${choices} |`;
  });
  return ["| Option | Registered default | Description |", "| --- | --- | --- |", ...rows].join("\n") + "\n";
}

function argumentTable(command) {
  if (!command.registeredArguments.length) return "";
  return ["| Argument | Required | Description |", "| --- | --- | --- |",
    ...command.registeredArguments.map((arg) => `| \`${escapeTable(arg.name())}\` | ${arg.required ? "Yes" : "No"} | ${escapeTable(docsDescription(argumentDescriptions.get(`${commandPath(command)}|${arg.name()}`) ?? arg.description))} |`),
  ].join("\n") + "\n";
}

function updateTable(section, heading, replacement, additions) {
  const expression = new RegExp(`^\\| ${heading} \\|[^\\n]*\\n(?:\\|[^\\n]*\\n)+`, "m");
  if (expression.test(section)) return section.replace(expression, () => replacement);
  if (replacement) additions.push(replacement);
  return section;
}

/** Update mechanical contracts only; preserve descriptions, guides, and safety notes. */
export function syncReference(text, program) {
  const commands = collect(program);
  const byHeading = new Map(commands.map((command) => [commandPath(command).replace(/^0security /, ""), command]));
  const seen = new Set();
  const errors = [];
  // Each heading owns its body only. Human-written nested sections stay untouched.
  const parts = text.split(/(?=^#{2,6} )/m);
  const output = parts.map((part) => {
    const heading = /^#{3,4} ([a-z][\w-]*(?: [a-z][\w-]*)*)\n/.exec(part)?.[1];
    if (!heading) {
      // A generated table under a prose heading is never refreshed, so it goes stale beside the real one.
      const stale = /^\| (?:Option \| Registered default|Argument \| Required) \|/m.exec(part);
      if (stale) errors.push(`Generated ${stale[0].split("|")[1].trim().toLowerCase()} table under a heading that is not a command: ${part.split("\n", 1)[0]}`);
      return part;
    }
    const command = byHeading.get(heading);
    if (!command) {
      if (/^```text\n0security /m.test(part)) errors.push(`Removed or renamed command section: ${heading}`);
      return part;
    }
    if (seen.has(heading)) errors.push(`Duplicate command section: ${heading}`);
    seen.add(heading);
    const args = command.registeredArguments.map((arg) => {
      const name = arg.name() + (arg.variadic ? "..." : "");
      return arg.required ? `<${name}>` : `[${name}]`;
    });
    const usage = [commandPath(command), ...(command.options.some((option) => !isRenamedAlias(option)) ? ["[options]"] : []), ...args].join(" ");
    if (!/^```text\n0security [^\n]*\n```/m.test(part)) {
      errors.push(`Missing usage block: ${heading}`);
      return part;
    }
    let section = part.replace(/^```text\n0security [^\n]*\n```/m, () => `\`\`\`text\n${usage}\n\`\`\``);
    const additions = [];
    section = updateTable(section, "Argument", argumentTable(command), additions);
    section = updateTable(section, "Option", optionTable(command), additions);
    const aliases = command.aliases().length ? `Aliases: ${command.aliases().map((alias) => `\`${alias}\``).join(", ")}.\n` : "";
    const children = command.commands.length ? `Subcommands: ${command.commands.map((child) => {
      const path = commandPath(child).replace(/^0security /, "");
      return `[${child.name()}](#${path.replaceAll(" ", "-")})`;
    }).join(" · ")}.\n` : "";
    for (const [label, value] of [["Aliases", aliases], ["Subcommands", children]]) {
      const expression = new RegExp(`^${label}: [^\\n]*\\n`, "m");
      if (expression.test(section)) section = section.replace(expression, () => value);
      else if (value) additions.push(value);
    }
    if (additions.length) section = section.trimEnd() + "\n\n" + additions.join("\n") + "\n";
    return section;
  }).join("");
  for (const heading of byHeading.keys()) {
    if (!seen.has(heading)) errors.push(`New command needs a documented section and workflow review: ${heading}`);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return output.replace(/\*\*\d+ top-level commands\*\*/, `**${program.commands.filter((command) => !command._hidden).length} top-level commands**`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== "--write" && args[0] !== "--check")) {
    throw new Error("Usage: node scripts/sync-cli-docs.mjs [--check|--write]");
  }
  const requireCli = createRequire(resolve(root, "packages/cli/package.json"));
  const { Command } = requireCli("commander");
  const registrations = await import("../packages/cli/dist/commands/index.js");
  // The docs name the command `0security`; `0` is only its short alias.
  process.env["ZERO_PROGRAM_NAME"] ??= "0security";
  const program = new Command().name("0security");
  registrations.registerCommandTree(program);
  if (!program.commands.length) throw new Error("CLI registration produced no commands");
  const current = readFileSync(referencePath, "utf8");
  const updated = syncReference(current, program);
  if (updated !== current) {
    if (args[0] !== "--write") throw new Error("CLI reference is stale. Build the CLI, run pnpm docs:sync, review the diff, and commit commands.md.");
    writeFileSync(referencePath, updated);
    console.log("Updated mechanical CLI reference; workflow and safety notes preserved.");
  } else {
    console.log(`CLI reference matches ${collect(program).length} registered commands and subcommands.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    console.error("This command reads compiled CLI registrations. Run pnpm --filter '@0/cli...' build first.");
    process.exitCode = 1;
  });
}
