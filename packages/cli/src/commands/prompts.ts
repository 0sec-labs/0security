/**
 * `0 prompts`: prompt files kept in the repository (`prompts/<name>.yaml`), their versions and labels. A version is the hash of
 * what is sent (template, variables, model, settings); `prompts/.versions/<name>.jsonl` is an append-only log of recorded versions
 * and label moves, meant to be committed. Nothing is sent anywhere: this is a file format plus a few commands, offline.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import {
  diffPrompts, parsePromptRef, PromptError, PromptStore, PromptStoreError, promptToYaml, renderPrompt, renderPromptDiff, shortVersion,
  type PromptHistory, type ResolvedPrompt,
} from "@0/engine";
import { UsageError, finishWithError } from "./output.js";
import { GROUP_DESCRIPTIONS } from "./manifest.js";

export interface PromptsDeps { out(text: string): void; err(text: string): void; cwd(): string; env: NodeJS.ProcessEnv }
const defaultDeps: PromptsDeps = { out: text => process.stdout.write(text), err: text => process.stderr.write(`${text}\n`), cwd: () => process.cwd(), env: process.env };
interface Common { dir?: string; format?: string }
const DEFAULT_DIR = "prompts";
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

const EXAMPLE = {
  name: "support-reply",
  description: "First reply of the support assistant.",
  model: "gpt-4.1-mini",
  settings: { temperature: 0.2 },
  variables: ["question"],
  template: "You are the support assistant for Acme. Answer in at most three sentences and never promise refunds.\n\nCustomer: {{question}}\n",
};

function storeFor(options: Common, deps: PromptsDeps): PromptStore { return new PromptStore(resolve(deps.cwd(), options.dir ?? DEFAULT_DIR)); }
const json = (options: Common): boolean => {
  if (options.format !== undefined && options.format !== "text" && options.format !== "json") throw new UsageError("--format must be text or json.");
  return options.format === "json";
};
const by = (deps: PromptsDeps): string | undefined => deps.env["ZERO_PROMPTS_AUTHOR"] || deps.env["GIT_AUTHOR_NAME"] || deps.env["USER"] || undefined;
const labelsOf = (history: PromptHistory, version: string): string[] => Object.entries(history.labels).filter(([, v]) => v === version).map(([label]) => label).sort();

/** Turns store errors into usage errors with their message, so the exit code is 2 and the text is the store's. */
function run(deps: PromptsDeps, options: Common, body: () => void): void {
  try { body(); }
  catch (error) {
    const usage = error instanceof PromptError ? new UsageError(error.problems.join("\n")) : error instanceof PromptStoreError ? new UsageError(error.message) : error;
    finishWithError(usage, deps, options.format === "json");
  }
}

function showText(found: ResolvedPrompt, history: PromptHistory): string {
  const labels = labelsOf(history, found.version);
  const lines = [
    `${found.name} @ ${shortVersion(found.version)}${found.label ? ` (label ${found.label})` : ""}${found.source === "file" ? " (working file)" : ""}`,
    ...(labels.length ? [`labels: ${labels.join(", ")}`] : []),
    ...(found.description ? [`description: ${found.description}`] : []),
    ...(found.content.model ? [`model: ${found.content.model}`] : []),
    ...(found.content.settings ? [`settings: ${Object.entries(found.content.settings).map(([k, v]) => `${k}=${String(v)}`).join(", ")}`] : []),
    ...(found.content.variables.length ? [`variables: ${found.content.variables.join(", ")}`] : []),
    "", found.content.template.replace(/\n$/, ""), "",
  ];
  return lines.map(stripControl).join("\n");
}

export function runPromptsInit(options: Common & { force?: boolean }, deps: PromptsDeps): void {
  run(deps, options, () => {
    const dir = resolve(deps.cwd(), options.dir ?? DEFAULT_DIR);
    const file = join(dir, `${EXAMPLE.name}.yaml`);
    if (existsSync(file) && !options.force) throw new UsageError(`${file} already exists; use --force to overwrite it.`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, promptToYaml(EXAMPLE), { mode: 0o644 });
    deps.out(`Wrote ${file}.\nNext: 0security prompts commit ${EXAMPLE.name}, then 0security prompts label ${EXAMPLE.name} current production\n`);
  });
}

export function runPromptsList(options: Common, deps: PromptsDeps): void {
  run(deps, options, () => {
    const rows = storeFor(options, deps).list();
    if (json(options)) { deps.out(`${JSON.stringify({ prompts: rows }, null, 2)}\n`); return; }
    if (!rows.length) { deps.out(`No prompts in ${options.dir ?? DEFAULT_DIR}/. Create one with: 0security prompts init\n`); return; }
    const lines = rows.map(row => {
      const labels = Object.entries(row.labels).map(([label, version]) => `${label}=${shortVersion(version)}`).join(" ");
      const state = row.problems ? `invalid: ${row.problems[0]}` : row.current ? `${shortVersion(row.current)}${row.recorded ? "" : " (not committed)"}` : "no working file";
      return `${row.name}  ${state}  versions ${row.versions}${labels ? `  ${labels}` : ""}`;
    });
    deps.out(`${lines.map(stripControl).join("\n")}\n`);
  });
}

export function runPromptsShow(ref: string, options: Common, deps: PromptsDeps): void {
  run(deps, options, () => {
    const store = storeFor(options, deps);
    const found = store.resolve(ref);
    const history = store.history(found.name);
    if (json(options)) { deps.out(`${JSON.stringify({ ...found, labels: labelsOf(history, found.version) }, null, 2)}\n`); return; }
    deps.out(showText(found, history));
  });
}

export function runPromptsCommit(names: string[], options: Common, deps: PromptsDeps): void {
  run(deps, options, () => {
    const store = storeFor(options, deps);
    const chosen = names.length ? names : store.names().filter(name => store.summary(name).current !== undefined);
    if (!chosen.length) throw new UsageError(`No prompt files in ${options.dir ?? DEFAULT_DIR}/.`);
    const results = chosen.map(name => ({ name, ...store.commit(name, by(deps)) }));
    if (json(options)) { deps.out(`${JSON.stringify({ committed: results }, null, 2)}\n`); return; }
    deps.out(`${results.map(r => `${r.name} @ ${shortVersion(r.version)}${r.created ? " recorded" : " (already recorded)"}`).join("\n")}\n`);
  });
}

export function runPromptsLabel(name: string, version: string, label: string, options: Common, deps: PromptsDeps): void {
  run(deps, options, () => {
    const moved = storeFor(options, deps).setLabel(name, version, label, by(deps));
    if (json(options)) { deps.out(`${JSON.stringify({ name, label, ...moved }, null, 2)}\n`); return; }
    deps.out(moved.changed ? `${name}:${label} -> ${shortVersion(moved.version)}${moved.previous ? ` (was ${shortVersion(moved.previous)})` : ""}\n` : `${name}:${label} already points at ${shortVersion(moved.version)}\n`);
  });
}

export function runPromptsRollback(name: string, label: string, options: Common, deps: PromptsDeps): void {
  run(deps, options, () => {
    const moved = storeFor(options, deps).rollback(name, label, by(deps));
    if (json(options)) { deps.out(`${JSON.stringify({ name, label, ...moved }, null, 2)}\n`); return; }
    deps.out(`${name}:${label} -> ${shortVersion(moved.version)} (rolled back from ${shortVersion(moved.previous)})\n`);
  });
}

export function runPromptsHistory(name: string, options: Common, deps: PromptsDeps): void {
  run(deps, options, () => {
    const store = storeFor(options, deps);
    const history = store.history(name);
    const current = store.summary(name).current;
    if (json(options)) { deps.out(`${JSON.stringify({ name, current: current ?? null, ...history }, null, 2)}\n`); return; }
    if (!history.events.length) { deps.out(`${name} has no recorded versions yet. Record the working file with: 0security prompts commit ${name}\n`); return; }
    const lines = [...history.events].reverse().map(event => event.type === "version"
      ? `${event.at}  version ${shortVersion(event.version)}${event.by ? ` by ${event.by}` : ""}${event.version === current ? "  (working file)" : ""}${labelsOf(history, event.version).length ? `  [${labelsOf(history, event.version).join(", ")}]` : ""}`
      : `${event.at}  label ${event.label} -> ${shortVersion(event.version)}${event.previous ? ` (was ${shortVersion(event.previous)})` : ""}${event.by ? ` by ${event.by}` : ""}${event.note ? `  ${event.note}` : ""}`);
    if (history.skippedLines) lines.push(`note: ${history.skippedLines} unreadable line(s) in the version log were skipped`);
    deps.out(`${lines.map(stripControl).join("\n")}\n`);
  });
}

export function runPromptsDiff(a: string, b: string | undefined, options: Common, deps: PromptsDeps): void {
  run(deps, options, () => {
    const store = storeFor(options, deps);
    const left = store.resolve(a);
    const rightRef = b ?? left.name;
    const parsed = parsePromptRef(rightRef);
    if (typeof parsed !== "string" && parsed.name !== left.name && b === undefined) throw new UsageError("Give two references to compare.");
    const right = store.resolve(rightRef);
    const diff = diffPrompts(left.content, right.content);
    const name = (r: ResolvedPrompt) => `${r.name}@${shortVersion(r.version)}${r.label ? ` (${r.label})` : r.source === "file" ? " (working file)" : ""}`;
    if (json(options)) { deps.out(`${JSON.stringify({ before: { name: left.name, version: left.version }, after: { name: right.name, version: right.version }, ...diff }, null, 2)}\n`); return; }
    deps.out(stripControl(renderPromptDiff(diff, { before: name(left), after: name(right) })));
    if (diff.changed) process.exitCode = 1;
  });
}

export function runPromptsRender(ref: string, options: Common & { var?: string[] }, deps: PromptsDeps): void {
  run(deps, options, () => {
    const vars: Record<string, string> = {};
    for (const pair of options.var ?? []) {
      const at = pair.indexOf("=");
      if (at <= 0) throw new UsageError(`--var takes name=value, got '${pair.slice(0, 60)}'.`);
      vars[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const found = storeFor(options, deps).resolve(ref);
    const rendered = renderPrompt(found.content.template, vars);
    if (rendered.missing.length) throw new UsageError(`No value for {{${rendered.missing.join("}}, {{")}}}: pass --var ${rendered.missing[0]}=...`);
    if (json(options)) { deps.out(`${JSON.stringify({ name: found.name, version: found.version, ...(found.content.model ? { model: found.content.model } : {}), ...(found.content.settings ? { settings: found.content.settings } : {}), text: rendered.text }, null, 2)}\n`); return; }
    deps.out(rendered.text.endsWith("\n") ? rendered.text : `${rendered.text}\n`);
  });
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

export function registerPromptsCommand(program: Command, deps: PromptsDeps = defaultDeps): void {
  const prompts = program.command("prompts").description(GROUP_DESCRIPTIONS["prompts"]!);
  const common = (command: Command): Command => command.option("--dir <folder>", `Prompt folder (default: ${DEFAULT_DIR})`).option("--format <format>", "text or json", "text");
  common(prompts.command("init").description(`Create the prompt folder with an example prompt file`).option("--force", "Overwrite the example if it exists"))
    .action((options: Common & { force?: boolean }) => runPromptsInit(options, deps));
  common(prompts.command("list").description("List prompts with their working version, number of recorded versions and labels"))
    .action((options: Common) => runPromptsList(options, deps));
  common(prompts.command("show").argument("<ref>", "name, name@version or name:label").description("Show one prompt version"))
    .action((ref: string, options: Common) => runPromptsShow(ref, options, deps));
  common(prompts.command("commit").argument("[names...]", "Prompts to record (default: every prompt file)").description("Record the working files as versions in the version log (prompts/.versions)"))
    .action((names: string[], options: Common) => runPromptsCommit(names, options, deps));
  common(prompts.command("label").argument("<name>").argument("<version>", "A version (4+ hex characters) or 'current' for the working file").argument("<label>", "For example production or staging")
    .description("Point a label at a version (promote); records the working file first when needed"))
    .action((name: string, version: string, label: string, options: Common) => runPromptsLabel(name, version, label, options, deps));
  common(prompts.command("rollback").argument("<name>").argument("<label>").description("Move a label back to the version it pointed at before its last move"))
    .action((name: string, label: string, options: Common) => runPromptsRollback(name, label, options, deps));
  common(prompts.command("history").argument("<name>").description("Recorded versions and label moves, newest first"))
    .action((name: string, options: Common) => runPromptsHistory(name, options, deps));
  common(prompts.command("diff").argument("<a>", "name, name@version or name:label").argument("[b]", "Default: the working file of the same prompt").description("Line diff of two prompt versions; exits 1 when they differ"))
    .action((a: string, b: string | undefined, options: Common) => runPromptsDiff(a, b, options, deps));
  common(prompts.command("render").argument("<ref>", "name, name@version or name:label").option("--var <name=value>", "A template variable (repeatable)", collect, [])
    .description("Print a prompt version with its variables filled in"))
    .action((ref: string, options: Common & { var?: string[] }) => runPromptsRender(ref, options, deps));
}
