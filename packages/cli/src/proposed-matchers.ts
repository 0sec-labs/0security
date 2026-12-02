/**
 * `--propose-matchers`: write a reviewable proposal to `.0/matchers.proposed.yaml`.
 * The file is never loaded on its own; move it to `.0/matchers.yaml` or pass it with `--matchers`.
 */
import { formatProposedMatchersYaml, PROPOSED_MATCHERS_REL, type MatcherProposal } from "@0/engine";
import { writeFolderFile } from "./folder-files.js";
import { UsageError } from "./commands/output.js";

export { PROPOSED_MATCHERS_REL };

export const PROPOSE_MATCHERS_OPTION =
  "Write a reviewable matcher proposal to .0/matchers.proposed.yaml and exit. The file is never loaded on its own; move it to .0/matchers.yaml or pass it with --matchers";

export type MatcherProposer = (folder: string) => MatcherProposal | Promise<MatcherProposal>;

/** Default proposer when no model is wired. Tests replace this. The empty spec still formats as valid YAML. */
export const emptyMatcherProposal: MatcherProposer = () => ({ lineMatchers: [], pathMatchers: [] });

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
  await writeProposedMatchers(folder, propose ?? emptyMatcherProposal);
  err(`Wrote ${PROPOSED_MATCHERS_REL}. Review it, then move it to .0/matchers.yaml or pass it with --matchers. It is never loaded automatically.`);
}
