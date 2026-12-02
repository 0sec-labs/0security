/**
 * `--propose-matchers`: write a reviewable proposal to `.0/matchers.proposed.yaml`.
 * The file is never loaded on its own; move it to `.0/matchers.yaml` or pass it with `--matchers`.
 *
 * Issue #830 optionally lets a model propose matchers for unmatched inventory files. Wiring a model
 * call is out of scope here: the default proposer derives path matchers from the inventory's `other`
 * units (files no built-in matcher hit). Tests inject fixtures via `MatcherProposer`.
 */
import { buildInventory, formatProposedMatchersYaml, PROPOSED_MATCHERS_REL, type MatcherProposal, type UnitKind } from "@0/engine";
import { writeFolderFile } from "./folder-files.js";
import { UsageError } from "./commands/output.js";

export { PROPOSED_MATCHERS_REL };

export const PROPOSE_MATCHERS_OPTION =
  "Build entry-point matcher proposals from unmatched inventory files, write them to .0/matchers.proposed.yaml, and exit. The file is never loaded on its own; move it to .0/matchers.yaml or pass it with --matchers";

export type MatcherProposer = (folder: string) => MatcherProposal | Promise<MatcherProposal>;

export type ProposeMatchersOptions = {
  proposeMatchers?: boolean | undefined;
  plan?: boolean | undefined;
  coverage?: string | boolean | undefined;
  resume?: string | undefined;
  output?: string | undefined;
  evaluationSheet?: string | undefined;
};

/** Flag conflicts for `--propose-matchers`. No-op when the flag is off. */
export function checkProposeMatchersFlags(options: ProposeMatchersOptions, target: string | undefined, isGitTarget: RegExp): void {
  if (!options.proposeMatchers) return;
  if (options.plan || options.coverage !== undefined || options.resume !== undefined) {
    throw new UsageError("--propose-matchers writes a review file and starts no scan; drop --plan, --resume and --coverage.");
  }
  if (options.output) throw new UsageError("--propose-matchers writes .0/matchers.proposed.yaml; drop -o.");
  if (options.evaluationSheet !== undefined) throw new UsageError("--propose-matchers writes a review file; drop --evaluation-sheet.");
  if (isGitTarget.test((target ?? "").trim())) throw new UsageError("--propose-matchers writes into a folder on this machine, not a git URL.");
}

const MAX_PROPOSED_PATH_MATCHERS = 40;
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Guess a reviewable kind from path keywords; default http-route. Not a quality claim. */
function kindForPath(rel: string): UnitKind {
  const path = rel.toLowerCase();
  if (/(^|\/)(webhooks?|hooks?)(\/|$)/.test(path) || /callback/.test(path)) return "webhook";
  if (/(^|\/)(cron|jobs?|schedules?)(\/|$)/.test(path)) return "cron";
  if (/(^|\/)(queues?|consumers?|workers?)(\/|$)/.test(path)) return "queue-consumer";
  if (/upload/.test(path)) return "file-upload";
  if (/(^|\/)(cli|bin|cmd)(\/|$)/.test(path) || /(^|\/)main\.[^/]+$/.test(path)) return "cli-main";
  if (/exec|spawn|shell/.test(path)) return "exec";
  if (/deserial|pickle|marshal/.test(path)) return "deserialization";
  return "http-route";
}

function parentDir(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i <= 0 ? "." : rel.slice(0, i);
}

/**
 * Derive path matchers from inventory `other` files (nothing the built-ins matched).
 * One matcher per directory that still has unmatched sources. Examples come from those files.
 */
export function proposeMatchersFromUnmatched(folder: string): MatcherProposal {
  const inventory = buildInventory(folder);
  const unmatched = inventory.units.filter(unit => unit.kind === "other").flatMap(unit => unit.files ?? []);
  const byDir = new Map<string, string[]>();
  for (const file of unmatched) {
    const dir = parentDir(file);
    const list = byDir.get(dir) ?? [];
    list.push(file);
    byDir.set(dir, list);
  }
  const pathMatchers: NonNullable<MatcherProposal["pathMatchers"]> = [];
  for (const [dir, files] of [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (pathMatchers.length >= MAX_PROPOSED_PATH_MATCHERS) break;
    const sample = files[0]!;
    const kind = kindForPath(sample);
    if (dir === ".") {
      // Root files: match the basename only so a single-file proposal stays local.
      const base = escapeRe(sample);
      pathMatchers.push({
        kind,
        pathPattern: `^${base}$`,
        name: sample.slice(0, 120),
        examples: { match: [sample], noMatch: [`_${sample}`] },
      });
      continue;
    }
    const escaped = dir.split("/").map(escapeRe).join("/");
    const pathPattern = `(^|/)${escaped}/`;
    const noMatch = `${dir}X/${sample.slice(dir.length + 1)}`;
    pathMatchers.push({
      kind,
      pathPattern,
      name: dir.slice(0, 120),
      examples: { match: [sample], noMatch: [noMatch] },
    });
  }
  return { lineMatchers: [], pathMatchers };
}

/** Format a proposal with the same checks as an operator file, then write it under the folder. */
export async function writeProposedMatchers(folder: string, propose: MatcherProposer): Promise<string> {
  let yaml: string;
  try { yaml = formatProposedMatchersYaml(await propose(folder)); }
  catch (error) { throw new UsageError(`--propose-matchers: ${error instanceof Error ? error.message : String(error)}`); }
  try { writeFolderFile(folder, PROPOSED_MATCHERS_REL, yaml, 0o644); }
  catch (error) { throw new UsageError(`--propose-matchers: cannot write ${PROPOSED_MATCHERS_REL}: ${error instanceof Error ? error.message : String(error)}`); }
  return yaml;
}

/** Write the proposal file and tell the operator where it landed. */
export async function runProposeMatchers(folder: string, propose: MatcherProposer | undefined, err: (text: string) => void): Promise<void> {
  await writeProposedMatchers(folder, propose ?? proposeMatchersFromUnmatched);
  err(`Wrote ${PROPOSED_MATCHERS_REL}. Review it, then move it to .0/matchers.yaml or pass it with --matchers. It is never loaded automatically.`);
}
