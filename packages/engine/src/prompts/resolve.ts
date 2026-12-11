/**
 * Resolves `evals.prompts[].ref` entries of redteam.yaml against the prompt folder, so an eval runs an exact, named prompt version.
 * Each resolved prompt carries its full version hash; the eval runner copies it onto every result.
 */
import { resolve } from "node:path";
import type { EvalsConfig } from "../redteam/prompt-eval/schema.js";
import { templateVars } from "../redteam/prompt-eval/schema.js";
import { PromptError, shortVersion } from "./file.js";
import { PromptStore, PromptStoreError } from "./store.js";

export const DEFAULT_PROMPTS_DIR = "prompts";

/** The folder `evals.promptsDir` names (default `prompts`), relative to the config file's folder. */
export function promptsDirFor(evals: Pick<EvalsConfig, "promptsDir">, configDir: string): string {
  return resolve(configDir, evals.promptsDir ?? DEFAULT_PROMPTS_DIR);
}

/**
 * Fills the template and version of every prompt with a `ref`. Returns the problems instead of throwing; on problems the evals are
 * returned unchanged. Cases without a dataset must define every variable a resolved prompt uses, as for inline templates.
 */
export function resolveEvalPromptRefs(evals: EvalsConfig, configDir: string, store: PromptStore = new PromptStore(promptsDirFor(evals, configDir))): { evals: EvalsConfig; problems: string[]; notes: string[] } {
  if (!evals.prompts.some(p => p.ref)) return { evals, problems: [], notes: [] };
  const problems: string[] = []; const notes: string[] = [];
  const prompts = evals.prompts.map(prompt => {
    if (!prompt.ref) return prompt;
    try {
      const found = store.resolve(prompt.ref);
      notes.push(`prompt ${prompt.id}: ${prompt.ref} is version ${shortVersion(found.version)}${found.source === "file" ? " (the working file)" : ""}`);
      return { ...prompt, template: found.content.template, version: found.version };
    } catch (error) {
      const message = error instanceof PromptError ? error.problems.join("; ") : error instanceof PromptStoreError ? error.message : String(error);
      problems.push(`evals.prompts[${prompt.id}].ref: ${message}`);
      return prompt;
    }
  });
  if (problems.length) return { evals, problems, notes };
  for (const c of evals.cases) if (!c.dataset) for (const p of prompts) if (p.ref) {
    const missing = templateVars(p.template).filter(name => !Object.prototype.hasOwnProperty.call(c.vars, name));
    if (missing.length) problems.push(`evals.cases[${c.id}].vars: prompt '${p.id}' (${p.ref}) uses {{${missing[0]}}}, which this case does not define`);
  }
  return { evals: problems.length ? evals : { ...evals, prompts }, problems, notes };
}

